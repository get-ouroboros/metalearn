import { expect, test } from "bun:test";
import { HELP, parseCli, relaunchArgs } from "../src/cli.ts";

const code = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.kind !== "run") throw new Error(c.kind);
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

const model = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.kind !== "run") throw new Error(c.kind);
	return c.model;
};

test("--model: claude by default; agy specs are kept; opencode is refused; bare ids are classified; empty fails", () => {
	expect(model()).toBe("claude:claude-opus-5-5");
	expect(model("--model", "claude:claude-sonnet-5")).toBe("claude:claude-sonnet-5");
	expect(model("--model", "claude-sonnet-5")).toBe("claude:claude-sonnet-5");
	expect(model("--model", "agy:gemini-4-neon-high")).toBe("agy:gemini-4-neon-high");
	expect(model("--model", "gemini-4-neon-high")).toBe("agy:gemini-4-neon-high");
	expect(() => parseCli(["--model", "opencode:google-ai-plan/gemini-4-neon-high"])).toThrow("OpenCode");
	expect(() => parseCli(["--model", " "])).toThrow("--model");
	for (const m of ["agy:", "claude:"]) expect(() => parseCli(["--model", m])).toThrow("has no model id");
	expect(parseCli(["--model", "agy:x", "--effort", "high"])).toMatchObject({ model: "agy:x", effort: "high" });
	expect(HELP).toContain("agy:<id>");
});

const vm = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.kind !== "run") throw new Error(c.kind);
	return c.vm;
};

test("--no-vm turns VM exercises off; --no-run-code alone leaves them on", () => {
	expect(vm()).toBe(true);
	expect(vm("--no-vm")).toBe(false);
	expect(vm("--no-run-code")).toBe(true);
	expect(vm("--no-run-code", "--no-vm")).toBe(false);
	expect(HELP).toContain("--no-vm");
	expect(relaunchArgs(["--no-vm", "--open"])).toEqual(["--no-vm"]);
});

const open = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.kind !== "run") throw new Error(c.kind);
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
	expect(parseCli(["--version"])).toEqual({ kind: "version" });
	expect(parseCli(["-v"])).toEqual({ kind: "version" });
	expect(parseCli(["--version", "--help"])).toEqual({ kind: "help" });
	expect(parseCli([])).toMatchObject({ kind: "run" });
	expect(HELP).toContain("--version");
});

const remote = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.kind !== "run") throw new Error(c.kind);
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

test("update [--check]: its own command; --help wins; other arguments and options fail", () => {
	expect(parseCli(["update"])).toEqual({ kind: "update", check: false });
	expect(parseCli(["update", "--check"])).toEqual({ kind: "update", check: true });
	expect(parseCli(["update", "--help"])).toEqual({ kind: "help" });
	expect(() => parseCli(["update", "--version"])).toThrow(/--version is not valid with `metalearn update`/);
	expect(() => parseCli(["update", "-v"])).toThrow(/--version is not valid with `metalearn update`/);
	expect(() => parseCli(["--yolo", "update"])).toThrow(/rc, remote-control or update first/);
	expect(() => parseCli(["update", "foo"])).toThrow(/update takes no arguments/);
	expect(() => parseCli(["update", "--yolo"])).toThrow(/--yolo is not valid with `metalearn update`/);
	expect(() => parseCli(["--check"])).toThrow(/--check is only valid with `metalearn update`/);
	expect(() => parseCli(["rc", "update"])).toThrow(/unexpected argument/);
	expect(HELP).toContain("update");
	expect(HELP).toContain("--check");
});

const voice = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.kind !== "run") throw new Error(c.kind);
	return c.voice;
};

test("voice calls are on by default; --no-voice turns them off", () => {
	expect(voice()).toBe(true);
	expect(voice("--no-voice")).toBe(false);
	expect(HELP).toContain("--no-voice");
	expect(relaunchArgs(["--no-voice", "--open"])).toEqual(["--no-voice"]);
});
