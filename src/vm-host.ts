// The server side of "vm" terminal exercises: the same-origin routes the page's VM needs. The Alpine image it boots from
// (unkernel's download cache, read with range requests) and the package mirror its `apk` reaches. Plain fetch-API
// handlers (Request -> Response): the learn page's extension serves them under /ext/learn/ (page.ts), and the dev page's
// Vite middleware (web/vm-dev.html) calls them too. `vmPageCsp` and `vmPageHeaders` are the page policy and
// headers the VM needs.

import type { CspDirectives } from "@get-ouroboros/ouroboros-server";
import { VM_APK_PATH, VM_DISTRO_PATH, VM_REGISTRY_IMAGES, VM_REGISTRY_PATH } from "./types.ts";

/** Where the Alpine package mirror is. */
export const APK_MIRROR = "https://dl-cdn.alpinelinux.org";

/** The paths `proxyApk` forwards (below VM_APK_PATH): aarch64 packages and indexes of a v3.x release's main and community. */
export const APK_ALLOWED = /^\/alpine\/v3\.\d+\/(main|community)\/aarch64\/[A-Za-z0-9._+-]+\.(apk|tar\.gz)$/;

let alpine: Promise<string> | undefined;

/** The Alpine image's path on disk, downloaded to unkernel's cache (~/.cache/unkernel) on first use, then remembered for
 *  the process (the page reads it with many range requests). unkernel (and its Node entry) is loaded lazily, so the
 *  server starts without it when no VM is used. A failed lookup is retried on the next call. */
export function distroPath(): Promise<string> {
	alpine ??= fetchAlpine().catch((e: unknown) => {
		alpine = undefined;
		throw e;
	});
	return alpine;
}

async function fetchAlpine(): Promise<string> {
	const [{ fetchDistro, RELEASE_REPO }, { compiled }, pkg] = await Promise.all([
		import("unkernel/node"),
		import("@get-ouroboros/ouroboros-server/compiled"),
		import("unkernel/package.json", { with: { type: "json" } }),
	]);
	// fetchDistro finds its release from unkernel's package.json next to its module, which the single-file executable
	// doesn't have on disk: name the release of the bundled version instead (UNKERNEL_RELEASE_URL still wins).
	const releaseUrl = compiled && !process.env.UNKERNEL_RELEASE_URL ? `https://github.com/${RELEASE_REPO}/releases/download/v${pkg.default.version}/` : undefined;
	return fetchDistro("alpine", releaseUrl ? { releaseUrl } : {});
}

const text = (status: number, body: string, headers: Record<string, string> = {}) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", ...headers } });

/** The page's Content-Security-Policy with what the VM needs (startServer's `contentSecurityPolicy`): WebAssembly may
 *  compile, and workers may start from blob: URLs (unkernel's web entry starts its workers that way; they inherit the
 *  page's policy, so wasm compiles there too). */
export function vmPageCsp(d: CspDirectives): CspDirectives {
	return { ...d, "script-src": [...(d["script-src"] ?? ["'self'"]), "'wasm-unsafe-eval'"], "worker-src": ["'self'", "blob:"] };
}

/** The page's response headers with what the VM's SMP kernel needs (startServer's `pageHeaders`): the page is cross-origin
 *  isolated, so the browser allows shared WebAssembly memory and CPU threads in workers. COEP `credentialless` rather than
 *  `require-corp`, so cross-origin images in the transcript still load (without credentials). The server's extension
 *  responses (the routes below) are same-origin, so they need no Cross-Origin-Resource-Policy. */
export function vmPageHeaders(h: Record<string, string>): Record<string, string> {
	return { ...h, "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" };
}

/** A single `bytes=` range of a file of `size` bytes: [start, end] inclusive, "none" (no or unusable header: serve it
 *  whole) or "unsatisfiable". */
function parseRange(header: string | null, size: number): [number, number] | "none" | "unsatisfiable" {
	if (!header) return "none";
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m || (m[1] === "" && m[2] === "")) return "none";
	if (m[1] === "") {
		const n = Number(m[2]);
		if (n === 0) return "unsatisfiable";
		return size === 0 ? "unsatisfiable" : [Math.max(0, size - n), size - 1];
	}
	const start = Number(m[1]);
	const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
	if (start >= size || (m[2] !== "" && Number(m[2]) < start)) return "unsatisfiable";
	return [start, end];
}

/** Serves the file at `path` (GET or HEAD) with `Range` support: 206 with Content-Range for a range, 416 for one outside
 *  the file, Accept-Ranges always. 404 when the file is missing. */
export async function serveDistro(req: Request, path: string): Promise<Response> {
	if (req.method !== "GET" && req.method !== "HEAD") return text(405, "Method not allowed", { allow: "GET, HEAD" });
	const file = Bun.file(path);
	if (!(await file.exists())) return text(404, "Not found");
	const size = file.size;
	const base = { "x-content-type-options": "nosniff", "accept-ranges": "bytes", "content-type": "application/octet-stream", "cache-control": "no-cache" };
	const range = parseRange(req.headers.get("range"), size);
	if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${size}` } });
	const head = req.method === "HEAD";
	if (range === "none") return new Response(head ? null : file, { status: 200, headers: { ...base, "content-length": String(size) } });
	const [start, end] = range;
	return new Response(head ? null : file.slice(start, end + 1), { status: 206, headers: { ...base, "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${size}` } });
}

/** Proxies a package or index request to VM_APK_PATH (the package path follows it: `/alpine/v3.24/main/aarch64/x.apk`) to the
 *  Alpine mirror: GET only, only the paths APK_ALLOWED names (anything else is 404). The path is used as it arrives, never
 *  decoded (a `+` stays, `%2F` is refused), and a query is ignored. `url` is the request's URL as the server's `onRequest`
 *  gives it (the `/t/<token>` prefix already stripped). The body is streamed back with its content type and length. */
export async function proxyApk(req: Request, fetchImpl: typeof fetch = fetch, url: URL = new URL(req.url)): Promise<Response> {
	if (req.method !== "GET") return text(405, "Method not allowed", { allow: "GET" });
	if (!url.pathname.startsWith(`${VM_APK_PATH}/`)) return text(404, "Not found");
	const rest = url.pathname.slice(VM_APK_PATH.length);
	if (!APK_ALLOWED.test(rest)) return text(404, "Not found");
	let res: Response;
	try {
		res = await fetchImpl(`${APK_MIRROR}${rest}`, { headers: { "user-agent": "metalearn" }, redirect: "follow" });
	} catch {
		return text(502, "The package mirror could not be reached");
	}
	if (res.status === 404) return text(404, "Not found");
	if (!res.ok) return text(502, `The package mirror answered ${res.status}`);
	const headers = new Headers({ "x-content-type-options": "nosniff", "content-type": res.headers.get("content-type") ?? "application/octet-stream", "cache-control": "no-cache" });
	const length = res.headers.get("content-length");
	if (length) headers.set("content-length", length);
	return new Response(res.body, { status: 200, headers });
}

/** Where the container registry is and where it hands out anonymous pull tokens. */
export const REGISTRY_UPSTREAM = "https://registry-1.docker.io";
export const REGISTRY_AUTH = "https://auth.docker.io/token?service=registry.docker.io";

const REGISTRY_REF = /^([A-Za-z0-9_][A-Za-z0-9._-]{0,127}|sha256:[a-f0-9]{64})$/;
const REGISTRY_DIGEST = /^sha256:[a-f0-9]{64}$/;
const REGISTRY_HEADERS = ["content-type", "content-length", "docker-content-digest"];

/** The manifest types containerd understands: indexes and manifest lists first, so a multi-arch image resolves to its
 *  aarch64 manifest rather than Docker Hub's single-platform (amd64) fallback. */
export const MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** The Accept to send for a manifest: the guest's own, unless it gave none or only `*\/*`, which is what arrives through
 *  unkernel's fetchRoutes (it forwards only Range and If-* request headers, so containerd's Accept is lost). */
export function manifestAccept(accept: string | null): string {
	const given = accept?.split(",").map((t) => t.trim().split(";")[0]).filter(Boolean) ?? [];
	return given.length && given.some((t) => t !== "*/*") ? (accept as string) : MANIFEST_ACCEPT;
}

type TokenCache = Map<string, { token: string; expires: number }>;
const tokenCaches = new WeakMap<typeof fetch, TokenCache>();

const registryError = (status: number, code: string, message: string) =>
	new Response(JSON.stringify({ errors: [{ code, message, detail: null }] }), { status, headers: { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "no-cache" } });

/** An anonymous pull token for `repo`, cached until shortly before it expires (`fresh` skips the cache). undefined when Docker Hub gave none. */
async function registryToken(repo: string, fetchImpl: typeof fetch, fresh: boolean): Promise<string | undefined> {
	let cache = tokenCaches.get(fetchImpl);
	if (!cache) tokenCaches.set(fetchImpl, (cache = new Map()));
	const hit = cache.get(repo);
	if (!fresh && hit && hit.expires > Date.now()) return hit.token;
	const res = await fetchImpl(`${REGISTRY_AUTH}&scope=${encodeURIComponent(`repository:${repo}:pull`)}`, { headers: { "user-agent": "metalearn" } });
	if (!res.ok) return undefined;
	const body = (await res.json().catch(() => ({}))) as { token?: string; access_token?: string; expires_in?: number };
	const token = body.token ?? body.access_token;
	if (!token) return undefined;
	const seconds = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 300;
	cache.set(repo, { token, expires: Date.now() + Math.max(seconds - 30, 5) * 1000 });
	return token;
}

/** One request to Docker Hub for `url`, with the repo's token; a 401 refreshes the token once. A redirect (blobs go to a CDN) is
 *  followed without the Authorization header. */
async function registryFetch(url: string, repo: string, method: string, accept: string | null, fetchImpl: typeof fetch): Promise<Response | undefined> {
	for (const fresh of [false, true]) {
		const token = await registryToken(repo, fetchImpl, fresh);
		if (!token) return undefined;
		const headers: Record<string, string> = { authorization: `Bearer ${token}`, "user-agent": "metalearn" };
		if (accept) headers.accept = accept;
		let res = await fetchImpl(url, { method, headers, redirect: "manual" });
		if (res.status === 401 && !fresh) {
			await res.body?.cancel();
			continue;
		}
		if (res.status >= 300 && res.status < 400) {
			const location = res.headers.get("location");
			await res.body?.cancel();
			if (!location) return undefined;
			res = await fetchImpl(new URL(location, url).href, { method, headers: { "user-agent": "metalearn" }, redirect: "follow" });
		}
		return res;
	}
	return undefined;
}

/** Proxies a container registry request to VM_REGISTRY_PATH (the registry path follows it: `/v2/...`; a query such as
 *  containerd's `?ns=docker.io` is ignored, and `url` is as in proxyApk) to Docker Hub: GET and HEAD only; `/v2/` and the manifests and blobs of the VM_REGISTRY_IMAGES only, anything else is 404. Fetches an anonymous pull
 *  token per repository (cached), forwards `Accept` for manifests, and streams the body with its content type, length and digest. */
export async function proxyRegistry(req: Request, fetchImpl: typeof fetch = fetch, url: URL = new URL(req.url)): Promise<Response> {
	if (req.method !== "GET" && req.method !== "HEAD") return text(405, "Method not allowed", { allow: "GET, HEAD" });
	if (!url.pathname.startsWith(`${VM_REGISTRY_PATH}/`)) return text(404, "Not found");
	const rest = url.pathname.slice(VM_REGISTRY_PATH.length);
	if (rest === "/v2/" || rest === "/v2") return new Response(req.method === "HEAD" ? null : "{}", { status: 200, headers: { "content-type": "application/json", "docker-distribution-api-version": "registry/2.0", "x-content-type-options": "nosniff", "cache-control": "no-cache" } });
	const m = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(rest);
	if (!m) return registryError(404, "NAME_UNKNOWN", "repository name not known to registry");
	const [, repo = "", kind, ref = ""] = m;
	if (!(VM_REGISTRY_IMAGES as readonly string[]).includes(repo)) return registryError(404, "NAME_UNKNOWN", "repository name not known to registry");
	if (kind === "blobs" ? !REGISTRY_DIGEST.test(ref) : !REGISTRY_REF.test(ref)) return registryError(404, kind === "blobs" ? "BLOB_UNKNOWN" : "MANIFEST_UNKNOWN", "unknown reference");
	let res: Response | undefined;
	try {
		res = await registryFetch(`${REGISTRY_UPSTREAM}/v2/${repo}/${kind}/${ref}`, repo, req.method, kind === "manifests" ? manifestAccept(req.headers.get("accept")) : null, fetchImpl);
	} catch {
		return text(502, "The registry could not be reached");
	}
	if (!res) return text(502, "The registry did not give access");
	if (res.status === 404) {
		await res.body?.cancel();
		return registryError(404, kind === "blobs" ? "BLOB_UNKNOWN" : "MANIFEST_UNKNOWN", "not found");
	}
	if (res.status !== 200) {
		await res.body?.cancel();
		return text(502, `The registry answered ${res.status}`);
	}
	const headers = new Headers({ "x-content-type-options": "nosniff", "cache-control": "no-cache", "docker-distribution-api-version": "registry/2.0" });
	for (const name of REGISTRY_HEADERS) {
		const value = res.headers.get(name);
		if (value) headers.set(name, value);
	}
	if (!headers.has("content-type")) headers.set("content-type", "application/octet-stream");
	return new Response(req.method === "HEAD" ? null : res.body, { status: 200, headers });
}

/** The handler for the requests to `/ext/learn/vm/` (the image, the mirror and the registry); undefined for any other path, so
 *  the host's own routing goes on. */
export function vmHandler(opts: { distro?: () => Promise<string>; fetch?: typeof fetch } = {}): (req: Request, url: URL) => Promise<Response | undefined> {
	const distro = opts.distro ?? distroPath;
	return async (req, url) => {
		if (url.pathname === VM_DISTRO_PATH) {
			try {
				return await serveDistro(req, await distro());
			} catch (e) {
				return text(503, `The Alpine image is not available: ${(e as Error).message}`);
			}
		}
		if (url.pathname.startsWith(`${VM_APK_PATH}/`)) return proxyApk(req, opts.fetch, url);
		if (url.pathname.startsWith(`${VM_REGISTRY_PATH}/`)) return proxyRegistry(req, opts.fetch, url);
		return undefined;
	};
}
