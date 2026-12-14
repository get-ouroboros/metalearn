// A standalone page for trying the exercise VM (packages/vm/src/web/vm.ts) without the ouroboros server: boots it, runs a setup script,
// a terminal on the learner's shell and a verify script, and prints what the page would report. Dev only
// (`bun run vm:dev`); the production build doesn't include it.

import { VM_FEATURES, VM_MAX_NODES, VM_MIN_NODES, VM_NODE_NAME, VM_SCRIPT_TIMEOUT_MS } from "@get-ouroboros/metalearn-protocol";
import type { Vm } from "../src/web/vm.ts";
import type { VmTerminal } from "../src/web/term.ts";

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
		const { bootVm } = await import("../src/web/vm.ts");
		const features = VM_FEATURES.filter((f) => $<HTMLInputElement>(`f-${f}`).checked);
		const nodes = $<HTMLInputElement>("nodes").value.split(/[\s,]+/).filter(Boolean);
		if (nodes.length && (nodes.length < VM_MIN_NODES || nodes.length > VM_MAX_NODES || new Set(nodes).size !== nodes.length || !nodes.every((n) => VM_NODE_NAME.test(n)))) {
			throw new Error(`Nodes: ${VM_MIN_NODES} to ${VM_MAX_NODES} different names (lower case, like "control worker"), or none.`);
		}
		vm = await bootVm({ features, nodes, onProgress: (nodes) => (status.textContent = nodes.map((n) => `${n.name ? `${n.name}: ` : ""}${Math.round(n.fraction * 100)}% ${n.text}`).join(" | ")) });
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

// The same terminals the page shows for an exercise (packages/vm/src/web/term.ts), one per node, each under its node's name; each finished
// command is listed below them, with its node (what the tutor would get).
const entries = $("entries");
let terminals: VmTerminal[] | undefined;
$("open-term").addEventListener("click", async () => {
	if (!vm || terminals) return;
	$<HTMLButtonElement>("open-term").disabled = true;
	const { openVmTerminal } = await import("../src/web/term.ts");
	let seq = 0;
	const opened: VmTerminal[] = [];
	for (const node of vm.nodes) {
		const term = await openVmTerminal(node, {
			onEntry: (entry) => {
				entries.textContent += `${JSON.stringify({ seq: ++seq, ...(node.name ? { node: node.name } : {}), ...entry }, null, 2)}\n`;
			},
			onExit: () => ($<HTMLButtonElement>("restart-term").disabled = false),
		});
		const box = $("terms").appendChild(document.createElement("div"));
		if (node.name) box.append(Object.assign(document.createElement("strong"), { textContent: `${node.name} (${node.address})` }));
		const screen = box.appendChild(document.createElement("div"));
		screen.style.cssText = "height: 22rem; margin-top: .5rem; padding: 8px 10px; box-sizing: border-box; background: #14161a;";
		screen.append(term.element);
		term.fit();
		opened.push(term);
	}
	terminals = opened;
	opened[0]?.focus();
});
$("restart-term").addEventListener("click", async () => {
	$<HTMLButtonElement>("restart-term").disabled = true;
	for (const term of terminals ?? []) await term.restart();
	terminals?.[0]?.focus();
});
