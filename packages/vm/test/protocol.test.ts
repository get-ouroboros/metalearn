import { describe, expect, test } from "bun:test";
import { MAX_COMMAND_CHARS } from "@get-ouroboros/metalearn-protocol";
import { CommandRecorder, commandOfHistory, FULLSCREEN_NOTE, isFullScreen, newNonce, plainText, SHELL_ARGS, SHELL_RC, shellEnv, ShellStream, shownCwd, type ShellEvent } from "../src/web/protocol.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const start = (n: string, line: string) => `\x1b]133;${n};C;${b64(line)}\x07`;
const end = (n: string, code: number, pwd: string) => `\x1b]133;${n};D;${code};${b64(pwd)}\x07`;
const history = (n: number, cmd: string) => `${String(n).padStart(5)}  ${cmd}\n`;

/** Feeds `text` to a stream in chunks of `size` characters and returns the events, data merged. */
function parse(nonce: string, text: string, size = text.length || 1): ShellEvent[] {
	const stream = new ShellStream(nonce);
	const events: ShellEvent[] = [];
	for (let i = 0; i < text.length; i += size) events.push(...stream.push(text.slice(i, i + size)));
	events.push(...stream.finish());
	const merged: ShellEvent[] = [];
	for (const e of events) {
		const last = merged[merged.length - 1];
		if (e.type === "data" && last?.type === "data") last.text += e.text;
		else merged.push({ ...e });
	}
	return merged;
}

describe("shell setup", () => {
	test("the rc keeps the nonce out of the environment and leaves no template hole", () => {
		expect(SHELL_RC).toContain("unset ML_NONCE");
		expect(SHELL_RC).not.toContain("${");
		expect(SHELL_ARGS).toContain("-i");
	});
	test("the prompt shows the VM's host name (a multi-node exercise's node name)", () => {
		expect(SHELL_RC).toContain(String.raw`\u@\h`);
		expect(SHELL_RC).not.toContain("@alpine");
	});
	test("the rc is valid bash", () => {
		const r = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(SHELL_RC) });
		expect(r.stderr.toString()).toBe("");
		expect(r.exitCode).toBe(0);
	});
	test("the environment names a real terminal and an editor", () => {
		const env = shellEnv("abc");
		expect(env).toMatchObject({ TERM: "xterm-256color", EDITOR: "vi", PAGER: "less", ML_NONCE: "abc" });
	});
	test("nonces differ", () => expect(newNonce()).not.toBe(newNonce()));
});

describe("commandOfHistory", () => {
	test("drops the number and the newline, keeps the command's own spaces inside", () => {
		expect(commandOfHistory(history(3, "echo  hi   there"))).toBe("echo  hi   there");
		expect(commandOfHistory("  12*  ls -l\n")).toBe("ls -l");
		expect(commandOfHistory("")).toBe("");
	});
});

describe("ShellStream", () => {
	test("splits a command's start and end from the data around them", () => {
		const text = `prompt$ \r\n${start("n1", history(1, "echo hi"))}hi\r\n${end("n1", 0, "/home/user")}prompt$ `;
		expect(parse("n1", text)).toEqual([
			{ type: "data", text: "prompt$ \r\n" },
			{ type: "start", command: "echo hi" },
			{ type: "data", text: "hi\r\n" },
			{ type: "end", code: 0, pwd: "/home/user" },
			{ type: "data", text: "prompt$ " },
		]);
	});
	test("is the same however the stream is cut, even one character at a time", () => {
		const text = `a${start("n2", history(1, "ls ünï"))}out\x1b[1mbold\x1b[0m${end("n2", 3, "/tmp/ä b")}z`;
		const whole = parse("n2", text);
		for (const size of [1, 2, 3, 5, 7, 11]) expect(parse("n2", text, size)).toEqual(whole);
		expect(whole.filter((e) => e.type !== "data")).toEqual([
			{ type: "start", command: "ls ünï" },
			{ type: "end", code: 3, pwd: "/tmp/ä b" },
		]);
	});
	test("markers with another nonce are ordinary data", () => {
		const forged = `${start("evil", history(1, "rm -rf /"))}${end("evil", 0, "/")}`;
		expect(parse("n3", forged)).toEqual([{ type: "data", text: forged }]);
		expect(parse("n3", forged, 1)).toEqual([{ type: "data", text: forged }]);
	});
	test("an unfinished marker at the end of the stream comes out as data", () => {
		const half = `x\x1b]133;n4;C;${b64("echo")}`;
		const events = parse("n4", half);
		expect(events.map((e) => e.type)).toEqual(["data"]);
		expect(events.map((e) => (e.type === "data" ? e.text : "")).join("")).toBe(half);
	});
	test("a marker with the right nonce but a broken payload is dropped", () => {
		expect(parse("n5", `a\x1b]133;n5;D;oops;x\x07b\x1b]133;n5;Q\x07c`)).toEqual([{ type: "data", text: "abc" }]);
	});
	test("an endless marker is passed on as data, not held for ever", () => {
		const text = `\x1b]133;n6;C;${"A".repeat(20_000)}`;
		const joined = parse("n6", text, 4096)
			.map((e) => (e.type === "data" ? e.text : ""))
			.join("");
		expect(joined).toBe(text);
	});
	test("other escape sequences, and an ESC that is not a marker, pass through", () => {
		const text = "\x1b[?2004h\x1b]0;title\x07\x1b]133;other;D;0;\x07\x1b";
		expect(parse("n7", text, 1)).toEqual([{ type: "data", text }]);
	});
});

describe("plainText", () => {
	test("strips colours, cursor movement, titles and charset escapes", () => {
		expect(plainText("\x1b[1;32mok\x1b[0m \x1b[K\x1b]0;t\x07done\x1b(B\x1b[?2004l")).toBe("ok done");
	});
	test("a carriage return overwrites its line, a backspace erases", () => {
		expect(plainText("10%\r50%\r100%\r\nnext\r\n")).toBe("100%\nnext\n");
		expect(plainText("abc\b\bX")).toBe("aX");
		expect(plainText("abc\b\b\b")).toBe("");
		expect(plainText("abcd\b\b\bX")).toBe("aX");
		expect(plainText("a\r\nb")).toBe("a\nb");
	});
	test("drops other control characters, keeps tabs and newlines", () => {
		expect(plainText("a\tb\x00\x07c\nd")).toBe("a\tbc\nd");
	});
});

describe("isFullScreen", () => {
	test("the alternate screen and cursor placement count, a plain colour or a home+clear does not", () => {
		expect(isFullScreen("\x1b[?1049h\x1b[H")).toBe(true);
		expect(isFullScreen("x\x1b[24;1Hy")).toBe(true);
		expect(isFullScreen("\x1b[12;0H")).toBe(true);
		expect(isFullScreen("\x1b[H\x1b[Jtop\x1b[7mhead\x1b[m")).toBe(false);
		expect(isFullScreen("\x1b[1;1Hx\x1b[31mred")).toBe(false);
		expect(isFullScreen("plain")).toBe(false);
	});
});

const clock =
	(...times: number[]) =>
	() =>
		times.shift() ?? 0;

const run = (events: ShellEvent[], max?: number, now = clock(100, 350)) => {
	const rec = new CommandRecorder(max, now);
	let entry;
	for (const e of events) entry = rec.feed(e) ?? entry;
	return { rec, entry };
};

describe("CommandRecorder", () => {
	test("builds an entry: the command, its output, status, directory and time", () => {
		const { entry } = run([
			{ type: "start", command: "cat notes" },
			{ type: "data", text: "line 1\r\n\x1b[31mred\x1b[0m\r\n" },
			{ type: "end", code: 2, pwd: "/home/user/proj" },
		]);
		expect(entry).toEqual({ command: "cat notes", output: "line 1\nred\n", exitCode: 2, cwd: "proj", durationMs: 250 });
	});
	test("a long full-screen session is the note alone, not marked truncated", () => {
		const { entry } = run(
			[{ type: "start", command: "top" }, { type: "data", text: "\x1b[?1049h" + "\x1b[5;1Hx".repeat(4000) }, { type: "end", code: 0, pwd: "/home/user" }],
			100,
		);
		expect(entry?.output).toBe(FULLSCREEN_NOTE);
		expect(entry?.truncated).toBeUndefined();
	});
	test("a prompt's end mark with no command (the first one, an empty line) makes no entry", () => {
		const rec = new CommandRecorder();
		expect(rec.feed({ type: "data", text: "$ " })).toBeUndefined();
		expect(rec.feed({ type: "end", code: 0, pwd: "/home/user" })).toBeUndefined();
	});
	test("output typed at the prompt, between commands, is not kept", () => {
		const rec = new CommandRecorder();
		rec.feed({ type: "data", text: "typed at the prompt" });
		rec.feed({ type: "start", command: "true" });
		const entry = rec.feed({ type: "end", code: 0, pwd: "/home/user" });
		expect(entry?.output).toBe("");
		expect(entry?.cwd).toBe(".");
	});
	test("the directory shows relative to home, absolute outside it", () => {
		expect(shownCwd("/home/user")).toBe(".");
		expect(shownCwd("/home/user/a/b")).toBe("a/b");
		expect(shownCwd("/tmp")).toBe("/tmp");
		expect(shownCwd("/home/username")).toBe("/home/username");
	});
	test("a full-screen program is logged by its command and a note", () => {
		const { entry } = run([
			{ type: "start", command: "vi /etc/hosts" },
			{ type: "data", text: "\x1b[?1049h\x1b[H\x1b[J\x1b[2;1H~\x1b[3;1H~" },
			{ type: "data", text: "\x1b[?1049l" },
			{ type: "end", code: 0, pwd: "/home/user" },
		]);
		expect(entry).toMatchObject({ command: "vi /etc/hosts", output: FULLSCREEN_NOTE, exitCode: 0 });
	});
	test("cuts the output and says so", () => {
		const { entry } = run([{ type: "start", command: "seq" }, { type: "data", text: "0123456789" }, { type: "end", code: 0, pwd: "/tmp" }], 5);
		expect(entry).toMatchObject({ output: "01234", truncated: true, cwd: "/tmp" });
	});
	test("a flood is cut while it is read, not kept whole", () => {
		const rec = new CommandRecorder(10);
		rec.feed({ type: "start", command: "yes" });
		for (let i = 0; i < 50; i++) rec.feed({ type: "data", text: "yyyyyyyyyy\n" });
		const entry = rec.feed({ type: "end", code: 0, pwd: "/tmp" });
		expect(entry?.truncated).toBe(true);
		expect(entry?.output.length).toBe(10);
	});
	test("when the shell exits mid-command the entry is marked and carries the status", () => {
		const rec = new CommandRecorder(undefined, clock(0, 40));
		rec.feed({ type: "start", command: "exit 3" });
		rec.feed({ type: "data", text: "exit\r\n" });
		expect(rec.exit(3)).toEqual({ command: "exit 3", output: "exit\n", exitCode: 3, cwd: ".", durationMs: 40, shellExited: true });
		expect(rec.exit(0)).toBeUndefined();
	});
	test("an exit at an idle prompt makes no entry", () => {
		expect(new CommandRecorder().exit(0)).toBeUndefined();
	});
	test("a missing or oversized command is made fit for the server", () => {
		expect(run([{ type: "start", command: "" }, { type: "end", code: 0, pwd: "/" }]).entry?.command).toBe("(unknown command)");
		expect(run([{ type: "start", command: "x".repeat(MAX_COMMAND_CHARS + 50) }, { type: "end", code: 0, pwd: "/" }]).entry?.command.length).toBe(MAX_COMMAND_CHARS);
	});
	test("the cwd of an entry is the directory after the command (cd)", () => {
		const rec = new CommandRecorder();
		rec.feed({ type: "start", command: "cd /var" });
		expect(rec.feed({ type: "end", code: 0, pwd: "/var" })?.cwd).toBe("/var");
	});
});
