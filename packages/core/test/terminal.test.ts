import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTerminalRunner, type TerminalRunnerOptions } from "../src/terminal.ts";

const dirs: string[] = [];
const runners: ReturnType<typeof createTerminalRunner>[] = [];
afterEach(() => {
	for (const r of runners.splice(0)) r.closeAll();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(options?: TerminalRunnerOptions) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-term-")));
	dirs.push(base);
	const scratch = join(base, "scratch");
	const runner = createTerminalRunner(options);
	runners.push(runner);
	return { base, scratch, run: (c: string, w = 1) => runner.run("ws", w, scratch, c), runner };
}

test("echo output, and stderr is merged with the exit code", async () => {
	const { run } = setup();
	const a = await run("echo hi");
	expect(a).toMatchObject({ command: "echo hi", output: "hi\n", exitCode: 0, cwd: "." });
	const b = await run("echo out; echo err >&2; exit_code() { return 4; }; exit_code");
	expect(b.output).toBe("out\nerr\n");
	expect(b.exitCode).toBe(4);
	expect((await run("printf abc")).output).toBe("abc");
});

test("cd and variables persist", async () => {
	const { run } = setup();
	await run("mkdir -p sub/dir && cd sub/dir && X=42");
	const r = await run('echo "$X"; pwd');
	expect(r.output.startsWith("42\n")).toBe(true);
	expect(r.cwd).toBe("sub/dir");
});

test("multi-line commands with quotes, $, backticks and heredocs", async () => {
	const { run } = setup();
	const r = await run("A='it'\"'\"'s'\necho \"$A\" `echo tick` $(echo sub)\ncat <<'EOF'\n$HOME `x`\nEOF\necho '$NOPE'");
	expect(r.output).toBe("it's tick sub\n$HOME `x`\n$NOPE\n");
	expect(r.exitCode).toBe(0);
});

test("stdin is /dev/null: cat returns at once", async () => {
	const { run } = setup();
	const r = await run("cat");
	expect(r.output).toBe("");
	expect(r.exitCode).toBe(0);
});

test("a syntax error doesn't hang the shell", async () => {
	const { run } = setup();
	const r = await run("echo 'unterminated");
	expect(r.exitCode).not.toBe(0);
	expect((await run("echo ok")).output).toBe("ok\n");
	const s = await run("if then fi )");
	expect(s.exitCode).not.toBe(0);
	expect((await run("echo ok")).output).toBe("ok\n");
});

test("a timeout kills the command and its shell; the next command starts fresh in scratch", async () => {
	const { run, scratch } = setup({ timeoutMs: 600 });
	await run("mkdir sub && cd sub && Y=1");
	const t = await run("echo before; sleep 30");
	expect(t.timedOut).toBe(true);
	expect(t.exitCode).toBeNull();
	expect(t.output).toBe("before\n");
	const r = await run('pwd; echo "[$Y]"');
	expect(r.output).toBe(`${scratch}\n[]\n`);
	expect(r.cwd).toBe(".");
});

test("exit ends the shell; the next command works in a fresh one", async () => {
	const { run } = setup();
	await run("Z=1");
	const e = await run("exit 3");
	expect(e.shellExited).toBe(true);
	expect(e.exitCode).toBeNull();
	expect((await run('echo "[$Z]"')).output).toBe("[]\n");
});

test("output is cut to the maximum and marked truncated", async () => {
	const { run } = setup({ maxOutput: 100 });
	const r = await run("yes x | head -c 5000");
	expect(r.output.length).toBe(100);
	expect(r.truncated).toBe(true);
	expect((await run("echo after")).output).toBe("after\n");
	expect((await run("echo short")).truncated).toBeUndefined();
});

test("the environment doesn't carry the process's secrets", async () => {
	process.env.ML_TEST_SECRET = "hunter2-secret";
	try {
		const { run } = setup();
		const r = await run("env; echo \"[$ML_TEST_SECRET]\"");
		expect(r.output).not.toContain("hunter2-secret");
		expect(r.output).toContain("[]");
		expect(r.output).toContain("TERM=dumb");
	} finally {
		delete process.env.ML_TEST_SECRET;
	}
});

test("a second command while one runs is refused", async () => {
	const { run, runner } = setup();
	const first = run("sleep 1; echo done");
	await expect(run("echo no")).rejects.toThrow("A command is still running in this terminal.");
	expect((await first).output).toBe("done\n");
	// another widget has its own shell
	expect((await runner.run("ws", 2, join(tmpdir()), "echo other")).output).toBe("other\n");
});

test("a cwd outside scratch is absolute", async () => {
	const { run, base } = setup();
	const r = await run(`cd ${base}`);
	expect(r.cwd).toBe(base);
	expect((await run("cd /")).cwd).toBe("/");
});

test("close drops the shell", async () => {
	const { run, runner } = setup();
	await run("W=1");
	runner.close("ws", 1);
	expect((await run('echo "[$W]"')).output).toBe("[]\n");
});

test("set -e in one command doesn't end the shell before the next", async () => {
	const { run } = setup();
	expect((await run("set -euo pipefail")).exitCode).toBe(0);
	const r = await run("echo ok");
	expect(r).toMatchObject({ output: "ok\n", exitCode: 0 });
	expect(r.shellExited).toBeUndefined();
});

test("a command starting with - is the command, not an option of eval", async () => {
	const { run } = setup();
	const r = await run("-n");
	expect(r.output).toContain("command not found");
	expect(r.exitCode).toBe(127);
});

/** Whether process `pid` exists (EPERM: it exists but belongs to someone else). Not pgrep: in some sandboxes it can't
 *  list processes, prints nothing and so would report every process as gone. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Polls for up to `ms` until `check` returns a truthy value, and returns its last value. */
async function poll<T>(check: () => T, ms = 2000): Promise<T> {
	const deadline = Date.now() + ms;
	let value = check();
	while (!value && Date.now() < deadline) {
		await Bun.sleep(25);
		value = check();
	}
	return value;
}

/** A grandchild that writes its pid to child.pid in the scratch folder, then becomes a long sleep. */
const GRANDCHILD = "sh -c 'echo $$ > child.pid; exec sleep 30'";

/** The pid the grandchild wrote, once it has (it may still be starting when the command that spawned it returns). */
function childPid(scratch: string): number | undefined {
	const file = join(scratch, "child.pid");
	if (!existsSync(file)) return undefined;
	const pid = Number(readFileSync(file, "utf8").trim());
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

test("a timeout kills grandchildren too", async () => {
	const { run, scratch } = setup({ timeoutMs: 600 });
	const t = await run(GRANDCHILD);
	expect(t.timedOut).toBe(true);
	const pid = childPid(scratch);
	expect(pid).toBeNumber();
	expect(await poll(() => !alive(pid!))).toBe(true);
});

test("close kills background grandchildren", async () => {
	const { run, runner, scratch } = setup();
	await run(`(${GRANDCHILD} &) ; true`);
	const pid = await poll(() => childPid(scratch));
	expect(pid).toBeNumber();
	expect(await poll(() => alive(pid!))).toBe(true);
	runner.close("ws", 1);
	expect(await poll(() => !alive(pid!))).toBe(true);
});
