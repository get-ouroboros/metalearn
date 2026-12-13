// The server side of "vm" terminal exercises: the same-origin routes the page's VM needs. The Alpine image it boots from
// (unkernel's download cache, read with range requests) and the package mirror its `apk` reaches. Plain fetch-API
// handlers (Request -> Response): the learn page's extension serves them under /ext/learn/ (page.ts), and the dev page's
// Vite middleware (web/vm-dev.html) calls them too. `vmPageCsp` is the page policy the VM needs.

import type { CspDirectives } from "@get-ouroboros/ouroboros-server";
import { VM_APK_PATH, VM_DISTRO_PATH } from "./types.ts";
import { apkPathOf } from "./vm-urls.ts";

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

/** Proxies a package or index request to VM_APK_PATH (`?path=<package path>`, see apkPathOf) to the Alpine mirror: GET
 *  only, only the paths APK_ALLOWED names (anything else is 404). The body is streamed back with its content type and length. */
export async function proxyApk(req: Request, fetchImpl: typeof fetch = fetch): Promise<Response> {
	if (req.method !== "GET") return text(405, "Method not allowed", { allow: "GET" });
	const { pathname, search } = new URL(req.url);
	if (pathname !== VM_APK_PATH) return text(404, "Not found");
	const rest = apkPathOf(search);
	if (rest === undefined || !APK_ALLOWED.test(rest)) return text(404, "Not found");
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

/** The handler for the requests to `/ext/learn/vm/` (the image and the mirror); undefined for any other path, so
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
		if (url.pathname === VM_APK_PATH) return proxyApk(req, opts.fetch);
		return undefined;
	};
}
