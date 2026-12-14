// The learner's shell for terminal exercises: one persistent, real (unsandboxed) bash per widget, started in the
// workspace's scratch folder. Commands are fed through stdin wrapped in a sentinel, so cd and variables persist; the
// output is everything up to the sentinel. The environment is a short allowlist, so `env` can't show the tutor's
// credentials (the log goes to the model).

import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { MAX_TERMINAL_OUTPUT, type TerminalEntry, TERMINAL_TIMEOUT_MS } from "@get-ouroboros/metalearn-protocol";

export type TerminalResult = Omit<TerminalEntry, "seq" | "ranAt">;

export interface TerminalRunnerOptions {
	/** A command running longer is killed with its shell. Default TERMINAL_TIMEOUT_MS. */
	timeoutMs?: number;
	/** A shell with no command for this long is closed. Default 10 minutes. */
	idleMs?: number;
	/** Most output characters kept per command. Default MAX_TERMINAL_OUTPUT. */
	maxOutput?: number;
}

export interface TerminalRunner {
	/** Runs `command` in the persistent shell of (workspaceId, widgetId), started in `scratch` (created if missing). */
	run(workspaceId: string, widgetId: number, scratch: string, command: string): Promise<TerminalResult>;
	/** The widget ids of the workspace that have a live shell. */
	live(workspaceId: string): number[];
	/** Closes one widget's shell (if any). */
	close(workspaceId: string, widgetId: number): void;
	closeAll(): void;
}

interface Shell {
	proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
	reader: ReadableStreamDefaultReader<Uint8Array>;
	decoder: TextDecoder;
	busy: boolean;
	idle?: ReturnType<typeof setTimeout>;
}

const ENV_COPIED = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR"] as const;

function shellEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const k of ENV_COPIED) {
		const v = process.env[k];
		if (v) env[k] = v;
	}
	env.PATH ??= "/usr/local/bin:/usr/bin:/bin";
	return { ...env, TERM: "dumb", PAGER: "cat", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1", PS1: "" };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function realpath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

/** `cwd` as the entry shows it: relative to the scratch folder, absolute when outside it. */
function shownCwd(scratchReal: string, pwd: string): string {
	const real = realpath(pwd);
	const rel = relative(scratchReal, real);
	if (rel === "") return ".";
	if (rel.startsWith("..") || isAbsolute(rel)) return real;
	return rel;
}

function startShell(scratch: string): Shell {
	const proc = Bun.spawn(["bash", "--noprofile", "--norc"], {
		cwd: scratch,
		env: shellEnv(),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
		// Its own process group, so a kill reaches everything the learner's commands started (see kill).
		detached: true,
	});
	proc.stdin.write("exec 2>&1\n");
	return { proc, reader: proc.stdout.getReader(), decoder: new TextDecoder(), busy: false };
}

const keyOf = (w: string, id: number) => `${w}:${id}`;

export function createTerminalRunner(options: TerminalRunnerOptions = {}): TerminalRunner {
	const timeoutMs = options.timeoutMs ?? TERMINAL_TIMEOUT_MS;
	const idleMs = options.idleMs ?? 10 * 60_000;
	const maxOutput = options.maxOutput ?? MAX_TERMINAL_OUTPUT;
	const shells = new Map<string, Shell>();

	const kill = (shell: Shell) => {
		clearTimeout(shell.idle);
		// The whole process group: the shell, its children and theirs (a script's subprocesses, `sh -c 'sleep 300'`).
		try {
			process.kill(-shell.proc.pid, "SIGKILL");
		} catch {
			// the group is gone, or a command moved itself out of it: at least end the shell
			try {
				shell.proc.kill("SIGKILL");
			} catch {
				// already gone
			}
		}
		void shell.reader.cancel().catch(() => {});
	};

	const drop = (key: string, shell: Shell) => {
		kill(shell);
		if (shells.get(key) === shell) shells.delete(key);
	};

	const armIdle = (key: string, shell: Shell) => {
		clearTimeout(shell.idle);
		shell.idle = setTimeout(() => drop(key, shell), idleMs);
		shell.idle.unref?.();
	};

	async function run(workspaceId: string, widgetId: number, scratch: string, command: string): Promise<TerminalResult> {
		if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Terminal exercises need macOS or Linux.");
		const key = keyOf(workspaceId, widgetId);
		let shell = shells.get(key);
		if (shell?.busy) throw new Error("A command is still running in this terminal.");
		mkdirSync(scratch, { recursive: true });
		const scratchReal = realpath(scratch);
		if (!shell) {
			shell = startShell(scratch);
			shells.set(key, shell);
		}
		const sh = shell;
		sh.busy = true;
		clearTimeout(sh.idle);
		const started = performance.now();

		const nonce = crypto.randomUUID().replaceAll("-", "");
		// The command goes through a top-level heredoc into a variable, then eval: a heredoc inside $(...) is scanned for
		// quotes by older bash (macOS's 3.2), so an unbalanced quote would hang the shell. The read always fails (it reads
		// to EOF, finding no NUL), so `|| true` keeps a learner's `set -e` from ending the shell there; `--` keeps a command
		// that starts with "-" from being read as an option of eval.
		const heredoc = `__ML_CMD_${nonce}__`;
		const marker = `\n__ML_DONE_${nonce}__ `;
		try {
			sh.proc.stdin.write(
				`IFS= read -r -d '' __ml_cmd <<'${heredoc}' || true\n${command}\n${heredoc}\neval -- "$__ml_cmd" </dev/null\nprintf '\\n__ML_DONE_${nonce}__ %s %s\\n' "$?" "$PWD"\n`,
			);
			void sh.proc.stdin.flush();
		} catch {
			// the shell is gone: the read below sees it
		}

		let out = "";
		let truncated = false;
		const keep = (s: string) => {
			if (out.length >= maxOutput) {
				if (s) truncated = true;
				return;
			}
			if (out.length + s.length > maxOutput) truncated = true;
			out += s.slice(0, maxOutput - out.length);
		};

		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			kill(sh);
		}, timeoutMs);
		// Resolves shortly after the shell exits, so a grandchild holding the pipe open can't block the read.
		const ended = sh.proc.exited.then(() => sleep(150)).then(() => "ended" as const);

		let pending = "";
		let status: { code: number; pwd: string } | undefined;
		try {
			while (!status) {
				const r = await Promise.race([sh.reader.read(), ended]);
				if (r === "ended" || r.done) break;
				pending += sh.decoder.decode(r.value, { stream: true });
				const at = pending.indexOf(marker);
				if (at < 0) {
					const safe = pending.length - (marker.length - 1);
					if (safe > 0) {
						keep(pending.slice(0, safe));
						pending = pending.slice(safe);
					}
					continue;
				}
				keep(pending.slice(0, at));
				pending = pending.slice(at + marker.length);
				// Wait for the rest of the sentinel line.
				while (!pending.includes("\n")) {
					const more = await Promise.race([sh.reader.read(), ended]);
					if (more === "ended" || more.done) break;
					pending += sh.decoder.decode(more.value, { stream: true });
				}
				// The shell ended mid-sentinel: no status, and the partial sentinel is not output.
				if (!pending.includes("\n")) {
					pending = "";
					break;
				}
				const line = pending.split("\n", 1)[0]!;
				const space = line.indexOf(" ");
				const code = Number(line.slice(0, space));
				if (space <= 0 || !Number.isInteger(code)) {
					pending = "";
					break;
				}
				status = { code, pwd: line.slice(space + 1) };
			}
		} catch {
			// the reader was cancelled by a kill
		}
		clearTimeout(timer);
		if (!status && pending) keep(pending);
		sh.busy = false;

		const result: TerminalResult = {
			command,
			output: out,
			exitCode: status && Number.isFinite(status.code) ? status.code : null,
			cwd: status ? shownCwd(scratchReal, status.pwd) : ".",
			durationMs: Math.round(performance.now() - started),
			...(timedOut ? { timedOut: true } : {}),
			...(truncated ? { truncated: true } : {}),
		};
		if (!status) {
			drop(key, sh);
			if (!timedOut) result.shellExited = true;
		} else armIdle(key, sh);
		return result;
	}

	return {
		run,
		live(workspaceId) {
			const prefix = `${workspaceId}:`;
			return [...shells.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes(":")).map((k) => Number(k.slice(prefix.length)));
		},
		close(workspaceId, widgetId) {
			const key = keyOf(workspaceId, widgetId);
			const shell = shells.get(key);
			if (shell) drop(key, shell);
		},
		closeAll() {
			for (const [key, shell] of shells) drop(key, shell);
		},
	};
}
