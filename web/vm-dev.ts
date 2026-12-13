// A standalone page for trying the exercise VM (web/vm.ts) without the ouroboros server: boots it, runs a setup script,
// a terminal on the learner's shell and a verify script, and prints what the page would report. Dev only
// (`bun run vm:dev`); the production build doesn't include it.

import { VM_FEATURES, VM_SCRIPT_TIMEOUT_MS } from "../src/types.ts";
import type { Vm } from "./vm.ts";
import type { VmTerminal } from "./vm-term.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = $("status");
const out = $<HTMLPreElement>("out");
let vm: Vm | undefined;

const show = (value: unknown) => {
	out.textContent = JSON.stringify(value, null, 2);
};
const enable = (on: boolean) => {
	for (const id of ["run-setup", "run-verify", "open-term"]) $<HTMLButtonElement>(id).disabled = !on;
};

$("boot").addEventListener("click", async () => {
	$<HTMLButtonElement>("boot").disabled = true;
	status.textContent = "loading…";
	const t0 = performance.now();
	try {
		const { bootVm } = await import("./vm.ts");
		const features = VM_FEATURES.filter((f) => $<HTMLInputElement>(`f-${f}`).checked);
		vm = await bootVm({ features, onProgress: (text) => (status.textContent = text) });
		status.textContent = `ready (booted in ${Math.round(performance.now() - t0)} ms)`;
		enable(true);
		if (vm.provision) show(vm.provision);
		(window as unknown as { vm: Vm }).vm = vm;
	} catch (e) {
		status.textContent = `failed: ${e instanceof Error ? e.message : String(e)}`;
		$<HTMLButtonElement>("boot").disabled = false;
	}
});

const script = (button: string, area: string) =>
	$(button).addEventListener("click", async () => {
		if (!vm) return;
		status.textContent = "running…";
		show(await vm.runScript($<HTMLTextAreaElement>(area).value, VM_SCRIPT_TIMEOUT_MS));
		status.textContent = "ready";
	});
script("run-setup", "setup");
script("run-verify", "verify");

// The same terminal the page shows for an exercise (web/vm-term.ts); each finished command is listed below it.
const entries = $("entries");
let terminal: VmTerminal | undefined;
$("open-term").addEventListener("click", async () => {
	if (!vm || terminal) return;
	$<HTMLButtonElement>("open-term").disabled = true;
	const { openVmTerminal } = await import("./vm-term.ts");
	let seq = 0;
	terminal = await openVmTerminal(vm, {
		onEntry: (entry) => {
			entries.textContent += `${JSON.stringify({ seq: ++seq, ...entry }, null, 2)}\n`;
		},
		onExit: () => ($<HTMLButtonElement>("restart-term").disabled = false),
	});
	$("term").append(terminal.element);
	terminal.fit();
	terminal.focus();
});
$("restart-term").addEventListener("click", async () => {
	$<HTMLButtonElement>("restart-term").disabled = true;
	await terminal?.restart();
	terminal?.focus();
});
