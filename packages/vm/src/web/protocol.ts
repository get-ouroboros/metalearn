// The pure pieces of how the page drives the learner's terminal in the VM: the shell setup that makes bash mark where
// each command starts and ends, the parser that takes those marks out of the pty's output, and the recorder that turns
// what lies between them into a TerminalEntry. They have no dependency on unkernel or xterm, so they are tested on
// their own (packages/vm/test/protocol.test.ts).
//
// The learner's shell is bash on a real pty (busybox ash has no way to tell the page which command was run). The rc file
// below emits OSC sequences in the style of OSC 133 shell integration, with a per-session nonce so that program output
// can't forge them:
//   ESC ] 133 ; <nonce> ; C ; <base64 of the command line> BEL      the command is about to run (bash's PS0)
//   ESC ] 133 ; <nonce> ; D ; <exit status> ; <base64 of $PWD> BEL  it ended, before the next prompt (PROMPT_COMMAND)
// The nonce lives in an unexported shell variable, so the programs the learner runs never see it. The learner can type
// the sequences themselves, of course; this is about keeping program output (a `cat` of a hostile file) honest, not
// about keeping the learner out of their own log.

/* eslint-disable no-control-regex -- terminal escape sequences are what this file reads */
import { MAX_COMMAND_CHARS, MAX_TERMINAL_OUTPUT, type TerminalEntry } from "@get-ouroboros/metalearn-protocol";

/** The learner's home in the VM; `shownCwd` shows directories relative to it. */
export const VM_HOME = "/home/user";

/** A fresh random token for one shell's markers. */
export const newNonce = (): string => crypto.randomUUID().replaceAll("-", "");

/** Where the rc file is written (as root, world-readable) and read by the learner's bash. */
export const SHELL_RC_PATH = "/etc/ml-bashrc";

/** What bash is started with: `bash --rcfile SHELL_RC_PATH -i`, with ML_NONCE in its environment (the rc moves it into an
 *  unexported variable). Not a login shell: the VM's /etc/profile adds nothing the exercises need. */
export const SHELL_ARGS: readonly string[] = ["--rcfile", SHELL_RC_PATH, "-i"];

/** The environment of the learner's shell, besides HOME, USER and PATH, which unkernel sets for the user. */
export function shellEnv(nonce: string): Record<string, string> {
	return { TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "C.UTF-8", PAGER: "less", EDITOR: "vi", VISUAL: "vi", HOME: VM_HOME, ML_NONCE: nonce };
}

/** The rc file. Keep `$` followed by a brace out of it: it is a template string. */
export const SHELL_RC = String.raw`# metalearn: the learner's shell, with marks for the page (see packages/vm/src/web/protocol.ts).
__ml_n=$ML_NONCE
unset ML_NONCE
HISTCONTROL= HISTIGNORE= HISTSIZE=5000
shopt -s checkwinsize
alias ls='ls --color=auto' ll='ls -l' grep='grep --color=auto'
PS0='\e]133;$__ml_n;C;$(HISTTIMEFORMAT= history 1 | base64 -w0)\a'
__ml_done() { local st=$?; printf '\e]133;%s;D;%s;%s\a' "$__ml_n" "$st" "$(printf %s "$PWD" | base64 -w0)"; }
PROMPT_COMMAND=__ml_done
PS1='\[\e[1;32m\]\u@alpine\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ '
`;

/** `pwd` as the entry shows it: "." for the home, a path relative to it below it, absolute elsewhere. */
export function shownCwd(pwd: string, home = VM_HOME): string {
	if (pwd === home) return ".";
	if (pwd.startsWith(`${home}/`)) return pwd.slice(home.length + 1);
	return pwd;
}

export type ShellEvent =
	/** Terminal output, with the markers taken out: what the terminal shows. */
	| { type: "data"; text: string }
	/** A command is about to run. */
	| { type: "start"; command: string }
	/** It ended, with its exit status and the shell's directory. */
	| { type: "end"; code: number; pwd: string };

const ESC = "\x1b";
const BEL = "\x07";
/** A marker longer than this without its end is not one. */
const MAX_MARKER = 16_384;

const fromBase64 = (s: string): string => {
	try {
		return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
	} catch {
		return "";
	}
};

/** `history 1`'s line ("  12  command") as the command the learner typed. */
export const commandOfHistory = (line: string): string => line.replace(/^\s*\d+\*?(?: {2}|\t)/, "").trim();

/** Splits the pty's decoded output into terminal data and the shell's markers. Only markers carrying this stream's nonce
 *  count: any other escape sequence stays in the data, for the terminal to ignore or show. A marker split across chunks
 *  is held back until it is whole. */
export class ShellStream {
	private pending = "";
	private readonly prefix: string;

	constructor(nonce: string) {
		this.prefix = `${ESC}]133;${nonce};`;
	}

	push(text: string): ShellEvent[] {
		const events: ShellEvent[] = [];
		const data = (t: string) => {
			if (t) events.push({ type: "data", text: t });
		};
		this.pending += text;
		for (;;) {
			const at = this.pending.indexOf(this.prefix);
			if (at < 0) {
				// What could be the start of a marker waits for the next chunk.
				let keep = Math.min(this.pending.length, this.prefix.length - 1);
				while (keep > 0 && !this.prefix.startsWith(this.pending.slice(this.pending.length - keep))) keep--;
				data(this.pending.slice(0, this.pending.length - keep));
				this.pending = this.pending.slice(this.pending.length - keep);
				return events;
			}
			data(this.pending.slice(0, at));
			const end = this.pending.indexOf(BEL, at + this.prefix.length);
			if (end < 0) {
				if (this.pending.length - at > MAX_MARKER) {
					// Not a marker after all: pass it on, and read on after its start.
					data(this.pending.slice(at, at + this.prefix.length));
					this.pending = this.pending.slice(at + this.prefix.length);
					continue;
				}
				this.pending = this.pending.slice(at);
				return events;
			}
			const event = this.parse(this.pending.slice(at + this.prefix.length, end));
			if (event) events.push(event);
			this.pending = this.pending.slice(end + 1);
		}
	}

	/** The stream ended: what was held back is data after all. */
	finish(): ShellEvent[] {
		const rest = this.pending;
		this.pending = "";
		return rest ? [{ type: "data", text: rest }] : [];
	}

	private parse(payload: string): ShellEvent | undefined {
		const parts = payload.split(";");
		if (parts[0] === "C" && parts.length === 2) return { type: "start", command: commandOfHistory(fromBase64(parts[1]!)) };
		if (parts[0] === "D" && parts.length === 3) {
			const code = Number(parts[1]);
			if (Number.isInteger(code) && code >= 0) return { type: "end", code, pwd: fromBase64(parts[2]!) };
		}
		return undefined;
	}
}

/** What the log says of a program that took over the screen (vi, less, top, kubectl edit): its output is cursor noise. */
export const FULLSCREEN_NOTE = "(interactive full-screen program: its screen output is not logged)";

/** The pty's output reduced to the text a terminal would leave behind: escape sequences gone, `\r\n` as `\n`, a
 *  carriage return overwriting its line (progress bars), a backspace erasing a character. */
export function plainText(raw: string): string {
	let text = raw
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "") // OSC (titles, hyperlinks, stray markers)
		.replace(/\x1b\[[0-9;:?<=>]*[ -/]*[@-~]/g, "") // CSI (colours, cursor, modes)
		.replace(/\x1b[()*+][0-9A-Za-z]/g, "") // charset selection
		.replace(/\x1b[@-Z\\-_=>]/g, ""); // the rest: two-character escapes
	text = text.replace(/\r+\n/g, "\n");
	while (/[^\n\x08]\x08/.test(text)) text = text.replace(/[^\n\x08]\x08/g, "");
	return text
		.split("\n")
		.map((line) => line.slice(line.lastIndexOf("\r") + 1))
		.join("\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Did the program take over the screen (alternate screen, or the cursor placed below the first line)? */
export const isFullScreen = (raw: string): boolean => /\x1b\[\?(?:1049|1047|47)h/.test(raw) || /\x1b\[(?:[2-9]|\d\d+);\d*[Hf]/.test(raw);

export type CommandResult = Omit<TerminalEntry, "seq" | "ranAt">;

/** Collects what each command printed between its start and end marks and turns it into the entry for the log. */
export class CommandRecorder {
	private running?: { command: string; started: number; raw: string; rawCut: boolean };
	private cwd = VM_HOME;

	constructor(
		private readonly maxOutput = MAX_TERMINAL_OUTPUT,
		private readonly now: () => number = () => performance.now(),
	) {}

	/** Feeds one event; returns the entry when it was a command's end. */
	feed(event: ShellEvent): CommandResult | undefined {
		if (event.type === "start") {
			this.running = { command: event.command, started: this.now(), raw: "", rawCut: false };
		} else if (event.type === "data") {
			const r = this.running;
			// Escapes make the raw text longer than what it leaves behind: allow for it before cutting.
			const room = this.maxOutput * 8 - (r?.raw.length ?? 0);
			if (r && room > 0) r.raw += event.text.slice(0, room);
			if (r && event.text.length > Math.max(room, 0)) r.rawCut = true;
		} else {
			this.cwd = event.pwd || this.cwd;
			return this.finish(event.code, false);
		}
		return undefined;
	}

	/** The shell ended (`exit`, a signal): a command still running gets an entry marked `shellExited`. */
	exit(code: number | null): CommandResult | undefined {
		return this.running ? this.finish(code, true) : undefined;
	}

	private finish(code: number | null, shellExited: boolean): CommandResult | undefined {
		const r = this.running;
		this.running = undefined;
		if (!r) return undefined; // the first prompt's end mark, or an empty line
		const plain = plainText(r.raw).replace(/\n+$/, "");
		const full = isFullScreen(r.raw);
		const text = full ? FULLSCREEN_NOTE : plain && `${plain}\n`;
		const truncated = !full && (r.rawCut || text.length > this.maxOutput);
		return {
			// The server wants a command of 1 to MAX_COMMAND_CHARS characters.
			command: r.command.slice(0, MAX_COMMAND_CHARS) || "(unknown command)",
			output: text.slice(0, this.maxOutput),
			exitCode: code,
			cwd: shownCwd(this.cwd),
			durationMs: Math.max(0, Math.round(this.now() - r.started)),
			...(shellExited ? { shellExited: true } : {}),
			...(truncated ? { truncated: true } : {}),
		};
	}
}
