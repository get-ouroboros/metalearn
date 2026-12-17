import { expect, test } from "bun:test";
import { MAX_TERMINAL_OUTPUT } from "@get-ouroboros/metalearn-protocol";
import type { PipeOptions, PtyEnd, Subprocess } from "unkernel/web";
import { GIT_PROVISION } from "../src/web/git.ts";
import { k3sProvision, k3sWaitNodes } from "../src/web/k3s.ts";
import { ML_STEP_SH, parseStepLine, runSteppedScript, StepSplitter, type PipeKernel } from "../src/web/steps.ts";

test("a marker line gives its fraction and text", () => {
	expect(parseStepLine("@@ml-step 40 Installing git…")).toEqual({ fraction: 0.4, text: "Installing git…" });
	expect(parseStepLine("@@ml-step 0 Waiting (12 s)…\r")).toEqual({ fraction: 0, text: "Waiting (12 s)…" });
	expect(parseStepLine("@@ml-step 250 Too far")).toEqual({ fraction: 1, text: "Too far" });
});

test("other lines are no markers", () => {
	for (const line of ["", "hello", "@@ml-step", "@@ml-step 40", "@@ml-step 40 ", "@@ml-step x text", " @@ml-step 40 text", "@@ml-step -5 text"]) expect(parseStepLine(line)).toBeUndefined();
});

test("the splitter takes markers out and keeps the rest, also across pieces", () => {
	const s = new StepSplitter();
	expect(s.push("one\n@@ml-step 10 Fir")).toEqual({ steps: [], text: "one\n" });
	expect(s.push("st\ntwo\n@@ml-step 20 Second\nthr")).toEqual({
		steps: [
			{ fraction: 0.1, text: "First" },
			{ fraction: 0.2, text: "Second" },
		],
		text: "two\n",
	});
	expect(s.finish()).toEqual({ steps: [], text: "thr" });
	expect(s.finish()).toEqual({ steps: [], text: "" });
});

test("a marker at the very end, without a newline, still counts", () => {
	const s = new StepSplitter();
	s.push("@@ml-step 90 Last");
	expect(s.finish()).toEqual({ steps: [{ fraction: 0.9, text: "Last" }], text: "" });
});

test("a very long line without a newline is passed on", () => {
	const s = new StepSplitter();
	const long = "x".repeat(70_000);
	expect(s.push(long).text).toBe(long);
	expect(s.finish().text).toBe("");
});

/** Runs a script's text under sh, as the page does, with or without the markers on. */
function run(script: string, steps: boolean): string {
	return Bun.spawnSync(["sh", "-c", script], { env: { PATH: process.env.PATH!, ...(steps ? { ML_STEPS: "1" } : {}) } }).stdout.toString();
}

test("ml_step prints a marker only when asked to", () => {
	const script = `${ML_STEP_SH}ml_step 30 "Doing it (5 s)…"\necho done\n`;
	expect(run(script, false)).toBe("done\n");
	const out = run(script, true);
	expect(out).toBe("@@ml-step 30 Doing it (5 s)…\ndone\n");
	expect(new StepSplitter().push(out)).toEqual({ steps: [{ fraction: 0.3, text: "Doing it (5 s)…" }], text: "done\n" });
});

/** The `ml_step` calls in a script: where (a percent, or an arithmetic expression) and the text. */
const texts = (script: string) => [...script.matchAll(/^\s*ml_step (\$\(\(.*?\)\)|\S+) "([^"]*)"/gm)].map((m) => ({ at: m[1]!, text: m[2]! }));

test("the long scripts report their steps, in order and rising", () => {
	expect(texts(GIT_PROVISION)).toEqual([
		{ at: "5", text: "Installing git…" },
		{ at: "70", text: "Configuring git…" },
	]);
	const k3s = texts(k3sProvision());
	expect(k3s.map((s) => s.text)).toEqual([
		"Checking that this VM can run Kubernetes…",
		"Retrying the Kubernetes download…",
		"Installing iptables…",
		"Downloading Kubernetes (k3s)…",
		"Setting up the image registry mirror…",
		"Starting Kubernetes (k3s)…",
		"Waiting for the Kubernetes node to be Ready ($i s)…",
		"Setting up kubectl…",
		"Waiting for CoreDNS…",
	]);
	const fixed = k3s.filter((s) => /^\d+$/.test(s.at)).map((s) => Number(s.at));
	expect(fixed).toEqual(fixed.toSorted((a, b) => a - b));
	expect(texts(k3sProvision({ role: "agent", address: "10.0.0.2", serverAddress: "10.0.0.1", token: "t" })).map((s) => s.text)).toContain("Joining the Kubernetes cluster ($i s)…");
	expect(texts(k3sWaitNodes(2))[0]!.text).toBe("Waiting for every node to be Ready ($i s)…");
});

// A fake process whose stdout the test controls.
function fakeProc() {
	let out!: ReadableStreamDefaultController<Uint8Array>;
	let end!: (e: PtyEnd) => void;
	const enc = new TextEncoder();
	const signals: (string | undefined)[] = [];
	let closed = false;
	const proc = {
		pid: 1,
		stdout: new ReadableStream<Uint8Array>({ start: (c) => void (out = c) }),
		stderr: new ReadableStream<Uint8Array>(),
		stdin: new WritableStream(),
		ended: new Promise<PtyEnd>((r) => (end = r)),
		kill: (s?: string) => void signals.push(s),
		close: async () => void (closed = true),
	} as unknown as Subprocess;
	return {
		proc,
		signals,
		isClosed: () => closed,
		write: (t: string) => out.enqueue(enc.encode(t)),
		endOut: () => out.close(),
		failOut: (e: Error) => out.error(e),
		exit: (code: number) => end({ type: "exit", code }),
		end,
	};
}

function kernelOf(f: ReturnType<typeof fakeProc>) {
	const calls: { file: string; args: readonly string[]; opts: PipeOptions }[] = [];
	const kernel: PipeKernel = {
		spawn: async (file, args, opts) => {
			calls.push({ file, args, opts });
			return f.proc;
		},
	};
	return { kernel, calls };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("steps arrive while the script runs, markers split across chunks are found and removed from the output", async () => {
	const f = fakeProc();
	const { kernel, calls } = kernelOf(f);
	const steps: [string, number][] = [];
	const done = runSteppedScript(kernel, "echo hi", 5000, (t, p) => steps.push([t, p]));
	await tick();
	f.write("hello\n@@ml-step 25 Fir");
	await tick();
	expect(steps).toEqual([]);
	f.write("st\nmore\n");
	await tick();
	expect(steps).toEqual([["First", 0.25]]);
	f.write("@@ml-step 100 Last");
	f.endOut();
	f.exit(0);
	const r = await done;
	expect(steps).toEqual([["First", 0.25], ["Last", 1]]);
	expect(r).toMatchObject({ ok: true, exitCode: 0, output: "hello\nmore\n" });
	expect(calls[0]!.file).toBe("sh");
	expect(calls[0]!.args[1]).toBe("exec 2>&1\necho hi");
	expect(calls[0]!.opts).toMatchObject({ pty: false, user: "root", cwd: "/home/user", env: { ML_STEPS: "1" } });
	expect(f.isClosed()).toBe(true);
});

test("the output is cut to the maximum but stdout is still drained", async () => {
	const f = fakeProc();
	const { kernel } = kernelOf(f);
	const steps: string[] = [];
	const done = runSteppedScript(kernel, "x", 5000, (t) => steps.push(t));
	const line = `${"a".repeat(99)}\n`;
	for (let i = 0; i < (MAX_TERMINAL_OUTPUT / 100) * 3; i++) f.write(line);
	f.write("@@ml-step 50 Late\n");
	f.endOut();
	f.exit(0);
	const r = await done;
	expect(r.output.length).toBe(MAX_TERMINAL_OUTPUT);
	expect(steps).toEqual(["Late"]);
});

test("a non-zero exit is not ok and keeps the code", async () => {
	const f = fakeProc();
	const { kernel } = kernelOf(f);
	const done = runSteppedScript(kernel, "x", 5000, () => {});
	f.write("boom\n");
	f.endOut();
	f.exit(3);
	expect(await done).toMatchObject({ ok: false, exitCode: 3, output: "boom\n" });
});

test("an end that is no exit has no exit code", async () => {
	const f = fakeProc();
	const { kernel } = kernelOf(f);
	const done = runSteppedScript(kernel, "x", 5000, () => {});
	f.endOut();
	f.end({ type: "signal", signal: 9, coreDumped: false });
	expect(await done).toMatchObject({ ok: false, exitCode: null });
});

test("a timeout kills the script, says so, and later output reaches nobody", async () => {
	const f = fakeProc();
	const { kernel } = kernelOf(f);
	const steps: string[] = [];
	const unhandled: unknown[] = [];
	const onUnhandled = (e: unknown) => void unhandled.push(e);
	process.on("unhandledRejection", onUnhandled);
	try {
		const r = await runSteppedScript(kernel, "sleep", 30, (t) => steps.push(t));
		expect(r).toMatchObject({ ok: false, exitCode: null, output: "The script did not finish within 0 s." });
		expect(f.signals).toEqual(["SIGKILL"]);
		expect(f.isClosed()).toBe(true);
		f.write("@@ml-step 10 Late\n");
		f.failOut(new Error("stdout broke"));
		await tick();
		await tick();
		expect(steps).toEqual([]);
		expect(unhandled).toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("late output after the finish does not call onStep", async () => {
	const f = fakeProc();
	const { kernel } = kernelOf(f);
	const steps: string[] = [];
	const done = runSteppedScript(kernel, "x", 5000, (t) => steps.push(t));
	f.endOut();
	f.exit(0);
	await done;
	await tick();
	expect(steps).toEqual([]);
});

test("a spawn failure is a failed result with its message", async () => {
	const kernel: PipeKernel = { spawn: async () => Promise.reject(new Error("no guest")) };
	expect(await runSteppedScript(kernel, "x", 5000, () => {})).toMatchObject({ ok: false, exitCode: null, output: "no guest" });
});
