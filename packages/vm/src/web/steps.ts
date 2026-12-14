// Step markers: how a long script in the VM tells the page which step it is on. A script prints a line
// `@@ml-step <percent 0-100> <text>` (through the shell function ML_STEP_SH) and the page shows the text and moves the bar
// to that share of the script's part of the progress. Pure, so it can be tested without a VM. Keep `$` followed by a brace
// out of this file: ML_STEP_SH is put into template strings.

import type { PipeOptions, Subprocess } from "unkernel/web";
import { MAX_TERMINAL_OUTPUT, type VmScriptResult } from "@get-ouroboros/metalearn-protocol";
import { VM_HOME } from "./protocol.ts";

/** What starts a marker line. */
const STEP_MARKER = "@@ml-step";

/** The environment variable that turns the markers on: without it `ml_step` prints nothing, so a script run by something
 *  that doesn't read the markers (a check script, a plain `sh -c`) has the same output as before. */
const STEP_ENV = "ML_STEPS";

/** The lines that define `ml_step PERCENT TEXT` for a script. */
export const ML_STEP_SH = `ml_step() { [ -z "$${STEP_ENV}" ] || printf '${STEP_MARKER} %s %s\\n' "$1" "$2"; }
`;

/** One step a script reported: how far the script is (0..1) and the text for the learner. */
export interface ScriptStep {
	fraction: number;
	text: string;
}

/** The step in one output line, or undefined when the line is no marker (or its percent or text is missing). A percent
 *  outside 0..100 is cut to it. */
export function parseStepLine(line: string): ScriptStep | undefined {
	const m = /^@@ml-step (\d+) (\S.*?)\s*$/.exec(line);
	if (!m) return undefined;
	return { fraction: Math.min(100, Number(m[1])) / 100, text: m[2]! };
}

/** The longest part of a line kept waiting for its end; a longer one is passed on as it is (it is no marker). */
const MAX_PENDING_LINE = 64 * 1024;

/** Splits a script's output as it arrives: the steps its marker lines report, and the rest of the output without them. */
export class StepSplitter {
	private pending = "";

	/** Feeds the next piece of output (it may end in the middle of a line). */
	push(chunk: string): { steps: ScriptStep[]; text: string } {
		const lines = (this.pending + chunk).split("\n");
		this.pending = lines.pop()!;
		const steps: ScriptStep[] = [];
		let text = "";
		for (const line of lines) {
			const step = parseStepLine(line);
			if (step) steps.push(step);
			else text += `${line}\n`;
		}
		if (this.pending.length > MAX_PENDING_LINE) {
			text += this.pending;
			this.pending = "";
		}
		return { steps, text };
	}

	/** The output has ended: the last line, which had no newline. */
	finish(): { steps: ScriptStep[]; text: string } {
		const rest = this.pending;
		this.pending = "";
		const step = parseStepLine(rest);
		return step ? { steps: [step], text: "" } : { steps: [], text: rest };
	}
}

/** The part of a kernel that runSteppedScript needs. */
export interface PipeKernel {
	spawn(file: string, args: readonly string[], opts: PipeOptions): Promise<Subprocess>;
}

/** Runs a script on pipes (not exec, which gives its output only at the end) so its output can be read as it comes. The
 *  marker lines go to `onStep`; the rest is the result's output, cut to MAX_TERMINAL_OUTPUT (the rest is read and dropped).
 *  A timeout kills the script. `onStep` is not called after this returns. */
export async function runSteppedScript(
	kernel: PipeKernel,
	script: string,
	timeoutMs: number,
	onStep: (text: string, fraction: number) => void,
): Promise<VmScriptResult> {
	const started = performance.now();
	const result = (ok: boolean, output: string, exitCode: number | null): VmScriptResult => ({
		ok,
		output: output.slice(0, MAX_TERMINAL_OUTPUT),
		exitCode,
		durationMs: Math.round(performance.now() - started),
	});
	const timeout = AbortSignal.timeout(timeoutMs);
	const timeoutText = `The script did not finish within ${Math.round(timeoutMs / 1000)} s.`;
	let proc: Subprocess | undefined;
	let settled = false;
	let resolveTimeout!: (v: "timeout") => void;
	const timedOut = new Promise<"timeout">((resolve) => (resolveTimeout = resolve));
	const onAbort = () => {
		try {
			proc?.kill("SIGKILL");
		} catch {
			// already gone
		}
		resolveTimeout("timeout");
	};
	timeout.addEventListener("abort", onAbort, { once: true });
	try {
		// spawn's own `signal` only stops the connecting, so the timeout also kills the program once it runs.
		proc = await kernel.spawn("sh", ["-c", `exec 2>&1\n${script}`], { pty: false, user: "root", cwd: VM_HOME, env: { [STEP_ENV]: "1" }, signal: timeout });
		if (timeout.aborted) onAbort();
		const p = proc;
		// stderr is merged into stdout by the script's `exec 2>&1`: discard it (a pipe nobody reads would hold output back).
		void p.stderr.cancel().catch(() => {});
		void p.stdin.close().catch(() => {});
		const decoder = new TextDecoder();
		const splitter = new StepSplitter();
		let output = "";
		const take = (piece: { steps: ScriptStep[]; text: string }) => {
			if (settled) return;
			for (const step of piece.steps) onStep(step.text, step.fraction);
			if (output.length < MAX_TERMINAL_OUTPUT) output += piece.text;
		};
		const read = async () => {
			const reader = p.stdout.getReader();
			for (;;) {
				const r = await reader.read();
				if (r.done) break;
				take(splitter.push(decoder.decode(r.value, { stream: true })));
			}
			take(splitter.push(decoder.decode()));
			take(splitter.finish());
			const end = await p.ended;
			return end.type === "exit" ? end.code : null;
		};
		const reading = read();
		// After a timeout nobody awaits it any more: its failure is no news.
		reading.catch(() => {});
		const finished = await Promise.race([reading, timedOut]);
		if (finished === "timeout" || timeout.aborted) return result(false, timeoutText, null);
		return result(finished === 0, output, finished);
	} catch (e) {
		return result(false, timeout.aborted ? timeoutText : e instanceof Error ? e.message : String(e), null);
	} finally {
		settled = true;
		timeout.removeEventListener("abort", onAbort);
		if (proc) void proc.close().catch(() => {});
	}
}
