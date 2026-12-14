import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { installDev } from "../scripts/install-dev.ts";

const repoRoot = join(import.meta.dir, "..");
let tmp: string;
let installDir: string;
let dest: string;
let builds: number;
let outs: string[];
let errs: string[];

beforeEach(() => {
	tmp = realpathSync(mkdtempSync(join(tmpdir(), "install-dev-test-")));
	installDir = join(tmp, "bin");
	dest = join(installDir, "metalearn");
	builds = 0;
	outs = [];
	errs = [];
});

afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

const run = (argv: string[], env: Record<string, string | undefined> = {}, platform?: NodeJS.Platform) =>
	installDev(argv, {
		root: repoRoot,
		platform,
		env: { METALEARN_INSTALL_DIR: installDir, PATH: "", ...env },
		build: async () => {
			builds++;
			return true;
		},
		out: (text) => outs.push(text),
		err: (text) => errs.push(text),
	});

const seed = (content = "release binary\n") => {
	mkdirSync(installDir, { recursive: true });
	writeFileSync(dest, content);
};

test("install writes an executable shim that runs the checkout", async () => {
	expect(await run([], { PATH: process.env.PATH })).toBe(0);
	expect(builds).toBe(1);
	expect(statSync(dest).mode & 0o111).toBeTruthy();
	const result = Bun.spawnSync([dest, "--version"], { env: { ...process.env, PATH: process.env.PATH } });
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("metalearn");
});

test("reinstall replaces an existing shim", async () => {
	expect(await run([])).toBe(0);
	writeFileSync(dest, "#!/bin/sh\n# metalearn dev shim: old\n");
	expect(await run([])).toBe(0);
	expect(builds).toBe(2);
	expect(readFileSync(dest, "utf8")).toContain("src/index.ts");
});

test("refuses a non-shim regular file without building", async () => {
	seed();
	expect(await run([])).toBe(1);
	expect(builds).toBe(0);
	expect(errs.join("\n")).toContain("--force");
	expect(readFileSync(dest, "utf8")).toBe("release binary\n");
});

test("refuses an unreadable file", async () => {
	seed();
	chmodSync(dest, 0o000);
	try {
		expect(await run([])).toBe(1);
		expect(builds).toBe(0);
	} finally {
		chmodSync(dest, 0o644);
	}
});

test("refuses a symlink", async () => {
	mkdirSync(installDir, { recursive: true });
	const target = join(tmp, "target");
	writeFileSync(target, "#!/bin/sh\n# metalearn dev shim: sneaky\n");
	symlinkSync(target, dest);
	expect(await run([])).toBe(1);
	expect(builds).toBe(0);
});

test("refuses a directory, even with --force", async () => {
	mkdirSync(dest, { recursive: true });
	expect(await run([])).toBe(1);
	expect(await run(["--force"])).toBe(1);
	expect(builds).toBe(0);
	expect(errs.join("\n")).toContain("directory");
});

test("--force replaces a non-shim file", async () => {
	seed();
	expect(await run(["--force"])).toBe(0);
	expect(builds).toBe(1);
	expect(readFileSync(dest, "utf8")).toContain("metalearn dev shim");
});

test("--uninstall reports a missing file, leaves non-shims and directories, removes a shim", async () => {
	expect(await run(["--uninstall"])).toBe(1);
	expect(errs.join("\n")).toContain("does not exist");
	seed();
	errs = [];
	expect(await run(["--uninstall"])).toBe(1);
	expect(errs.join("\n")).toContain("not a dev shim");
	expect(readFileSync(dest, "utf8")).toBe("release binary\n");
	rmSync(dest);
	mkdirSync(dest);
	errs = [];
	expect(await run(["--uninstall"])).toBe(1);
	expect(errs.join("\n")).toContain("is a directory, not a dev shim; leaving it alone");
	rmSync(dest, { recursive: true });
	expect(await run([])).toBe(0);
	outs = [];
	expect(await run(["--uninstall"])).toBe(0);
	expect(outs.join("\n")).toContain("Removed");
	expect(await Bun.file(dest).exists()).toBe(false);
	expect(builds).toBe(1);
});

test("invalid flags, positionals and --force with --uninstall fail without building", async () => {
	for (const argv of [["--bogus"], ["extra"], ["--force", "--uninstall"]]) {
		errs = [];
		expect(await run(argv)).not.toBe(0);
		expect(errs.join("\n")).toContain("Usage");
	}
	expect(builds).toBe(0);
	expect(await Bun.file(dest).exists()).toBe(false);
});

test("--help prints usage and succeeds", async () => {
	expect(await run(["--help"])).toBe(0);
	expect(await run(["-h"])).toBe(0);
	expect(outs.join("\n")).toContain("Usage");
	expect(builds).toBe(0);
});

test("prints a PATH hint only when the install dir is not on PATH", async () => {
	const other = join(tmp, "other");
	mkdirSync(other);
	expect(await run([], { PATH: other, SHELL: "/bin/zsh" })).toBe(0);
	expect(outs.join("\n")).toContain(`export PATH="${installDir}:$PATH"`);
	expect(outs.join("\n")).toContain("~/.zshrc");

	outs = [];
	expect(await run([], { PATH: [other, installDir].join(delimiter) })).toBe(0);
	expect(outs.join("\n")).not.toContain("export PATH");
});

test("the bash PATH hint names ~/.bash_profile on macOS and ~/.bashrc elsewhere", async () => {
	expect(await run([], { PATH: "", SHELL: "/bin/bash" }, "darwin")).toBe(0);
	expect(outs.join("\n")).toContain("~/.bash_profile");
	outs = [];
	expect(await run([], { PATH: "", SHELL: "/bin/bash" }, "linux")).toBe(0);
	expect(outs.join("\n")).toContain("~/.bashrc");
	expect(outs.join("\n")).not.toContain("~/.bash_profile");
});

test("a symlinked PATH entry counts as the install dir", async () => {
	mkdirSync(installDir);
	const link = join(tmp, "link");
	symlinkSync(installDir, link);
	expect(await run([], { PATH: link })).toBe(0);
	expect(outs.join("\n")).not.toContain("export PATH");
});

test("warns when another metalearn earlier on PATH shadows the shim", async () => {
	const other = join(tmp, "other");
	mkdirSync(other);
	const rival = join(other, "metalearn");
	writeFileSync(rival, "#!/bin/sh\n");
	chmodSync(rival, 0o755);
	expect(await run([], { PATH: [other, installDir].join(delimiter) })).toBe(0);
	expect(errs.join("\n")).toContain(`shadows it on your PATH: ${rival}`);

	errs = [];
	expect(await run([], { PATH: [installDir, other].join(delimiter) })).toBe(0);
	expect(errs.join("\n")).not.toContain("shadows");
});
