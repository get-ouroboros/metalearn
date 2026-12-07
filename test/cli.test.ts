import { expect, test } from "bun:test";
import { HELP, parseCli, relaunchArgs } from "../src/cli.ts";

const code = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.help || c.version) throw new Error("help");
	return c.code;
};

test("code running: sandboxed by default, --no-sandbox, --no-run-code (which wins)", () => {
	expect(code()).toBe("sandbox");
	expect(code("--no-sandbox")).toBe("open");
	expect(code("--no-run-code")).toBe("off");
	expect(code("--no-sandbox", "--no-run-code")).toBe("off");
	expect(HELP).toContain("--no-run-code");
	expect(HELP).toContain("--no-sandbox");
});

const open = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.help || c.version) throw new Error("help");
	return c.open;
};

test("--open: the browser is not opened unless asked; a relaunch drops it", () => {
	expect(open()).toBe(false);
	expect(open("--open")).toBe(true);
	expect(HELP).toContain("--open");
	expect(() => parseCli(["--no-open"])).toThrow();
	expect(relaunchArgs(["--port", "4318", "--open", "--yolo"])).toEqual(["--port", "4318", "--yolo"]);
	expect(relaunchArgs([])).toEqual([]);
});

test("-v / --version: asks to print the version; --help wins; the help lists it", () => {
	expect(parseCli(["--version"])).toEqual({ help: false, version: true });
	expect(parseCli(["-v"])).toEqual({ help: false, version: true });
	expect(parseCli(["--version", "--help"])).toEqual({ help: true });
	expect(parseCli([])).toMatchObject({ help: false, version: false });
	expect(HELP).toContain("--version");
});

const remote = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.help || c.version) throw new Error("help");
	return c.remote;
};

test("remote: --remote, or a leading rc / remote-control; other positionals still fail", () => {
	expect(remote()).toBe(false);
	expect(remote("--remote")).toBe(true);
	expect(remote("rc")).toBe(true);
	expect(remote("remote-control", "--yolo")).toBe(true);
	expect(remote("rc", "--port", "4318")).toBe(true);
	expect(() => parseCli(["rc", "extra"])).toThrow(/unexpected argument "extra"/);
	expect(() => parseCli(["--yolo", "rc"])).toThrow(/unexpected argument/);
	expect(() => parseCli(["task"])).toThrow(/unexpected argument "task"/);
	expect(HELP).toContain("--remote");
	expect(HELP).toContain("Tailscale");
	expect(HELP).toContain("/rc");
	// The restart info carries whether remote control was on, so /rc off before a restart sticks.
	expect(relaunchArgs(["--remote", "--open", "--yolo"])).toEqual(["--yolo"]);
	expect(relaunchArgs(["rc", "--port", "4318"])).toEqual(["--port", "4318"]);
});
