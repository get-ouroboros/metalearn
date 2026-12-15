// The learner's shell on a pty in the VM: what to install, and how to start it and read what it prints. It needs only
// `kernel.spawn`, so scripts/vm-shell-check.ts runs the very same code on a Node/Bun kernel (packages/vm/src/web/vm.ts runs it on the
// browser's worker kernel). The pure parts are in vm-protocol.ts.

import type { Pty, PtyOptions } from "unkernel/web";
import { APK_MAIN_SH } from "./apk.ts";
import { CommandRecorder, newNonce, SHELL_ARGS, SHELL_RC, SHELL_RC_PATH, shellEnv, ShellStream, VM_HOME, type CommandResult, type ShellEvent } from "./protocol.ts";

/** What a terminal on the VM reports. */
export interface VmShellHooks {
	/** What the terminal shows: the shell's output, without the page's own markers. */
	onOutput(text: string): void;
	/** A command finished (or the shell exited while it ran): what to log for the tutor. */
	onEntry(entry: CommandResult): void;
	/** The shell ended (`exit`, Ctrl-D, killed); a new one needs `spawnShell` again. Not called after `close()`. */
	onExit(code: number | null): void;
}

/** A shell on a pty in the VM. */
export interface VmShell {
	/** Keystrokes, paste and terminal replies from the page. */
	write(data: string): void;
	resize(cols: number, rows: number): void;
	/** Hangs up the shell (its programs get SIGHUP); `onExit` is not called for it. */
	close(): void;
}

/** The part of a kernel the shell needs. */
export interface PtyKernel {
	spawn(file?: string, args?: readonly string[], opts?: PtyOptions): Promise<Pty>;
}

/** Run as root once per boot, after the package repositories are usable: bash (plus `extra`, other packages the boot needs,
 *  so that one `apk` call, with its slow read of the package indexes, installs them all) and its rc file. Alpine's base has
 *  only busybox ash, which can't tell the page which command was typed (no history, no PS0); less, top and vi are busybox's.
 *  Installs from main only (see apk.ts). */
export function installShell(extra: readonly string[] = []): string {
	return `${APK_MAIN_SH}apk_main bash${extra.map((p) => ` ${p}`).join("")}
cat > ${SHELL_RC_PATH} <<'__ML_RC__'
${SHELL_RC}__ML_RC__
chmod 644 ${SHELL_RC_PATH}
`;
}

/** installShell() with bash alone. */
export const INSTALL_SHELL = installShell();

/** Starts the learner's bash (as `user`, in their home, no time limit) and reports its output and each finished command. */
export async function spawnShell(kernel: PtyKernel, size: { cols: number; rows: number }, hooks: VmShellHooks): Promise<VmShell> {
	const nonce = newNonce();
	const pty = await kernel.spawn("bash", [...SHELL_ARGS], { user: "user", cwd: VM_HOME, env: shellEnv(nonce), cols: size.cols, rows: size.rows });
	const stream = new ShellStream(nonce);
	const recorder = new CommandRecorder();
	let hungUp = false;
	const handle = (events: ShellEvent[]) => {
		for (const event of events) {
			if (event.type === "data") hooks.onOutput(event.text);
			const entry = recorder.feed(event);
			if (entry) hooks.onEntry(entry);
		}
	};
	void (async () => {
		let exitCode: number | null = null;
		try {
			const decoder = new TextDecoder();
			const reader = pty.output.getReader();
			for (;;) {
				const r = await reader.read();
				if (r.done) break;
				handle(stream.push(decoder.decode(r.value, { stream: true })));
			}
			handle(stream.finish());
			const end = await pty.ended;
			exitCode = end.type === "exit" ? end.code : null;
		} catch {
			// the session failed: it ended without a status
		}
		if (hungUp) return;
		const entry = recorder.exit(exitCode);
		if (entry) hooks.onEntry(entry);
		hooks.onExit(exitCode);
	})();
	return {
		write: (data) => void pty.write(data).catch(() => {}),
		resize: (cols, rows) => pty.resize(cols, rows),
		close: () => {
			hungUp = true;
			void pty.close().catch(() => {});
		},
	};
}
