import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VmCache, proxyApk, proxyRegistry, serveDistro, vmHandler, vmPageCsp, vmPageHeaders } from "../src/server.ts";
import { DISTRO_VERSION, apkRouteBase, distroUrl, registryRouteBase } from "../src/urls.ts";
import { VM_APK_PATH, VM_DISTRO_PATH, VM_REGISTRY_PATH } from "@get-ouroboros/metalearn-protocol";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpCache(): string {
	const dir = mkdtempSync(join(tmpdir(), "metalearn-vmcache-"));
	dirs.push(dir);
	return dir;
}

const DATA = "0123456789abcdefghij"; // 20 bytes
function image(): string {
	const dir = mkdtempSync(join(tmpdir(), "metalearn-vm-"));
	dirs.push(dir);
	const path = join(dir, "alpine.erofs");
	writeFileSync(path, DATA);
	return path;
}
const get = (path: string, headers: Record<string, string> = {}, method = "GET") => new Request(`http://localhost${path}`, { method, headers });

test("serveDistro: the whole file, Accept-Ranges, HEAD without a body", async () => {
	const path = image();
	const res = await serveDistro(get(VM_DISTRO_PATH), path);
	expect(res.status).toBe(200);
	expect(res.headers.get("accept-ranges")).toBe("bytes");
	expect(res.headers.get("content-length")).toBe("20");
	expect(await res.text()).toBe(DATA);
	const head = await serveDistro(get(VM_DISTRO_PATH, {}, "HEAD"), path);
	expect(head.status).toBe(200);
	expect(head.headers.get("content-length")).toBe("20");
	expect(await head.text()).toBe("");
});

test("serveDistro: ranges answer 206 with Content-Range, outside the file 416", async () => {
	const path = image();
	const range = async (value: string, method = "GET") => serveDistro(get(VM_DISTRO_PATH, { range: value }, method), path);
	let res = await range("bytes=2-5");
	expect(res.status).toBe(206);
	expect(res.headers.get("content-range")).toBe("bytes 2-5/20");
	expect(res.headers.get("content-length")).toBe("4");
	expect(await res.text()).toBe("2345");
	res = await range("bytes=15-");
	expect(res.headers.get("content-range")).toBe("bytes 15-19/20");
	expect(await res.text()).toBe("fghij");
	res = await range("bytes=-3");
	expect(res.headers.get("content-range")).toBe("bytes 17-19/20");
	expect(await res.text()).toBe("hij");
	res = await range("bytes=18-100"); // end past the file is clamped
	expect(res.status).toBe(206);
	expect(await res.text()).toBe("ij");
	res = await range("bytes=2-5", "HEAD");
	expect(res.status).toBe(206);
	expect(res.headers.get("content-length")).toBe("4");
	expect(await res.text()).toBe("");
	for (const bad of ["bytes=20-", "bytes=30-40", "bytes=5-2", "bytes=-0"]) {
		res = await range(bad);
		expect(res.status).toBe(416);
		expect(res.headers.get("content-range")).toBe("bytes */20");
	}
	// a header that is not a single byte range is ignored: the whole file
	for (const ignored of ["items=1-2", "bytes=1-2,4-5", "bytes=-"]) expect((await range(ignored)).status).toBe(200);
});

test("serveDistro: other methods and a missing file", async () => {
	const path = image();
	const post = await serveDistro(get(VM_DISTRO_PATH, {}, "POST"), path);
	expect(post.status).toBe(405);
	expect(post.headers.get("allow")).toBe("GET, HEAD");
	expect((await serveDistro(get(VM_DISTRO_PATH), `${path}.missing`)).status).toBe(404);
});

/** The path the server's onRequest hands the route: the page's route base with the guest's path appended (the way unkernel
 *  builds it), the `/t/<token>` prefix stripped as the server does. */
const unprefixed = (path: string) => path.replace(/^\/t\/[^/]+/, "");
const apk = (guestPath: string, token: string | null = "tok") => unprefixed(apkRouteBase("", token) + guestPath);

const mirror = (calls: string[] = [], res: () => Response = () => new Response("PKG", { headers: { "content-type": "application/vnd.alpine", "content-length": "3" } })) =>
	((url: string) => (calls.push(String(url)), Promise.resolve(res()))) as unknown as typeof fetch;

test("proxyApk: allowed paths are fetched from the mirror and streamed back", async () => {
	for (const rest of ["/alpine/v3.24/main/aarch64/APKINDEX.tar.gz", "/alpine/v3.24/community/aarch64/bash-5.3.3-r1.apk", "/alpine/v3.9/main/aarch64/libstdc++-14.2.0-r6.apk"]) {
		const calls: string[] = [];
		const res = await proxyApk(get(apk(rest)), mirror(calls));
		expect(calls).toEqual([`https://dl-cdn.alpinelinux.org${rest}`]);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("application/vnd.alpine");
		expect(res.headers.get("content-length")).toBe("3");
		expect(await res.text()).toBe("PKG");
	}
});

test("proxyApk: GET only, and nothing outside the allowlist reaches the mirror", async () => {
	const calls: string[] = [];
	const f = mirror(calls);
	expect((await proxyApk(get(apk("/alpine/v3.24/main/aarch64/a.apk"), {}, "POST"), f)).status).toBe(405);
	expect((await proxyApk(get(apk("/alpine/v3.24/main/aarch64/a.apk"), {}, "HEAD"), f)).status).toBe(405);
	for (const rest of [
		"/alpine/v3.24/main/x86_64/a.apk",
		"/alpine/edge/main/aarch64/a.apk",
		"/alpine/v3.24/testing/aarch64/a.apk",
		"/alpine/v3.24/main/aarch64/a.sh",
		"/alpine/v3.24/main/aarch64/sub/a.apk",
		"/alpine/v3.24/main/aarch64/%2e%2e.apk",
		"/alpine/v3.24/main/aarch64/../../../../etc/passwd.apk",
		"/other/v3.24/main/aarch64/a.apk",
		"",
		"/",
	]) {
		const res = await proxyApk(get(apk(rest)), f);
		expect(res.status).toBe(404);
	}
	expect((await proxyApk(get("/elsewhere/alpine/v3.24/main/aarch64/a.apk"), f)).status).toBe(404);
	expect(calls).toEqual([]);
});

test("proxyApk: mirror errors", async () => {
	const path = apk("/alpine/v3.24/main/aarch64/a.apk");
	expect((await proxyApk(get(path), mirror([], () => new Response("no", { status: 404 })))).status).toBe(404);
	expect((await proxyApk(get(path), mirror([], () => new Response("boom", { status: 500 })))).status).toBe(502);
	expect((await proxyApk(get(path), (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch)).status).toBe(502);
});

test("serveDistro: ETag and Last-Modified, 304 on If-None-Match, no-cache or immutable", async () => {
	const path = image();
	const plain = await serveDistro(get(VM_DISTRO_PATH), path);
	const etag = plain.headers.get("etag") as string;
	expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
	expect(plain.headers.get("last-modified")).toBeTruthy();
	expect(plain.headers.get("cache-control")).toBe("no-cache");
	const imm = await serveDistro(get(VM_DISTRO_PATH), path, { immutable: true });
	expect(imm.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
	expect(imm.headers.get("etag")).toBe(etag);
	for (const opts of [{}, { immutable: true }]) {
		for (const value of [etag, `W/${etag}`, `"x", ${etag}`, "*"]) {
			const res = await serveDistro(get(VM_DISTRO_PATH, { "if-none-match": value }), path, opts);
			expect(res.status).toBe(304);
			expect(await res.text()).toBe("");
			expect(res.headers.get("etag")).toBe(etag);
			expect(res.headers.get("cache-control")).toBe(opts.immutable ? "public, max-age=31536000, immutable" : "no-cache");
		}
	}
	expect((await serveDistro(get(VM_DISTRO_PATH, { "if-none-match": '"other"' }), path)).status).toBe(200);
	// ranges still work when immutable
	const range = await serveDistro(get(VM_DISTRO_PATH, { range: "bytes=2-5" }), path, { immutable: true });
	expect(range.status).toBe(206);
	expect(await range.text()).toBe("2345");
	expect(range.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
	expect((await serveDistro(get(VM_DISTRO_PATH, { range: "bytes=50-" }), path, { immutable: true })).status).toBe(416);
	expect((await serveDistro(get(VM_DISTRO_PATH, {}, "HEAD"), path, { immutable: true })).status).toBe(200);
});

test("vmHandler: the image is immutable only for the bundled unkernel version", async () => {
	const path = image();
	const handler = vmHandler({ distro: async () => path, cacheDir: tmpCache() });
	const cc = async (query: string, headers: Record<string, string> = {}) => {
		const p = `${VM_DISTRO_PATH}${query}`;
		return handler(get(p, headers), new URL(`http://localhost${p}`));
	};
	const immutable = "public, max-age=31536000, immutable";
	const saved = process.env.UNKERNEL_RELEASE_URL;
	delete process.env.UNKERNEL_RELEASE_URL;
	try {
		expect((await cc(`?v=${DISTRO_VERSION}`))?.headers.get("cache-control")).toBe(immutable);
		expect((await cc(`?v=${DISTRO_VERSION}&token=t`, { range: "bytes=0-3" }))?.headers.get("cache-control")).toBe(immutable);
		expect((await cc("?v=0.0.0"))?.headers.get("cache-control")).toBe("no-cache");
		expect((await cc(""))?.headers.get("cache-control")).toBe("no-cache");
		const first = await cc(`?v=${DISTRO_VERSION}`);
		expect((await cc(`?v=${DISTRO_VERSION}`, { "if-none-match": first?.headers.get("etag") as string }))?.status).toBe(304);
		process.env.UNKERNEL_RELEASE_URL = "http://example.test/";
		expect((await cc(`?v=${DISTRO_VERSION}`))?.headers.get("cache-control")).toBe("no-cache");
	} finally {
		if (saved === undefined) delete process.env.UNKERNEL_RELEASE_URL;
		else process.env.UNKERNEL_RELEASE_URL = saved;
	}
});

test("vmHandler: the image, the mirror, and undefined for anything else", async () => {
	const path = image();
	const handler = vmHandler({ distro: async () => path, fetch: mirror(), cacheDir: tmpCache() });
	const call = (p: string, headers: Record<string, string> = {}) => handler(get(p, headers), new URL(`http://localhost${p}`));
	const img = await call(VM_DISTRO_PATH, { range: "bytes=0-3" });
	expect(img?.status).toBe(206);
	expect(await img?.text()).toBe("0123");
	expect((await call(apk("/alpine/v3.24/main/aarch64/APKINDEX.tar.gz")))?.status).toBe(200);
	expect(await call("/ext/learn/other")).toBeUndefined();
	expect(await call(VM_APK_PATH)).toBeUndefined();
	expect(await call("/")).toBeUndefined();
	// the image can't be produced (offline, first use): a 503, not a crash
	const broken = vmHandler({ distro: async () => Promise.reject(new Error("offline")) });
	const res = await broken(get(VM_DISTRO_PATH), new URL(`http://localhost${VM_DISTRO_PATH}`));
	expect(res?.status).toBe(503);
});

test("apkRouteBase: the token is a path prefix, the guest path follows as path segments, + kept", () => {
	expect(distroUrl("http://h", "a b")).toBe(`http://h${VM_DISTRO_PATH}?v=${encodeURIComponent(DISTRO_VERSION)}&token=a%20b`);
	expect(distroUrl("http://h", null)).toBe(`http://h${VM_DISTRO_PATH}?v=${encodeURIComponent(DISTRO_VERSION)}`);
	expect(apkRouteBase("http://h", "t k")).toBe(`http://h/t/t%20k${VM_APK_PATH}`);
	expect(apkRouteBase("http://h", null)).toBe(`http://h${VM_APK_PATH}`);
	// unkernel: route.replace(/\/+$/, "") + req.path
	const url = new URL(apkRouteBase("http://h", "t").replace(/\/+$/, "") + "/alpine/v3.24/main/aarch64/libstdc++-14.apk");
	expect(url.pathname).toBe(`/t/t${VM_APK_PATH}/alpine/v3.24/main/aarch64/libstdc++-14.apk`);
	expect(url.search).toBe("");
});

test("proxyApk: a package with + in its name reaches the mirror with the + kept; encoded slashes and a query are handled strictly", async () => {
	const calls: string[] = [];
	const rest = "/alpine/v3.24/main/aarch64/libstdc++-14.2.0-r6.apk";
	expect((await proxyApk(get(apk(rest)), mirror(calls))).status).toBe(200);
	expect(calls).toEqual([`https://dl-cdn.alpinelinux.org${rest}`]);
	expect((await proxyApk(get(apk(rest, null)), mirror(calls))).status).toBe(200);
	expect((await proxyApk(get(`${VM_APK_PATH}/alpine/v3.24/main/aarch64/a%2Fb.apk`), mirror(calls))).status).toBe(404);
	expect((await proxyApk(get(`${VM_APK_PATH}/alpine/v3.24/main/aarch64/a%2bb.apk`), mirror(calls))).status).toBe(404);
	expect((await proxyApk(get(VM_APK_PATH), mirror(calls))).status).toBe(404);
	expect((await proxyApk(get(`${VM_APK_PATH}?path=${rest}`), mirror(calls))).status).toBe(404);
	expect((await proxyApk(get(`${apk(rest)}?x=1`), mirror(calls))).status).toBe(200);
	expect(calls).toHaveLength(3);
});

test("vm responses carry X-Content-Type-Options: nosniff", async () => {
	const path = image();
	expect((await serveDistro(get(VM_DISTRO_PATH), path)).headers.get("x-content-type-options")).toBe("nosniff");
	expect((await serveDistro(get(VM_DISTRO_PATH, { range: "bytes=0-1" }), path)).headers.get("x-content-type-options")).toBe("nosniff");
	expect((await serveDistro(get(VM_DISTRO_PATH), `${path}.missing`)).headers.get("x-content-type-options")).toBe("nosniff");
	expect((await proxyApk(get(apk("/alpine/v3.24/main/aarch64/a.apk")), mirror())).headers.get("x-content-type-options")).toBe("nosniff");
	expect((await proxyApk(get(apk("/nope")), mirror())).headers.get("x-content-type-options")).toBe("nosniff");
});

test("vmPageCsp adds wasm-unsafe-eval to script-src and blob: workers, leaving the rest", () => {
	const out = vmPageCsp({ "default-src": ["'self'"], "script-src": ["'self'"], "img-src": ["'self'", "data:"] });
	expect(out["script-src"]).toEqual(["'self'", "'wasm-unsafe-eval'"]);
	expect(out["worker-src"]).toEqual(["'self'", "blob:"]);
	expect(out["img-src"]).toEqual(["'self'", "data:"]);
	expect(vmPageCsp({})["script-src"]).toEqual(["'self'", "'wasm-unsafe-eval'"]);
});

test("registryRouteBase: the same format as apkRouteBase", () => {
	expect(registryRouteBase("http://h", "t k")).toBe(`http://h/t/t%20k${VM_REGISTRY_PATH}`);
	expect(registryRouteBase("http://h", null)).toBe(`http://h${VM_REGISTRY_PATH}`);
});

const DIGEST = `sha256:${"a".repeat(64)}`;
const registry = (guestPath: string, token: string | null = "tok", method = "GET", headers: Record<string, string> = {}) => get(unprefixed(registryRouteBase("", token) + guestPath), headers, method);

/** A fake Docker Hub: the token service, the registry (401 for a token other than the current one) and a CDN for blobs. */
function hub(opts: { expiresIn?: number; blobRedirect?: boolean; rejectFirstToken?: boolean } = {}) {
	const calls: { url: string; method: string; auth: string | null; accept: string | null }[] = [];
	let issued = 0;
	const fetchImpl = ((input: string, init: RequestInit = {}) => {
		const url = String(input);
		const h = new Headers(init.headers);
		calls.push({ url, method: init.method ?? "GET", auth: h.get("authorization"), accept: h.get("accept") });
		if (url.startsWith("https://auth.docker.io/token")) {
			issued++;
			return Promise.resolve(Response.json({ token: `T${issued}`, expires_in: opts.expiresIn ?? 300 }));
		}
		if (url.startsWith("https://cdn.example/")) return Promise.resolve(new Response("BLOB", { headers: { "content-type": "application/octet-stream", "content-length": "4" } }));
		if (opts.rejectFirstToken && h.get("authorization") === "Bearer T1") return Promise.resolve(new Response("denied", { status: 401 }));
		if (url.includes("/blobs/") && opts.blobRedirect) return Promise.resolve(new Response(null, { status: 307, headers: { location: "https://cdn.example/b/xyz?sig=1" } }));
		if (url.includes("/missing/") || url.includes("/manifests/nope")) return Promise.resolve(new Response("x", { status: 404 }));
		if (url.includes("/manifests/boom")) return Promise.resolve(new Response("x", { status: 500 }));
		return Promise.resolve(new Response("MANIFEST", { headers: { "content-type": "application/vnd.oci.image.index.v1+json", "content-length": "8", "docker-content-digest": DIGEST } }));
	}) as unknown as typeof fetch;
	return { fetchImpl, calls };
}

test("proxyRegistry: /v2/ answers with the API version header", async () => {
	for (const p of ["/v2/", "/v2"]) {
		const res = await proxyRegistry(registry(p), hub().fetchImpl);
		expect(res.status).toBe(200);
		expect(res.headers.get("docker-distribution-api-version")).toBe("registry/2.0");
		expect(await res.json()).toEqual({});
	}
});

test("proxyRegistry: a manifest is fetched with a bearer token and the guest's Accept, ?ns= stripped", async () => {
	const { fetchImpl, calls } = hub();
	const accept = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
	const res = await proxyRegistry(registry("/v2/library/nginx/manifests/1.27-alpine?ns=docker.io", "t", "GET", { accept }), fetchImpl);
	expect(res.status).toBe(200);
	expect(await res.text()).toBe("MANIFEST");
	expect(res.headers.get("content-type")).toBe("application/vnd.oci.image.index.v1+json");
	expect(res.headers.get("content-length")).toBe("8");
	expect(res.headers.get("docker-content-digest")).toBe(DIGEST);
	expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	expect(res.headers.get("cache-control")).toBe("no-cache");
	expect(calls[0]!.url).toBe("https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull");
	expect(calls[1]).toMatchObject({ url: "https://registry-1.docker.io/v2/library/nginx/manifests/1.27-alpine", auth: "Bearer T1", accept });
});

test("proxyRegistry: tokens are cached per repo until they expire", async () => {
	const { fetchImpl, calls } = hub();
	const tokens = () => calls.filter((c) => c.url.startsWith("https://auth.docker.io")).length;
	await proxyRegistry(registry("/v2/library/nginx/manifests/latest"), fetchImpl);
	await proxyRegistry(registry(`/v2/library/nginx/blobs/${DIGEST}`), fetchImpl);
	expect(tokens()).toBe(1);
	await proxyRegistry(registry("/v2/library/busybox/manifests/latest"), fetchImpl);
	expect(tokens()).toBe(2);
	const short = hub({ expiresIn: 10 }); // a token that lives 10 s is treated as expiring at once (30 s margin, 5 s floor)
	await proxyRegistry(registry("/v2/library/nginx/manifests/latest"), short.fetchImpl);
	const before = Date.now;
	Date.now = () => before() + 6000;
	try {
		await proxyRegistry(registry("/v2/library/nginx/manifests/latest"), short.fetchImpl);
	} finally {
		Date.now = before;
	}
	expect(short.calls.filter((c) => c.url.startsWith("https://auth.docker.io")).length).toBe(2);
});

test("proxyRegistry: a 401 refreshes the token once", async () => {
	const { fetchImpl, calls } = hub({ rejectFirstToken: true });
	const res = await proxyRegistry(registry("/v2/library/nginx/manifests/latest"), fetchImpl);
	expect(res.status).toBe(200);
	expect(calls.filter((c) => c.url.includes("/manifests/")).map((c) => c.auth)).toEqual(["Bearer T1", "Bearer T2"]);
	const always = ((url: string) => Promise.resolve(url.startsWith("https://auth.docker.io") ? Response.json({ token: "x" }) : new Response("no", { status: 401 }))) as unknown as typeof fetch;
	expect((await proxyRegistry(registry("/v2/library/redis/manifests/latest"), always)).status).toBe(502);
});

test("proxyRegistry: a blob redirect is followed without the Authorization header", async () => {
	const { fetchImpl, calls } = hub({ blobRedirect: true });
	const res = await proxyRegistry(registry(`/v2/library/alpine/blobs/${DIGEST}`), fetchImpl);
	expect(res.status).toBe(200);
	expect(await res.text()).toBe("BLOB");
	const cdn = calls.find((c) => c.url.startsWith("https://cdn.example/"))!;
	expect(cdn.url).toBe("https://cdn.example/b/xyz?sig=1");
	expect(cdn.auth).toBeNull();
	expect(calls.find((c) => c.url.includes("registry-1.docker.io"))!.auth).toBe("Bearer T1");
});

test("proxyRegistry: HEAD returns the headers without a body, other methods are refused", async () => {
	const { fetchImpl, calls } = hub();
	const res = await proxyRegistry(registry("/v2/library/httpd/manifests/latest", "tok", "HEAD"), fetchImpl);
	expect(res.status).toBe(200);
	expect(res.headers.get("content-length")).toBe("8");
	expect(res.headers.get("docker-content-digest")).toBe(DIGEST);
	expect(await res.text()).toBe("");
	expect(calls.at(-1)!.method).toBe("HEAD");
	const post = await proxyRegistry(registry("/v2/library/httpd/manifests/latest", "tok", "POST"), fetchImpl);
	expect(post.status).toBe(405);
	expect(post.headers.get("allow")).toBe("GET, HEAD");
});

test("proxyRegistry: only the allowlisted repositories and well-formed references reach Docker Hub", async () => {
	const { fetchImpl, calls } = hub();
	const bad = [
		"/v2/library/ubuntu/manifests/latest",
		"/v2/evil/library/nginx/manifests/latest",
		"/v2/library/nginx/../ubuntu/manifests/latest",
		"/v2/library/nginx/tags/list",
		"/v2/library/nginx/manifests/-bad",
		"/v2/library/nginx/manifests/a/b",
		`/v2/library/nginx/manifests/${"a".repeat(129)}`,
		"/v2/library/nginx/manifests/sha256:abc",
		"/v2/library/nginx/blobs/latest",
		`/v2/library/nginx/blobs/sha256:${"A".repeat(64)}`,
		"/v2/library/nginx/blobs/sha512:abc",
		"/v2/library%2Fnginx/manifests/latest",
		"/v2/library/nginx/manifests/lat%65st",
		"/v2/_catalog",
		"/other",
		"",
	];
	for (const p of bad) {
		const res = await proxyRegistry(registry(p), fetchImpl);
		expect(res.status).toBe(404);
	}
	expect(((await (await proxyRegistry(registry("/v2/library/ubuntu/manifests/latest"), fetchImpl)).json()) as { errors: { code: string }[] }).errors[0]!.code).toBe("NAME_UNKNOWN");
	expect(calls).toEqual([]);
	expect((await proxyRegistry(get("/elsewhere/v2/"), fetchImpl)).status).toBe(404);
	expect((await proxyRegistry(get(VM_REGISTRY_PATH), fetchImpl)).status).toBe(404);
	for (const ok of ["latest", "1.27-alpine", "v1_2", DIGEST]) expect((await proxyRegistry(registry(`/v2/rancher/mirrored-pause/manifests/${ok}`), fetchImpl)).status).toBe(200);
});

test("proxyRegistry: with or without a token prefix, and upstream errors", async () => {
	const { fetchImpl } = hub();
	expect((await proxyRegistry(registry("/v2/library/nginx/manifests/latest", null), fetchImpl)).status).toBe(200);
	expect(registryRouteBase("", "tok")).toBe(`/t/tok${VM_REGISTRY_PATH}`);
	expect((await proxyRegistry(registry("/v2/library/nginx/manifests/nope"), fetchImpl)).status).toBe(404);
	expect((await proxyRegistry(registry("/v2/library/nginx/manifests/boom"), fetchImpl)).status).toBe(502);
	expect((await proxyRegistry(registry("/v2/library/nginx/manifests/latest"), (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch)).status).toBe(502);
	const noToken = (() => Promise.resolve(new Response("no", { status: 500 }))) as unknown as typeof fetch;
	expect((await proxyRegistry(registry("/v2/library/nginx/manifests/latest"), noToken)).status).toBe(502);
});

test("vmHandler routes the registry", async () => {
	const { fetchImpl } = hub();
	const handler = vmHandler({ fetch: fetchImpl, cacheDir: tmpCache() });
	const url = new URL(`http://localhost${VM_REGISTRY_PATH}/v2/`);
	expect((await handler(get(url.pathname), url))?.status).toBe(200);
	const manifest = new URL(`http://localhost${VM_REGISTRY_PATH}/v2/library/nginx/manifests/latest?ns=docker.io`);
	expect((await handler(get(manifest.pathname + manifest.search), manifest))?.status).toBe(200);
	const bare = new URL(`http://localhost${VM_REGISTRY_PATH}`);
	expect(await handler(get(bare.pathname), bare)).toBeUndefined();
});

test("vmPageHeaders adds cross-origin isolation and keeps the rest", () => {
	expect(vmPageHeaders({ "Cache-Control": "no-store" })).toEqual({ "Cache-Control": "no-store", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" });
});

test("manifestAccept: the guest's Accept is kept, but none or */* (what fetchRoutes sends) becomes the full manifest list", async () => {
	const { manifestAccept, MANIFEST_ACCEPT } = await import("../src/server.ts");
	expect(manifestAccept(null)).toBe(MANIFEST_ACCEPT);
	expect(manifestAccept("*/*")).toBe(MANIFEST_ACCEPT);
	expect(manifestAccept("*/*;q=0.8")).toBe(MANIFEST_ACCEPT);
	expect(manifestAccept("application/vnd.oci.image.index.v1+json")).toBe("application/vnd.oci.image.index.v1+json");
	expect(MANIFEST_ACCEPT).toContain("application/vnd.docker.distribution.manifest.list.v2+json");
});

// --- the disk cache of immutable files ---

const IMMUTABLE = "public, max-age=31536000, immutable";
const sha = (body: string) => `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
const files = (dir: string) => readdirSync(dir, { recursive: true }).map(String).filter((f) => statSync(join(dir, f)).isFile());

/** A fake Docker Hub and mirror in one: bodies by URL substring, counting the requests that are not token requests. */
function upstream(bodies: Record<string, { body: string; type?: string; length?: number; digestHeader?: boolean }>) {
	const calls: string[] = [];
	const fetchImpl = ((input: string) => {
		const url = String(input);
		if (url.startsWith("https://auth.docker.io/token")) return Promise.resolve(Response.json({ token: "T", expires_in: 300 }));
		calls.push(url);
		const hit = Object.entries(bodies).find(([k]) => url.includes(k));
		if (!hit) return Promise.resolve(new Response("x", { status: 404 }));
		const { body, type = "application/octet-stream", length = body.length } = hit[1];
		return Promise.resolve(new Response(body, { headers: { "content-type": type, "content-length": String(length), "docker-content-digest": sha(body) } }));
	}) as unknown as typeof fetch;
	return { fetchImpl, calls };
}

const APK = "/alpine/v3.24/main/aarch64/x-1.0-r0.apk";

test("cache: an apk is fetched once, then served from disk, both immutable", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir });
	const { fetchImpl, calls } = upstream({ [APK]: { body: "PACKAGE", type: "application/vnd.alpine" } });
	const first = await proxyApk(get(apk(APK)), fetchImpl, undefined, cache);
	expect(first.headers.get("cache-control")).toBe(IMMUTABLE);
	expect(first.headers.get("content-length")).toBe("7");
	expect(await first.text()).toBe("PACKAGE");
	await cache.idle();
	expect(files(dir)).toContain(`apk${APK}`);
	const second = await proxyApk(get(apk(APK)), fetchImpl, undefined, cache);
	expect(calls).toHaveLength(1);
	expect(second.headers.get("cache-control")).toBe(IMMUTABLE);
	expect(second.headers.get("content-type")).toBe("application/vnd.alpine");
	expect(second.headers.get("content-length")).toBe("7");
	expect(second.headers.get("x-content-type-options")).toBe("nosniff");
	expect(await second.text()).toBe("PACKAGE");
});

test("cache: APKINDEX and manifests by tag are never kept and stay no-cache", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir });
	const { fetchImpl, calls } = upstream({ APKINDEX: { body: "INDEX" }, "/manifests/latest": { body: "M", type: "application/vnd.oci.image.index.v1+json" } });
	for (let i = 0; i < 2; i++) {
		const idx = await proxyApk(get(apk("/alpine/v3.24/main/aarch64/APKINDEX.tar.gz")), fetchImpl, undefined, cache);
		expect(idx.headers.get("cache-control")).toBe("no-cache");
		await idx.text();
		const man = await proxyRegistry(registry("/v2/library/nginx/manifests/latest"), fetchImpl, undefined, cache);
		expect(man.headers.get("cache-control")).toBe("no-cache");
		await man.text();
	}
	await cache.idle();
	expect(calls.filter((c) => !c.includes("auth.docker.io"))).toHaveLength(4);
	expect(files(dir)).toEqual([]);
});

test("cache: blobs and digest manifests are kept by digest with their content type; HEAD answers from disk", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir });
	const blob = "BLOBDATA";
	const man = '{"schemaVersion":2}';
	const { fetchImpl, calls } = upstream({ [sha(blob)]: { body: blob }, [sha(man)]: { body: man, type: "application/vnd.oci.image.index.v1+json" } });
	const paths = [`/v2/library/nginx/blobs/${sha(blob)}`, `/v2/library/nginx/manifests/${sha(man)}`];
	for (const p of paths) await (await proxyRegistry(registry(p), fetchImpl, undefined, cache)).text();
	await cache.idle();
	expect(files(dir)).toContain(`blobs/sha256/${sha(blob).slice(7)}`);
	expect(files(dir)).toContain(`manifests/sha256/${sha(man).slice(7)}`);
	const before = calls.length;
	const b = await proxyRegistry(registry(paths[0]!), fetchImpl, undefined, cache);
	expect(b.headers.get("cache-control")).toBe(IMMUTABLE);
	expect(b.headers.get("docker-content-digest")).toBe(sha(blob));
	expect(await b.text()).toBe(blob);
	const m = await proxyRegistry(registry(paths[1]!), fetchImpl, undefined, cache);
	expect(m.headers.get("content-type")).toBe("application/vnd.oci.image.index.v1+json");
	expect(await m.text()).toBe(man);
	const head = await proxyRegistry(registry(paths[0]!, "tok", "HEAD"), fetchImpl, undefined, cache);
	expect(head.status).toBe(200);
	expect(head.headers.get("content-length")).toBe(String(blob.length));
	expect(head.headers.get("cache-control")).toBe(IMMUTABLE);
	expect(await head.text()).toBe("");
	expect(calls).toHaveLength(before);
});

test("cache: a digest mismatch or a truncated download is not kept", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir });
	const wrong = upstream({ [DIGEST]: { body: "NOT THE BLOB" } });
	expect(await (await proxyRegistry(registry(`/v2/library/nginx/blobs/${DIGEST}`), wrong.fetchImpl, undefined, cache)).text()).toBe("NOT THE BLOB");
	const short = upstream({ [APK]: { body: "PART", length: 10 } });
	// Response with content-length 10 but 4 bytes: the length check fails (the runtime may also error the stream)
	const res = await proxyApk(get(apk(APK)), short.fetchImpl, undefined, cache);
	await res.text().catch(() => {});
	await cache.idle();
	expect(files(dir)).toEqual([]);
	await (await proxyApk(get(apk(APK)), short.fetchImpl, undefined, cache)).text().catch(() => {});
	await cache.idle();
	expect(short.calls).toHaveLength(2);
});

test("cache: the allowlist applies to cached blobs", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir });
	const blob = "SHARED";
	const { fetchImpl } = upstream({ [sha(blob)]: { body: blob } });
	await (await proxyRegistry(registry(`/v2/library/nginx/blobs/${sha(blob)}`), fetchImpl, undefined, cache)).text();
	await cache.idle();
	const res = await proxyRegistry(registry(`/v2/library/ubuntu/blobs/${sha(blob)}`), fetchImpl, undefined, cache);
	expect(res.status).toBe(404);
});

test("cache: concurrent misses download once and the later ones just proxy", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir });
	const { fetchImpl, calls } = upstream({ [APK]: { body: "PACKAGE" } });
	const bodies = await Promise.all([1, 2, 3].map(async () => (await proxyApk(get(apk(APK)), fetchImpl, undefined, cache)).text()));
	expect(bodies).toEqual(["PACKAGE", "PACKAGE", "PACKAGE"]);
	await cache.idle();
	expect(files(dir).filter((f) => f.endsWith(".apk"))).toHaveLength(1);
	expect(files(dir).some((f) => f.endsWith(".tmp"))).toBe(false);
	await (await proxyApk(get(apk(APK)), fetchImpl, undefined, cache)).text();
	expect(calls.length).toBeLessThanOrEqual(3);
	expect(calls.length).toBe(3); // the three overlapping requests each proxied or filled; the fourth was a hit
});

test("cache: a client that leaves does not leave a partial file, the download finishes into the cache", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir });
	const { fetchImpl } = upstream({ [APK]: { body: "PACKAGE" } });
	const res = await proxyApk(get(apk(APK)), fetchImpl, undefined, cache);
	await res.body?.cancel();
	await cache.idle();
	expect(files(dir).some((f) => f.endsWith(".tmp"))).toBe(false);
	expect(files(dir).filter((f) => f.endsWith(".apk"))).toHaveLength(1);
});

test("cache: over the cap, the least recently used files go until 90% is left", async () => {
	const dir = tmpCache();
	const cache = new VmCache({ dir, maxBytes: 1000 });
	const names = ["a", "b", "c"].map((n) => `/alpine/v3.24/main/aarch64/${n}-1-r0.apk`);
	const { fetchImpl } = upstream(Object.fromEntries(names.map((n) => [n, { body: "x".repeat(300) }])));
	for (const n of names.slice(0, 2)) {
		await (await proxyApk(get(apk(n)), fetchImpl, undefined, cache)).text();
		await cache.idle();
		await Bun.sleep(15);
	}
	await (await proxyApk(get(apk(names[0]!)), fetchImpl, undefined, cache)).text(); // a hit: a is now newer than b
	await Bun.sleep(15);
	await (await proxyApk(get(apk(names[2]!)), fetchImpl, undefined, cache)).text(); // 900 bytes + sidecars > 1000
	await cache.idle();
	const left = files(dir).filter((f) => f.endsWith(".apk"));
	expect(left.some((f) => f.includes("/b-1"))).toBe(false);
	expect(left.some((f) => f.includes("/a-1"))).toBe(true);
	expect(left.some((f) => f.includes("/c-1"))).toBe(true);
	expect(files(dir).some((f) => f.includes("/b-1"))).toBe(false); // its sidecar went too
});

test("cache: an unwritable cache falls back to plain proxying with one warning", async () => {
	const dir = tmpCache();
	writeFileSync(join(dir, "blocker"), "a file where a directory is needed");
	const cache = new VmCache({ dir: join(dir, "blocker") });
	const { fetchImpl } = upstream({ [APK]: { body: "PACKAGE" } });
	const warn = console.warn;
	const warnings: unknown[] = [];
	console.warn = (...a: unknown[]) => void warnings.push(a);
	try {
		for (let i = 0; i < 2; i++) {
			const res = await proxyApk(get(apk(APK)), fetchImpl, undefined, cache);
			expect(await res.text()).toBe("PACKAGE");
			await cache.idle();
		}
	} finally {
		console.warn = warn;
	}
	expect(warnings).toHaveLength(1);
	expect(existsSync(join(dir, "blocker", "apk"))).toBe(false);
});

test("cache: vmHandler serves from its cacheDir", async () => {
	const dir = tmpCache();
	const { fetchImpl, calls } = upstream({ [APK]: { body: "PACKAGE" } });
	const handler = vmHandler({ fetch: fetchImpl, cacheDir: dir });
	const url = new URL(`http://localhost${apk(APK)}`);
	for (let i = 0; i < 2; i++) {
		const res = await handler(get(url.pathname), url);
		expect(await res?.text()).toBe("PACKAGE");
		await Bun.sleep(30);
	}
	expect(calls).toHaveLength(1);
});
