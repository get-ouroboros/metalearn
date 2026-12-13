import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proxyApk, serveDistro, vmHandler, vmPageCsp } from "../src/vm-host.ts";
import { apkPathOf, apkRouteBase, distroUrl } from "../src/vm-urls.ts";
import { VM_APK_PATH, VM_DISTRO_PATH } from "../src/types.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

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

/** A request path to the mirror route the way unkernel builds it: the route base with the guest's path appended. */
const apk = (guestPath: string, token: string | null = "tok") => apkRouteBase("", token) + guestPath;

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

test("vmHandler: the image, the mirror, and undefined for anything else", async () => {
	const path = image();
	const handler = vmHandler({ distro: async () => path, fetch: mirror() });
	const call = (p: string, headers: Record<string, string> = {}) => handler(get(p, headers), new URL(`http://localhost${p}`));
	const img = await call(VM_DISTRO_PATH, { range: "bytes=0-3" });
	expect(img?.status).toBe(206);
	expect(await img?.text()).toBe("0123");
	expect((await call(apk("/alpine/v3.24/main/aarch64/APKINDEX.tar.gz")))?.status).toBe(200);
	expect(await call("/ext/learn/other")).toBeUndefined();
	expect(await call("/")).toBeUndefined();
	// the image can't be produced (offline, first use): a 503, not a crash
	const broken = vmHandler({ distro: async () => Promise.reject(new Error("offline")) });
	const res = await broken(get(VM_DISTRO_PATH), new URL(`http://localhost${VM_DISTRO_PATH}`));
	expect(res?.status).toBe(503);
});

test("apkRouteBase and apkPathOf: the guest path is the raw value of the last path parameter, + kept", () => {
	expect(distroUrl("http://h", "a b")).toBe(`http://h${VM_DISTRO_PATH}?token=a%20b`);
	expect(distroUrl("http://h", null)).toBe(`http://h${VM_DISTRO_PATH}`);
	expect(apkRouteBase("http://h", "t k")).toBe(`http://h${VM_APK_PATH}?token=t%20k&path=`);
	expect(apkRouteBase("http://h", null)).toBe(`http://h${VM_APK_PATH}?path=`);
	// unkernel: route.replace(/\/+$/, "") + req.path
	const url = new URL(apkRouteBase("http://h", "t").replace(/\/+$/, "") + "/alpine/v3.24/main/aarch64/libstdc++-14.apk");
	expect(url.searchParams.get("token")).toBe("t");
	expect(apkPathOf(url.search)).toBe("/alpine/v3.24/main/aarch64/libstdc++-14.apk");
	expect(apkPathOf("?path=/a%2Bb")).toBe("/a%2Bb");
	expect(apkPathOf("?token=x")).toBeUndefined();
});

test("proxyApk: a package with + in its name reaches the mirror with the + kept; the old path-suffix form is refused", async () => {
	const calls: string[] = [];
	const rest = "/alpine/v3.24/main/aarch64/libstdc++-14.2.0-r6.apk";
	expect((await proxyApk(get(apk(rest)), mirror(calls))).status).toBe(200);
	expect(calls).toEqual([`https://dl-cdn.alpinelinux.org${rest}`]);
	expect((await proxyApk(get(apk(rest, null)), mirror(calls))).status).toBe(200);
	expect((await proxyApk(get(`${VM_APK_PATH}${rest}`), mirror(calls))).status).toBe(404);
	expect((await proxyApk(get(VM_APK_PATH), mirror(calls))).status).toBe(404);
	expect(calls).toHaveLength(2);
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
