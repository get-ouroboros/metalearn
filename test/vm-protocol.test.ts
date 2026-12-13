import { describe, expect, test } from "bun:test";
import { newNonce, SentinelParser, shownCwd, wrapCommand } from "../web/vm-protocol.ts";

describe("wrapCommand", () => {
	test("puts the command in a quoted heredoc and prints the sentinel", () => {
		const w = wrapCommand("echo 'hi' $HOME", "abc");
		expect(w).toContain("<<'__ML_CMD_abc__'\necho 'hi' $HOME\n__ML_CMD_abc__\n");
		expect(w).toContain(". /tmp/.ml_cmd_abc </dev/null");
		expect(w).toContain("__ML_DONE_abc__ %s %s");
		expect(w.endsWith("\n")).toBe(true);
	});
	test("nonces differ", () => expect(newNonce()).not.toBe(newNonce()));
});

const done = (n: string, code: number, pwd: string) => `\n__ML_DONE_${n}__ ${code} ${pwd}\n`;

describe("SentinelParser", () => {
	test("reads output and status", () => {
		const p = new SentinelParser("n1");
		expect(p.push(`hello\n${done("n1", 3, "/home/user/a b")}`)).toBe(true);
		expect(p.out).toBe("hello\n");
		expect(p.status).toEqual({ code: 3, pwd: "/home/user/a b" });
	});
	test("a marker split across chunks", () => {
		const p = new SentinelParser("n2");
		const all = `out${done("n2", 0, "/tmp")}`;
		let finished = false;
		for (const ch of all) finished = p.push(ch);
		expect(finished).toBe(true);
		expect(p.out).toBe("out");
		expect(p.status).toEqual({ code: 0, pwd: "/tmp" });
	});
	test("caps the output", () => {
		const p = new SentinelParser("n3", 5);
		p.push("0123456789");
		p.push(done("n3", 0, "/"));
		expect(p.out).toBe("01234");
		expect(p.truncated).toBe(true);
	});
	test("stream ending without a sentinel keeps the output, drops a started sentinel", () => {
		const p = new SentinelParser("n4");
		p.push("partial");
		p.finish();
		expect(p.out).toBe("partial");
		expect(p.status).toBeUndefined();
		const q = new SentinelParser("n4");
		q.push("x\n__ML_DONE_n4__ 0");
		q.finish();
		expect(q.out).toBe("x");
	});
	test("other nonces are output", () => {
		const p = new SentinelParser("n5");
		p.push(`a${done("zzz", 0, "/")}b${done("n5", 0, "/")}`);
		expect(p.out).toContain("__ML_DONE_zzz__");
		expect(p.status?.code).toBe(0);
	});
});

describe("shownCwd", () => {
	test("relative to the home", () => {
		expect(shownCwd("/home/user")).toBe(".");
		expect(shownCwd("/home/user/a/b")).toBe("a/b");
		expect(shownCwd("/etc")).toBe("/etc");
		expect(shownCwd("/home/username")).toBe("/home/username");
	});
});
