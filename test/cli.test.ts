import { expect, test } from "bun:test";
import { HELP, parseCli } from "../src/cli.ts";

const code = (...argv: string[]) => {
	const c = parseCli(argv);
	if (c.help) throw new Error("help");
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
	if (c.help) throw new Error("help");
	return c.open;
};

test("--open: the browser is not opened unless asked", () => {
	expect(open()).toBe(false);
	expect(open("--open")).toBe(true);
	expect(HELP).toContain("--open");
	expect(() => parseCli(["--no-open"])).toThrow();
});
