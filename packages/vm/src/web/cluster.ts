// Pure helpers of multi-node exercises (ExercisePayload.vmNodes): what a script run on every node reports as one result, and
// the environment such a script gets. packages/vm/src/web/vm.ts runs them; packages/vm/test/cluster.test.ts tests them without a VM.

import { MAX_TERMINAL_OUTPUT, VM_PROVISION_TIMEOUT_MS, type VmFeature, type VmScriptResult } from "@get-ouroboros/metalearn-protocol";
import { GIT_PROVISION } from "./git.ts";
import { k3sAgentKubeconfig, k3sProvision, k3sWaitNodes, type K3sRole } from "./k3s.ts";
import { labGuestScript, type LabSwitch } from "./net.ts";
import { APK_MAIN_REPOSITORIES } from "./apk.ts";
import { installShell } from "./shell.ts";

/** What the preparation and provisioning of a VM need of one of its nodes (packages/vm/src/web/vm.ts's BrowserNode; the real-VM check's too). */
export interface ClusterNode {
	readonly name: string;
	/** Runs `script` as root. With `onStep`, the script's step markers (see steps.ts) are reported as they arrive and left out of the output;
	 *  `fraction` is how far the script is (0..1). */
	runScript(script: string, timeoutMs: number, onStep?: (text: string, fraction: number) => void): Promise<VmScriptResult>;
}

export interface NodeRun {
	/** The node's name. */
	name: string;
	result: VmScriptResult;
}

/** One result for a script that ran on every node: ok only when each node's was; `exitCode` is the first failing node's (0
 *  when none failed); the output has a header per node, `== node <name> (exit <code>) ==`, then that node's output, cut to
 *  MAX_TERMINAL_OUTPUT; `durationMs` is the longest run (the nodes run at the same time). */
export function combineNodeResults(runs: readonly NodeRun[]): VmScriptResult {
	const failed = runs.find((r) => !r.result.ok);
	const output = runs
		.map(({ name, result }) => `== node ${name} (exit ${result.exitCode ?? "none"}) ==\n${result.output}${result.output === "" || result.output.endsWith("\n") ? "" : "\n"}`)
		.join("")
		.slice(0, MAX_TERMINAL_OUTPUT);
	return { ok: !failed, output, exitCode: failed ? failed.result.exitCode : 0, durationMs: Math.max(0, ...runs.map((r) => r.result.durationMs)) };
}

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** The lines that put ML_NODE (the node's name) and ML_NODES (all names, separated by spaces) into a script's environment.
 *  Names match VM_NODE_NAME, so they need no quoting; they are quoted anyway. */
export function nodeEnvScript(node: string, nodes: readonly string[]): string {
	return `export ML_NODE=${quote(node)} ML_NODES=${quote(nodes.join(" "))}\n`;
}

/** A random cluster secret (k3s's `--token`): 32 hex digits from the browser's (or Bun's) crypto. */
export function randomToken(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** Plain HTTP for fetchRoutes: https:// repositories become http://, and the community repository joins main. It also writes
 *  the main-only list (APK_MAIN_REPOSITORIES) the boot's installs use, because every `apk` call reads all the indexes and the
 *  community one makes each call ~1.5 s slower. */
export const PREPARE_MIRROR = `set -e
f=/etc/apk/repositories
sed -i 's|^https://|http://|' "$f"
if ! grep -q '/community$' "$f"; then
  main=$(grep '/main$' "$f" | head -n 1 || true)
  if [ -n "$main" ]; then echo "\${main%/main}/community" >> "$f"; fi
fi
grep '/main$' "$f" > ${APK_MAIN_REPOSITORIES} || true
`;

/** The learner's shell (installShell), once the repositories are usable, and the host name its prompt shows: "alpine",
 *  which a multi-node exercise's lab script (labGuestScript) then replaces with the node's name. `packages` are installed
 *  in the same `apk` call as bash and procps-ng (prepareVm passes what the boot needs: git, python3). */
export function prepareShell(packages: readonly string[] = []): string {
	return `set -e
hostname alpine
echo alpine > /etc/hostname
${installShell(packages)}`;
}

/** prepareShell() without extra packages. */
export const PREPARE_SHELL = prepareShell();

/** Runs `script` as root on every node at the same time, with ML_NODE and ML_NODES set, and reports one result. A single VM
 *  runs it as it is. */
export async function runOnNodes(nodes: readonly ClusterNode[], names: readonly string[], script: string, timeoutMs: number): Promise<VmScriptResult> {
	if (nodes.length === 1) return nodes[0]!.runScript(script, timeoutMs);
	return combineNodeResults(await Promise.all(nodes.map(async (node) => ({ name: node.name, result: await node.runScript(nodeEnvScript(node.name, names) + script, timeoutMs) }))));
}

/** Where in the preparation (0..1) its steps are. The features share the range from `FEATURES_FROM` to 1 (to `NODES_READY_AT`
 *  on a cluster); k3s waiting for every node fills the rest. */
const PREPARE_AT = 0;
const SHELL_AT = 0.05;
const JOIN_AT = 0.15;
const FEATURES_FROM = 0.2;
const NODES_READY_AT = 0.95;

/** Installs the exercise's features as root, in order, stopping at the first failure. The output goes to the tutor with
 *  the setup result; a failure names the feature at the start of the output. `k3sScript` is what the "k3s" feature runs on
 *  this node; `noK3s` says why this VM can't run it (checked before any download). Each feature has its share of the range
 *  from `FEATURES_FROM` to `to`; the steps its script reports move the bar inside that share. */
async function provisionFeatures(node: ClusterNode, features: readonly VmFeature[], k3sScript: string, onProgress?: (text: string, fraction: number) => void, noK3s?: string, to = 1): Promise<VmScriptResult> {
	const started = performance.now();
	const deadline = started + VM_PROVISION_TIMEOUT_MS;
	let output = "";
	const finish = (ok: boolean, exitCode: number | null): VmScriptResult => ({ ok, output: output.slice(0, MAX_TERMINAL_OUTPUT), exitCode, durationMs: Math.round(performance.now() - started) });
	for (const [k, feature] of features.entries()) {
		if (feature === "k3s" && noK3s) {
			// Before any download: the VM can't run it.
			output = `k3s failed: ${noK3s}\n${output}`;
			return finish(false, null);
		}
		const share = (to - FEATURES_FROM) / features.length;
		const from = FEATURES_FROM + share * k;
		onProgress?.(feature === "k3s" ? "Installing Kubernetes (k3s)… this takes a few minutes" : "Installing git…", from);
		const r = await node.runScript(feature === "k3s" ? k3sScript : GIT_PROVISION, Math.max(1000, deadline - performance.now()), (text, f) => onProgress?.(text, from + share * f));
		output += `[${feature}] ${r.output}${r.output.endsWith("\n") || !r.output ? "" : "\n"}`;
		if (!r.ok) {
			output = `${feature} failed: provisioning did not succeed (exit ${r.exitCode ?? "none"}).\n${output}`;
			return finish(false, r.exitCode);
		}
	}
	return finish(true, 0);
}

/** A node, and why it can't run k3s (cpuShortfall), if it can't. */
export interface PreparedNode {
	node: ClusterNode;
	noK3s?: string;
}

/** Prepares every VM (package repositories, the learner's shell, with `lab` the lab network) and provisions the features on
 *  all of them: one result for the tutor (undefined when there are no features). `onProgress` gets the node's index, the text and how far that node is in the preparation (0..1). With
 *  k3s on several nodes, the first is the server and the others agents that join it once it is Ready; the cluster is done
 *  when `kubectl get nodes` shows every node Ready. */
export async function prepareVm(nodes: readonly PreparedNode[], lab: LabSwitch | undefined, features: readonly VmFeature[], onProgress: (node: number, text: string, fraction: number) => void): Promise<VmScriptResult | undefined> {
	const multi = nodes.length > 1;
	await Promise.all(
		nodes.map(async ({ node }, i) => {
			const unprepared = (r: VmScriptResult) => new Error(`The Linux VM${multi ? ` ${node.name}` : ""} started but could not be prepared: ${r.output.trim() || "exit " + r.exitCode}`);
			onProgress(i, "Setting up the package mirror…", PREPARE_AT);
			const mirror = await node.runScript(PREPARE_MIRROR, 120_000);
			if (!mirror.ok) throw unprepared(mirror);
			onProgress(i, "Installing bash for the terminal…", SHELL_AT);
			// One apk call for everything the boot needs: each call reads the package indexes, which is slow.
			const shell = await node.runScript(prepareShell([...(features.includes("git") ? ["git"] : []), ...(lab ? ["python3"] : [])]), 120_000);
			if (!shell.ok) throw unprepared(shell);
			if (lab) {
				onProgress(i, "Joining the lab network…", JOIN_AT);
				const joined = await node.runScript(labGuestScript(lab.port(node.name).node, lab.nodes), 180_000);
				if (!joined.ok) throw new Error(`The lab network could not be set up on ${node.name}: ${joined.output.trim() || "exit " + joined.exitCode}`);
			}
		}),
	);
	if (!features.length) return undefined;
	if (!lab) return provisionFeatures(nodes[0]!.node, features, k3sProvision(), (text, f) => onProgress(0, text, f), nodes[0]!.noK3s);

	const k3s = features.includes("k3s");
	const address = (i: number) => lab.nodes[i]!.address;
	const token = randomToken();
	const roleOf = (i: number): K3sRole => (i === 0 ? { role: "server", address: address(0), token } : { role: "agent", address: address(i), serverAddress: address(0), token });
	const provisionNode = (i: number) => provisionFeatures(nodes[i]!.node, features, k3sProvision(roleOf(i)), (text, f) => onProgress(i, text, f), nodes[i]!.noK3s, k3s ? NODES_READY_AT : 1);
	const results: VmScriptResult[] = [];
	if (!k3s) {
		results.push(...(await Promise.all(nodes.map((_, i) => provisionNode(i)))));
	} else {
		// k3s agents give up early on a server that isn't there yet, so they start once it is Ready.
		results[0] = await provisionNode(0);
		if (results[0].ok) {
			const agents = await Promise.all(nodes.slice(1).map((_, i) => provisionNode(i + 1)));
			agents.forEach((r, i) => (results[i + 1] = r));
		}
		if (results.length === nodes.length && results.every((r) => r.ok)) results[0] = await finishCluster(nodes.map((n) => n.node), address(0), results[0], (text, f) => onProgress(0, text, NODES_READY_AT + (1 - NODES_READY_AT) * f));
	}
	return combineNodeResults(nodes.map(({ node }, i) => ({ name: node.name, result: results[i] ?? { ok: false, output: `Not started: ${nodes[0]!.node.name} failed.\n`, exitCode: null, durationMs: 0 } })));
}

/** kubectl on the agents (the server's kubeconfig, pointed at the server's lab address), then wait for all nodes Ready. */
async function finishCluster(nodes: readonly ClusterNode[], serverAddress: string, server: VmScriptResult, onProgress: (text: string, fraction: number) => void): Promise<VmScriptResult> {
	const started = performance.now();
	const [first, ...agents] = nodes;
	const config = await first!.runScript("cat /etc/rancher/k3s/k3s.yaml", 30_000);
	let output = server.output;
	let ok = config.ok;
	if (config.ok) {
		const installs = await Promise.all(agents.map((agent) => agent.runScript(k3sAgentKubeconfig(config.output, serverAddress), 30_000)));
		for (const [i, r] of installs.entries()) {
			if (r.ok) continue;
			ok = false;
			output += `[k3s] kubectl could not be set up on ${agents[i]!.name}: ${r.output}`;
		}
	} else output += `[k3s] could not read the server's kubeconfig: ${config.output}\n`;
	if (ok) {
		onProgress("Waiting for every node to be Ready…", 0);
		const waited = await first!.runScript(k3sWaitNodes(nodes.length), 360_000, onProgress);
		output += `[k3s] ${waited.output}`;
		ok = waited.ok;
	}
	return { ok, output: output.slice(0, MAX_TERMINAL_OUTPUT), exitCode: ok ? 0 : 1, durationMs: server.durationMs + Math.round(performance.now() - started) };
}
