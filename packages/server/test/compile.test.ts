import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCompileEntry } from "@get-ouroboros/metalearn-server/compile";
import { metalearnWebDir } from "../src/web-dir.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function base() {
	const d = mkdtempSync(join(tmpdir(), "metalearn-compile-"));
	dirs.push(d);
	return d;
}

test("writes an entry that embeds every web file and imports the app", async () => {
	const d = base();
	const webDir = join(d, "web");
	mkdirSync(join(webDir, "assets"), { recursive: true });
	writeFileSync(join(webDir, "index.html"), "<!doctype html>");
	writeFileSync(join(webDir, "assets", "a.js"), "");
	const outFile = join(d, "build", "entry.ts");
	const files = await writeCompileEntry({ entry: join(d, "app.ts"), webDir, outFile, platform: "linux", arch: "x64" });
	expect(files).toEqual(["assets/a.js", "index.html"]);
	const source = readFileSync(outFile, "utf8");
	expect(source).toContain("@anthropic-ai/claude-agent-sdk-linux-x64/claude");
	expect(source).toContain('"../web/index.html"');
	expect(source).toContain('await import("../app.ts")');
});

test("refuses a web dir without index.html", async () => {
	const d = base();
	const webDir = join(d, "web");
	mkdirSync(webDir);
	const outFile = join(d, "entry.ts");
	await expect(writeCompileEntry({ entry: join(d, "app.ts"), webDir, outFile })).rejects.toThrow(/index\.html is missing/);
});

test("the default web dir is metalearn-web's dist", () => {
	expect(realpathSync(join(metalearnWebDir(), ".."))).toBe(realpathSync(join(import.meta.dir, "../../web")));
	expect(metalearnWebDir().endsWith("dist")).toBe(true);
});
