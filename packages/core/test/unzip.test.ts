import { expect, test } from "bun:test";
import { sanitizeFileName } from "../src/db.ts";
import { unzip, type UnzipLimits } from "../src/unzip.ts";
import { makeZip } from "./zip.ts";

const limits: UnzipLimits = { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 2000 };

async function read(data: Uint8Array, over: Partial<UnzipLimits> = {}) {
	const out: [string, string][] = [];
	for await (const f of unzip(data, { ...limits, ...over })) out.push([f.name, new TextDecoder().decode(f.data)]);
	return out;
}
const names = async (...paths: string[]) => (await read(makeZip(paths.map((name) => ({ name, data: "x" }))))).map(([n]) => n);

test("unzip: stored and deflated entries, plain and zip64, with a comment", async () => {
	for (const zip64 of [false, true]) {
		const zip = makeZip([{ name: "a.md", data: "stored" }, { name: "b.md", data: "deflated ".repeat(20), deflate: true }], { zip64, comment: "hi" });
		expect(await read(zip)).toEqual([["a.md", "stored"], ["b.md", "deflated ".repeat(20)]]);
	}
});

test("unzip: folders, links, empty, hidden and system files are skipped and do not count", async () => {
	const zip = makeZip([
		{ name: "lectures/" },
		{ name: "lectures/a.md", data: "a" },
		{ name: "__MACOSX/lectures/._a.md", data: "junk" },
		{ name: "lectures/.DS_Store", data: "junk" },
		{ name: ".git/config", data: "junk" },
		{ name: "lectures/Thumbs.db", data: "junk" },
		{ name: "desktop.ini", data: "junk" },
		{ name: "lectures/empty.txt" },
		{ name: "lectures/link", data: "/etc/passwd", mode: 0o120777 },
		{ name: "lectures/sub", data: "x", mode: 0o040755 },
	]);
	expect(await read(zip, { maxFiles: 1 })).toEqual([["a.md", "a"]]);
	await expect(read(makeZip([{ name: "dir/" }, { name: ".hidden", data: "x" }]))).rejects.toThrow("no files");
	await expect(read(makeZip([]))).rejects.toThrow("no files");
});

test("unzip: flat names in natural order, without the shared root folder", async () => {
	expect(await names("c/10-x/b.pdf", "c/2-y/a.pdf", "c\\2-y\\sub\\z.pdf")).toEqual(["2-y - a.pdf", "2-y - sub - z.pdf", "10-x - b.pdf"]);
	expect(await names("a/x.md", "b/x.md")).toEqual(["a - x.md", "b - x.md"]);
	expect(await names("a/x.md", "y.md")).toEqual(["a - x.md", "y.md"]);
	expect(await names("./", "./a.md", "./b/./c.md", "./.hidden")).toEqual(["a.md", "b - c.md"]);
});

test("unzip: traversal and absolute paths cannot leave the folder", async () => {
	expect(await names("../evil.md", "a/../../evil.md", "..\\evil.md", "/etc/passwd", "C:\\x\\y?.md")).toEqual(["C - x - y.md", "etc - passwd"]);
});

test("unzip: names that are not UTF-8, and long names keep their extension", async () => {
	const zip = makeZip([{ name: new Uint8Array([0x63, 0x61, 0x66, 0xe9]), data: "x" }]);
	expect((await read(zip))[0]?.[0]).toBe("café");
	for (const [path, end] of [[`${"f".repeat(200)}/lecture.pdf`, "f - lecture.pdf"], [`d/${"n".repeat(200)}.pdf`, "n.pdf"], [`${"ф".repeat(100)}/${"語".repeat(100)}.pdf`, "語.pdf"]] as const) {
		const long = (await names(path, "other.md")).find((n) => n !== "other.md") as string;
		expect(long.endsWith(end)).toBe(true);
		expect(sanitizeFileName(long)).toBe(long);
		expect(Buffer.byteLength(long)).toBeLessThanOrEqual(240);
	}
});

const first = async (zip: Uint8Array, over: Partial<UnzipLimits> = {}) => unzip(zip, { ...limits, ...over }).next();

test("unzip: refuses before the first file what the directory shows", async () => {
	const ok = { name: "a", data: "x" };
	await expect(first(makeZip([ok, { name: "b", data: "x" }]), { maxFiles: 1 })).rejects.toThrow("The archive holds 2 files; at most 1 more can be attached.");
	await expect(first(makeZip([ok, { name: "b", data: "x".repeat(1001), deflate: true }]))).rejects.toThrow("limit per file");
	await expect(first(makeZip([ok, { name: "b", data: "xx" }]), { maxTotalBytes: 2 })).rejects.toThrow("add up to");
	await expect(first(makeZip([ok, { name: "b", data: "x", flags: 1 }]))).rejects.toThrow("password-protected");
	await expect(first(makeZip([ok, { name: "b", data: "x", method: 99 }]))).rejects.toThrow("password-protected");
	await expect(first(makeZip([ok, { name: "b", data: "x", method: 12 }]))).rejects.toThrow("compression method");
});

test("unzip: corrupt and truncated archives, a wrong CRC and a lying size", async () => {
	const zip = makeZip([{ name: "a", data: "hello".repeat(10), deflate: true }]);
	for (const bad of [new Uint8Array(), new TextEncoder().encode("not a zip at all, just some text here"), zip.subarray(0, zip.length - 5), zip.subarray(20)]) await expect(read(bad)).rejects.toThrow("valid zip");
	for (const zip64 of [false, true]) {
		// any single damaged byte is refused or harmless, never another error
		const good = makeZip([{ name: "a", data: "hello".repeat(10), deflate: true }], { zip64 });
		for (let i = 0; i < good.length; i++) {
			const bad = good.slice();
			bad[i] = (bad[i] as number) ^ 0xff;
			await read(bad).catch((e: Error) => expect(e.name).toBe("UnzipError"));
		}
	}
	await expect(read(makeZip([{ name: "a", data: "hello", crc: 1 }]))).rejects.toThrow("damaged");
	await expect(read(makeZip([{ name: "a", data: "x".repeat(100_000), deflate: true, size: 10 }]))).rejects.toThrow("damaged");
	await expect(read(makeZip([{ name: "a", data: "hello", deflate: true, size: 500 }]))).rejects.toThrow("damaged");
	await expect(read(makeZip([{ name: "a", data: "hello", size: 4 }]))).rejects.toThrow("damaged");
});
