// The pure pieces of how the page drives the learner's shell in the VM: the wrapper that feeds one command to a
// persistent `sh` (busybox ash on Alpine: no bash, no `read -d`) and the parser that finds the end of its output. They
// mirror src/terminal.ts's bash protocol, and have no dependency on unkernel, so they are tested on their own.

import { MAX_TERMINAL_OUTPUT } from "../src/types.ts";

/** The learner's home in the VM; `shownCwd` shows directories relative to it. */
export const VM_HOME = "/home/user";

/** A fresh random token for one command's markers. */
export const newNonce = (): string => crypto.randomUUID().replaceAll("-", "");

/**
 * What to write to the shell's stdin to run `command` and report its status. The command goes into a file through a
 * quoted heredoc (no expansion, any quoting inside is safe), then the shell sources that file with stdin empty, so `cd`
 * and variables persist, and prints the sentinel with the exit status and the directory. The file stays in /tmp (small,
 * overwritten by the next command with a new nonce, gone with the VM).
 */
export function wrapCommand(command: string, nonce: string): string {
	const file = `/tmp/.ml_cmd_${nonce}`;
	const heredoc = `__ML_CMD_${nonce}__`;
	return `cat > ${file} <<'${heredoc}'\n${command}\n${heredoc}\n. ${file} </dev/null; __ml_st=$?; rm -f ${file}; printf '\\n__ML_DONE_${nonce}__ %s %s\\n' "$__ml_st" "$PWD"\n`;
}

/** The sentinel's start, as the output carries it. */
export const markerOf = (nonce: string): string => `\n__ML_DONE_${nonce}__ `;

/** `pwd` as the entry shows it: "." for the home, a path relative to it below it, absolute elsewhere. */
export function shownCwd(pwd: string, home = VM_HOME): string {
	if (pwd === home) return ".";
	if (pwd.startsWith(`${home}/`)) return pwd.slice(home.length + 1);
	return pwd;
}

/** Reads one command's output from the shell's stream: everything up to the sentinel, cut to `maxOutput`. */
export class SentinelParser {
	out = "";
	truncated = false;
	/** Set when the sentinel line was read in full. */
	status?: { code: number; pwd: string };
	private pending = "";
	private inSentinel = false;
	private readonly marker: string;

	constructor(
		nonce: string,
		private readonly maxOutput = MAX_TERMINAL_OUTPUT,
	) {
		this.marker = markerOf(nonce);
	}

	private keep(s: string) {
		if (this.out.length >= this.maxOutput) {
			if (s) this.truncated = true;
			return;
		}
		if (this.out.length + s.length > this.maxOutput) this.truncated = true;
		this.out += s.slice(0, this.maxOutput - this.out.length);
	}

	/** Feeds the next decoded chunk; true once the command's status is known (later chunks are ignored). */
	push(text: string): boolean {
		if (this.status) return true;
		if (this.inSentinel) return this.sentinelLine(text);
		this.pending += text;
		const at = this.pending.indexOf(this.marker);
		if (at < 0) {
			// The marker may be split across chunks: hold back what could be its start.
			const safe = this.pending.length - (this.marker.length - 1);
			if (safe > 0) {
				this.keep(this.pending.slice(0, safe));
				this.pending = this.pending.slice(safe);
			}
			return false;
		}
		this.keep(this.pending.slice(0, at));
		this.pending = this.pending.slice(at + this.marker.length);
		this.inSentinel = true;
		return this.sentinelLine("");
	}

	private sentinelLine(text: string): boolean {
		this.pending += text;
		const nl = this.pending.indexOf("\n");
		if (nl < 0) return false; // the rest of the sentinel line is still to come
		const line = this.pending.slice(0, nl);
		this.pending = "";
		this.inSentinel = false;
		const space = line.indexOf(" ");
		const code = Number(line.slice(0, space));
		// A malformed sentinel is not a status; the output so far stands.
		if (space <= 0 || !Number.isInteger(code)) return false;
		this.status = { code, pwd: line.slice(space + 1) };
		return true;
	}

	/** The stream ended without a (complete) sentinel: what is left over is output, unless the sentinel had begun. */
	finish() {
		if (this.status) return;
		if (this.pending && !this.inSentinel) this.keep(this.pending);
		this.pending = "";
	}
}
