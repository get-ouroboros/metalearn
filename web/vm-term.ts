// The learner's terminal for "vm" exercises: an xterm.js terminal attached to a bash on a pty in the VM (web/vm.ts
// openShell). Load this module only through a dynamic `import()`, like web/vm.ts: xterm then ships in the VM chunk and
// not in the page's main bundle. xterm draws with the DOM renderer here (no canvas or WebGL, no eval); its stylesheet and
// the few inline styles it sets are within the page's CSP (style-src allows 'unsafe-inline').
//
// A VmTerminal outlives the card that shows it (the page re-renders cards): `element` is moved into whichever card
// is current, and the shell and the scrollback stay.

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { Vm, VmCommandResult, VmShell } from "./vm.ts";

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

const THEME = {
	background: "#14161a",
	foreground: "#e6e6e1",
	cursor: "#8fc7a3",
	cursorAccent: "#14161a",
	selectionBackground: "#3d4552",
	black: "#14161a",
	red: "#f08b7e",
	green: "#8fc7a3",
	yellow: "#e0c27a",
	blue: "#7fb0e6",
	magenta: "#c8a2e0",
	cyan: "#7fcfd0",
	white: "#e6e6e1",
	brightBlack: "#6b707a",
	brightRed: "#f5a79d",
	brightGreen: "#a9dcbb",
	brightYellow: "#ecd596",
	brightBlue: "#9cc4ef",
	brightMagenta: "#d8bbec",
	brightCyan: "#9bdcdd",
	brightWhite: "#ffffff",
};

/** The page's monospace font stack (brand tokens), for xterm, which needs it as a concrete string. */
function monoFont(): string {
	const mono = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim();
	return mono || 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';
}

const dim = (text: string) => `\r\n\x1b[2m${text}\x1b[0m\r\n`;

export async function openVmTerminal(vm: Vm, hooks: VmTerminalHooks): Promise<VmTerminal> {
	const term = new Terminal({
		fontFamily: monoFont(),
		fontSize: 13,
		lineHeight: 1.25,
		cursorBlink: !matchMedia("(prefers-reduced-motion: reduce)").matches,
		scrollback: 5000,
		theme: THEME,
		allowProposedApi: false,
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	const element = document.createElement("div");
	element.setAttribute("data-ml-vm-term", "");
	term.open(element);
	term.textarea?.setAttribute("aria-label", "Terminal (Shift+Tab leaves it)");

	let shell: VmShell | undefined;
	let exited = true;
	let disposed = false;
	let opening = false;
	const open = async () => {
		const next = await vm.openShell(
			{ cols: term.cols, rows: term.rows },
			{
				onOutput: (text) => term.write(text),
				onEntry: hooks.onEntry,
				onExit: (code) => {
					if (shell !== next) return;
					exited = true;
					term.write(dim(code ? `[the shell exited with code ${code}]` : "[the shell exited]"));
					hooks.onExit(code);
				},
			},
		);
		shell = next;
		exited = false;
		if (disposed) next.close();
	};
	await open();

	term.onData((data) => {
		if (!exited) shell?.write(data);
	});
	term.onResize(({ cols, rows }) => shell?.resize(cols, rows));
	term.attachCustomKeyEventHandler((e) => {
		if (e.type !== "keydown") return true;
		// Shift+Tab moves the focus on: a terminal that swallows Tab would trap keyboard users.
		if (e.key === "Tab" && e.shiftKey) return false;
		// Ctrl+C copies a selection (and is the interrupt otherwise); Cmd+C is the browser's.
		if (e.key.toLowerCase() === "c" && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && term.hasSelection()) {
			void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
			term.clearSelection();
			return false;
		}
		return true;
	});

	let frame = 0;
	const refit = () => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(() => {
			// Not laid out (detached or hidden): there is nothing to measure.
			if (element.isConnected && element.clientWidth > 0 && element.clientHeight > 0) fit.fit();
		});
	};
	const observer = new ResizeObserver(refit);
	observer.observe(element);

	return {
		element,
		get exited() {
			return exited;
		},
		fit: refit,
		focus: () => term.focus(),
		async restart() {
			if (!exited || disposed || opening) return;
			opening = true;
			try {
				term.write(dim("[starting a new shell in the home folder]"));
				await open();
			} finally {
				opening = false;
			}
		},
		dispose() {
			disposed = true;
			cancelAnimationFrame(frame);
			observer.disconnect();
			shell?.close();
			term.dispose();
		},
	};
}
