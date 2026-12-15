// The learner's terminal for "vm" exercises: ouroboros's reusable xterm view (`@get-ouroboros/ouroboros-terminal/web/view`:
// the page's terminal theme in light and dark, its font, fitting and keys) attached to a bash on a pty in the VM (packages/vm/src/web/vm.ts
// openShell). Load this module only through a dynamic `import()`, like packages/vm/src/web/vm.ts: xterm then ships in the VM chunk and not
// in the page's main bundle. It needs no eval; xterm's inline styles are within the page's CSP (style-src allows
// 'unsafe-inline'), and it works under the cross-origin isolation the VM needs.
//
// A VmTerminal outlives the card that shows it (the page re-renders cards): `element` is moved into whichever card
// is current, and the shell and the scrollback stay. A multi-node exercise has one VmTerminal per node, all alive at once: a
// terminal that is not on screen keeps its shell running (its element is only detached).

import { createTerminalView } from "@get-ouroboros/ouroboros-terminal/web/view";
import type { VmCommandResult, VmNode, VmShell } from "./vm.ts";

export interface VmTerminalHooks {
	/** A command finished: log it for the tutor. */
	onEntry(entry: VmCommandResult): void;
	/** The shell ended; `restart()` opens a new one. */
	onExit(code: number | null): void;
}

export interface VmTerminal {
	/** The terminal's DOM: append it where it should show (again after a re-render), then `fit()`. */
	readonly element: HTMLElement;
	/** True while no shell runs (it exited, or a restart is under way). */
	readonly exited: boolean;
	/** Sizes the terminal to its container (also done on its own when the container changes). */
	fit(): void;
	focus(): void;
	/** Opens a new shell after the old one exited. */
	restart(): Promise<void>;
	dispose(): void;
}

const dim = (text: string) => `\r\n\x1b[2m${text}\x1b[0m\r\n`;

/** A terminal on a VM, or on one node of a cluster (`vm.nodes[i]`). */
export async function openVmTerminal(vm: Pick<VmNode, "openShell">, hooks: VmTerminalHooks): Promise<VmTerminal> {
	let shell: VmShell | undefined;
	let exited = true;
	let disposed = false;
	let opening = false;
	const element = document.createElement("div");
	element.setAttribute("data-ml-vm-term", "");
	const view = createTerminalView(element, {
		onData: (data) => {
			if (!exited) shell?.write(data);
		},
		onResize: ({ cols, rows }) => shell?.resize(cols, rows),
		cursorBlink: !matchMedia("(prefers-reduced-motion: reduce)").matches,
		// Keys left to the page instead of the program.
		passKey: (e) => {
			// Shift+Tab moves the focus on: a terminal that swallows Tab would trap keyboard users.
			if (e.key === "Tab" && e.shiftKey) return true;
			// Ctrl+C copies a selection (and is the interrupt otherwise); Cmd+C is the browser's.
			if (e.key.toLowerCase() === "c" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && view.terminal.hasSelection()) {
				if (e.type === "keydown") {
					void navigator.clipboard?.writeText(view.terminal.getSelection()).catch(() => {});
					view.terminal.clearSelection();
				}
				return true;
			}
			return false;
		},
	});
	view.terminal.textarea?.setAttribute("aria-label", "Terminal (Shift+Tab leaves it)");
	// A wheel over the terminal is the terminal's: xterm consumes it only while its scrollback moves, so at the top or bottom of
	// the scrollback (or with none yet) it would bubble and scroll the chat along. Ctrl+wheel (pinch-zoom) and sideways scrolls pass.
	element.addEventListener(
		"wheel",
		(e) => {
			if (!e.ctrlKey && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) e.preventDefault();
		},
		{ passive: false },
	);

	const open = async () => {
		const next = await vm.openShell(
			{ cols: view.cols, rows: view.rows },
			{
				onOutput: (text) => view.write(text),
				onEntry: hooks.onEntry,
				onExit: (code) => {
					if (shell !== next) return;
					exited = true;
					view.write(dim(code ? `[the shell exited with code ${code}]` : "[the shell exited]"));
					hooks.onExit(code);
				},
			},
		);
		shell = next;
		exited = false;
		if (disposed) next.close();
	};
	await open();

	return {
		element,
		get exited() {
			return exited;
		},
		fit: () => view.resize(),
		focus: () => view.focus(),
		async restart() {
			if (!exited || disposed || opening) return;
			opening = true;
			try {
				view.write(dim("[starting a new shell in the home folder]"));
				await open();
			} finally {
				opening = false;
			}
		},
		dispose() {
			disposed = true;
			shell?.close();
			view.dispose();
		},
	};
}
