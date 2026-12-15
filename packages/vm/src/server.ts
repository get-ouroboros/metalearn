// The server side of "vm" terminal exercises: the same-origin routes the page's VM needs. The Alpine image it boots from
// (unkernel's download cache, read with range requests) and the package mirror its `apk` reaches. Plain fetch-API
// handlers (Request -> Response): the learn page's extension serves them under /ext/learn/ (page.ts), and the dev page's
// Vite middleware (packages/vm/dev/vm-dev.html) calls them too. `vmPageCsp` and `vmPageHeaders` are the page policy and
// headers the VM needs.
//
// The immutable files these routes proxy (`.apk` packages, registry blobs and manifests fetched by digest) are also kept
// on the server's disk (VmCache, below), in a `metalearn/vm` directory next to unkernel's download cache, and are
// answered with `cache-control: immutable` so the browser keeps them too. APKINDEX files and manifests fetched by tag
// change, so they are always proxied (`no-cache`).
//
// The Alpine image carries an ETag and Last-Modified (a matching If-None-Match gets a 304). It is answered `immutable` too
// when the request's `v` query is the bundled unkernel's version (distroUrl adds it; the image is named by that version)
// and no UNKERNEL_RELEASE_URL could make another image of the same version; otherwise it is `no-cache`.

import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { CspDirectives } from "@get-ouroboros/ouroboros-server";
import { VM_APK_PATH, VM_DISTRO_PATH, VM_REGISTRY_IMAGES, VM_REGISTRY_PATH } from "@get-ouroboros/metalearn-protocol";
import { DISTRO_VERSION } from "./urls.ts";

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
	const [{ fetchDistro, RELEASE_REPO }, { compiled }] = await Promise.all([import("unkernel/node"), import("@get-ouroboros/ouroboros-core/compiled")]);
	// fetchDistro finds its release from unkernel's package.json next to its module, which the single-file executable
	// doesn't have on disk: name the release of the bundled version instead (UNKERNEL_RELEASE_URL still wins).
	const releaseUrl = compiled && !process.env.UNKERNEL_RELEASE_URL ? `https://github.com/${RELEASE_REPO}/releases/download/v${DISTRO_VERSION}/` : undefined;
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

const IMMUTABLE = "public, max-age=31536000, immutable";
const CACHE_KEY = /^[A-Za-z0-9._+-]+(\/[A-Za-z0-9._+-]+)*$/;

/** unkernel's cache directory's sibling `metalearn/vm` ($UNKERNEL_CACHE_DIR / $XDG_CACHE_HOME / ~/.cache, as unkernel picks
 *  it), so one place holds everything the VM downloads. unkernel is loaded lazily, as in distroPath. */
async function defaultCacheDir(): Promise<string> {
	const { defaultCacheDir: unkernelDir } = await import("unkernel/node");
	return join(dirname(unkernelDir()), "metalearn", "vm");
}

/** The size cap in bytes: METALEARN_VM_CACHE_MAX_MB (default 2048). */
function defaultMaxBytes(): number {
	const mb = Number(process.env.METALEARN_VM_CACHE_MAX_MB);
	return (Number.isFinite(mb) && mb > 0 ? mb : 2048) * 1024 * 1024;
}

/** What VmCache.fill checks before it keeps a download. */
export interface VmCacheEntry {
	/** The content type to answer with. */
	type: string;
	/** The content-length the upstream announced: the bytes received must match. */
	length?: number;
	/** `sha256:<hex>` the bytes must hash to (blobs and manifests fetched by digest). */
	digest?: string;
}

/** A disk cache of the immutable VM downloads, below `dir` (default: see defaultCacheDir; resolved on first use). A file is
 *  `<dir>/<key>` plus a `<key>.json` sidecar with its content type (and digest); keys are built only from validated
 *  path components (`apk/alpine/v3.24/main/aarch64/x.apk`, `blobs/sha256/<hex>`, `manifests/sha256/<hex>`).
 *
 *  A miss is filled by teeing the upstream body: one branch goes to the client, the other to `<file>.<id>.tmp`, hashed
 *  and counted as it goes. Only a complete download whose length (when announced) and sha256 (when the key is a digest) match is
 *  renamed into place, so a reader never sees a partial file. If the client goes away the download still finishes into
 *  the cache (the other branch keeps reading). A key already being filled is not downloaded twice: the later request
 *  just proxies. When the files exceed `maxBytes`, the least recently used (by mtime, touched on a hit) are deleted
 *  until 90% of it remains. Any disk failure only turns caching off for that file, with one warning. */
export class VmCache {
	#opts: { dir?: string; maxBytes?: number };
	#dir: Promise<string> | undefined;
	#warned = false;
	#filling = new Map<string, Promise<void>>();
	#evicting: Promise<void> = Promise.resolve();

	constructor(opts: { dir?: string; maxBytes?: number } = {}) {
		this.#opts = opts;
	}

	/** Resolves when every download in progress has been kept or dropped, and the eviction after it has run. */
	async idle(): Promise<void> {
		while (this.#filling.size) await Promise.all(this.#filling.values());
		await this.#evicting;
	}

	#warn(e: unknown): void {
		if (this.#warned) return;
		this.#warned = true;
		console.warn(`metalearn: the VM download cache is not usable, proxying without it: ${(e as Error)?.message ?? e}`);
	}

	/** The file path of `key`, refusing anything that is not plain path components. */
	async #path(key: string): Promise<string> {
		if (!CACHE_KEY.test(key) || key.split("/").some((c) => c === "." || c === "..")) throw new Error(`bad cache key ${key}`);
		const dir = resolve(await (this.#dir ??= this.#opts.dir ? Promise.resolve(this.#opts.dir) : defaultCacheDir()));
		const path = resolve(dir, key);
		if (!path.startsWith(dir + sep)) throw new Error(`bad cache key ${key}`);
		return path;
	}

	/** The kept file for `key` (touched, so eviction sees it used), or undefined. Never throws. */
	async hit(key: string): Promise<{ file: ReturnType<typeof Bun.file>; size: number; type: string; digest?: string } | undefined> {
		try {
			const path = await this.#path(key);
			const file = Bun.file(path);
			if (!(await file.exists())) return undefined;
			const meta = JSON.parse(await Bun.file(`${path}.json`).text()) as { type?: string; digest?: string };
			const now = new Date();
			void utimes(path, now, now).catch(() => {});
			return { file, size: file.size, type: meta.type ?? "application/octet-stream", digest: meta.digest };
		} catch {
			return undefined;
		}
	}

	/** The body to send for `res`, while a copy goes to the cache in the background (see the class comment). `res.body` itself when
	 *  `key` is already being filled or the body is missing. */
	tee(key: string, res: Response, entry: VmCacheEntry): ReadableStream<Uint8Array> | null {
		if (!res.body || this.#filling.has(key)) return res.body;
		const [client, copy] = res.body.tee();
		const job = this.#fill(key, copy, entry)
			.catch((e: unknown) => {
				this.#warn(e);
				void copy.cancel().catch(() => {});
			})
			.finally(() => this.#filling.delete(key));
		this.#filling.set(key, job);
		return client;
	}

	async #fill(key: string, body: ReadableStream<Uint8Array>, entry: VmCacheEntry): Promise<void> {
		const path = await this.#path(key);
		await mkdir(dirname(path), { recursive: true });
		const tmp = `${path}.${crypto.randomUUID()}.tmp`;
		const sink = Bun.file(tmp).writer();
		const hasher = new Bun.CryptoHasher("sha256");
		let size = 0;
		try {
			for await (const chunk of body) {
				sink.write(chunk);
				hasher.update(chunk);
				size += chunk.length;
			}
			await sink.end();
			if (entry.length !== undefined && size !== entry.length) return void (await rm(tmp, { force: true }));
			if (entry.digest && `sha256:${hasher.digest("hex")}` !== entry.digest) return void (await rm(tmp, { force: true }));
			await Bun.write(`${path}.json`, JSON.stringify({ type: entry.type, digest: entry.digest }));
			await rename(tmp, path);
		} catch (e) {
			await Promise.resolve(sink.end()).catch(() => {});
			await rm(tmp, { force: true }).catch(() => {});
			// A broken upstream stream is not the cache's fault; a disk error is.
			if ((e as NodeJS.ErrnoException)?.code) throw e;
			return;
		}
		this.#evicting = this.#evicting.then(() => this.#evict()).catch(() => {});
	}

	/** Deletes the least recently used files when the total is over the cap, until 90% of it is left. */
	async #evict(): Promise<void> {
		const max = this.#opts.maxBytes ?? defaultMaxBytes();
		const dir = resolve(await (this.#dir as Promise<string>));
		const files = new Map<string, { size: number; mtime: number }>();
		let total = 0;
		for (const rel of await readdir(dir, { recursive: true })) {
			if (rel.endsWith(".tmp")) continue;
			const st = await stat(join(dir, rel)).catch(() => undefined);
			if (!st?.isFile()) continue;
			files.set(rel, { size: st.size, mtime: st.mtimeMs });
			total += st.size;
		}
		if (total <= max) return;
		const data = [...files].filter(([rel]) => !rel.endsWith(".json")).toSorted((a, b) => a[1].mtime - b[1].mtime);
		for (const [rel, f] of data) {
			if (total <= max * 0.9) break;
			await rm(join(dir, rel), { force: true });
			await rm(join(dir, `${rel}.json`), { force: true });
			total -= f.size + (files.get(`${rel}.json`)?.size ?? 0);
		}
	}
}

/** The response for a kept file: GET with the file, HEAD without a body. */
function cachedResponse(req: Request, hit: NonNullable<Awaited<ReturnType<VmCache["hit"]>>>, extra: Record<string, string> = {}): Response {
	const headers = new Headers({ "x-content-type-options": "nosniff", "content-type": hit.type, "content-length": String(hit.size), "cache-control": IMMUTABLE, ...extra });
	return new Response(req.method === "HEAD" ? null : hit.file, { status: 200, headers });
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
 *  the file, Accept-Ranges always. 404 when the file is missing. It has an ETag (size and modification time) and
 *  Last-Modified, and a matching `If-None-Match` gets a 304 (with the same ETag and cache-control, no body).
 *  `cache-control` is `immutable` when `opts.immutable` is set (the URL names the image's version), else `no-cache`. */
export async function serveDistro(req: Request, path: string, opts: { immutable?: boolean } = {}): Promise<Response> {
	if (req.method !== "GET" && req.method !== "HEAD") return text(405, "Method not allowed", { allow: "GET, HEAD" });
	const file = Bun.file(path);
	if (!(await file.exists())) return text(404, "Not found");
	const size = file.size;
	const etag = `"${size.toString(16)}-${Math.floor(file.lastModified).toString(16)}"`;
	const base = { "x-content-type-options": "nosniff", "accept-ranges": "bytes", "content-type": "application/octet-stream", "cache-control": opts.immutable ? IMMUTABLE : "no-cache", etag, "last-modified": new Date(file.lastModified).toUTCString() };
	const match = req.headers.get("if-none-match");
	if (match !== null && match.split(",").some((t) => t.trim() === "*" || t.trim().replace(/^W\//, "") === etag)) return new Response(null, { status: 304, headers: base });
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
 *  gives it (the `/t/<token>` prefix already stripped). The body is streamed back with its content type and length. A `.apk` file
 *  (its name has the version, so it never changes) is kept in `cache` when one is given and served from it afterwards,
 *  with an immutable `cache-control`; indexes are always fetched (`no-cache`). */
export async function proxyApk(req: Request, fetchImpl: typeof fetch = fetch, url: URL = new URL(req.url), cache?: VmCache): Promise<Response> {
	if (req.method !== "GET") return text(405, "Method not allowed", { allow: "GET" });
	if (!url.pathname.startsWith(`${VM_APK_PATH}/`)) return text(404, "Not found");
	const rest = url.pathname.slice(VM_APK_PATH.length);
	if (!APK_ALLOWED.test(rest)) return text(404, "Not found");
	const key = cache && rest.endsWith(".apk") ? `apk${rest}` : undefined;
	if (cache && key) {
		const hit = await cache.hit(key);
		if (hit) return cachedResponse(req, hit);
	}
	let res: Response;
	try {
		res = await fetchImpl(`${APK_MIRROR}${rest}`, { headers: { "user-agent": "metalearn" }, redirect: "follow" });
	} catch {
		return text(502, "The package mirror could not be reached");
	}
	if (res.status === 404) return text(404, "Not found");
	if (!res.ok) return text(502, `The package mirror answered ${res.status}`);
	const type = res.headers.get("content-type") ?? "application/octet-stream";
	const headers = new Headers({ "x-content-type-options": "nosniff", "content-type": type, "cache-control": key ? IMMUTABLE : "no-cache" });
	const length = res.headers.get("content-length");
	if (length) headers.set("content-length", length);
	const body = cache && key ? cache.tee(key, res, { type, length: length ? Number(length) : undefined }) : res.body;
	return new Response(body, { status: 200, headers });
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
 *  token per repository (cached), forwards `Accept` for manifests, and streams the body with its content type, length and digest.
 *  Blobs and manifests fetched by digest are content-addressed, so with a `cache` they are kept (after the repository is
 *  checked against the allowlist, and only when their bytes hash to the digest) and served with an immutable
 *  `cache-control`, from disk when kept; a manifest fetched by tag is always proxied (`no-cache`). */
export async function proxyRegistry(req: Request, fetchImpl: typeof fetch = fetch, url: URL = new URL(req.url), cache?: VmCache): Promise<Response> {
	if (req.method !== "GET" && req.method !== "HEAD") return text(405, "Method not allowed", { allow: "GET, HEAD" });
	if (!url.pathname.startsWith(`${VM_REGISTRY_PATH}/`)) return text(404, "Not found");
	const rest = url.pathname.slice(VM_REGISTRY_PATH.length);
	if (rest === "/v2/" || rest === "/v2") return new Response(req.method === "HEAD" ? null : "{}", { status: 200, headers: { "content-type": "application/json", "docker-distribution-api-version": "registry/2.0", "x-content-type-options": "nosniff", "cache-control": "no-cache" } });
	const m = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(rest);
	if (!m) return registryError(404, "NAME_UNKNOWN", "repository name not known to registry");
	const [, repo = "", kind, ref = ""] = m;
	if (!(VM_REGISTRY_IMAGES as readonly string[]).includes(repo)) return registryError(404, "NAME_UNKNOWN", "repository name not known to registry");
	if (kind === "blobs" ? !REGISTRY_DIGEST.test(ref) : !REGISTRY_REF.test(ref)) return registryError(404, kind === "blobs" ? "BLOB_UNKNOWN" : "MANIFEST_UNKNOWN", "unknown reference");
	const key = cache && REGISTRY_DIGEST.test(ref) ? `${kind}/sha256/${ref.slice(7)}` : undefined;
	if (cache && key) {
		const hit = await cache.hit(key);
		if (hit) return cachedResponse(req, hit, { "docker-distribution-api-version": "registry/2.0", "docker-content-digest": hit.digest ?? ref });
	}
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
	if (req.method === "HEAD" || !cache || !key) return new Response(req.method === "HEAD" ? null : res.body, { status: 200, headers });
	headers.set("cache-control", IMMUTABLE);
	const length = headers.get("content-length");
	const body = cache.tee(key, res, { type: headers.get("content-type") as string, length: length ? Number(length) : undefined, digest: ref });
	return new Response(body, { status: 200, headers });
}

/** The handler for the requests to `/ext/learn/vm/` (the image, the mirror and the registry, the last two with a VmCache in
 *  `cacheDir`, default next to unkernel's cache, capped at `cacheMaxBytes`, default METALEARN_VM_CACHE_MAX_MB); undefined for any other path, so
 *  the host's own routing goes on. */
export function vmHandler(opts: { distro?: () => Promise<string>; fetch?: typeof fetch; cacheDir?: string; cacheMaxBytes?: number } = {}): (req: Request, url: URL) => Promise<Response | undefined> {
	const distro = opts.distro ?? distroPath;
	const cache = new VmCache({ dir: opts.cacheDir, maxBytes: opts.cacheMaxBytes });
	return async (req, url) => {
		if (url.pathname === VM_DISTRO_PATH) {
			try {
				// the image is named by the bundled unkernel's version, unless a custom release URL could serve another under it
				const immutable = url.searchParams.get("v") === DISTRO_VERSION && !process.env.UNKERNEL_RELEASE_URL;
				return await serveDistro(req, await distro(), { immutable });
			} catch (e) {
				return text(503, `The Alpine image is not available: ${(e as Error).message}`);
			}
		}
		if (url.pathname.startsWith(`${VM_APK_PATH}/`)) return proxyApk(req, opts.fetch, url, cache);
		if (url.pathname.startsWith(`${VM_REGISTRY_PATH}/`)) return proxyRegistry(req, opts.fetch, url, cache);
		return undefined;
	};
}
