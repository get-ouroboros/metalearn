// The VM behind "vm" terminal exercises: an Alpine Linux VM in the learner's browser, run by unkernel (Linux compiled to
// WebAssembly). Load this module only through a dynamic `import()`: unkernel and its 13 MB kernel then form their own
// chunk and never weigh on the page's main bundle.
//
// Networking: the kernel runs in a Web Worker (`worker: true`), and a worker takes the network as a spec, not as a
// backend object. The spec is a Wisp backend (unkernel's own way to reach TCP from a page) with `routes`: the worker
// wraps it in `fetchRoutes`, which answers the guest's plain-HTTP requests to dl-cdn.alpinelinux.org with the page's
// `fetch()` to our same-origin package proxy (VM_APK_PATH, see apkRouteBase). With the "k3s" feature, plain HTTP to
// registry-1.docker.io is routed the same way to the registry proxy (VM_REGISTRY_PATH, see registryRouteBase): containerd
// pulls images from the server's allowlist there. Nothing else is routed, and the Wisp server named below does not exist,
// so every other connection of the guest fails: `apk` works, the rest of the internet does not. The guest can't speak TLS
// to the mirror through fetchRoutes, so /etc/apk/repositories is rewritten to http:// at boot. fetchRoutes forwards only
// Range and If-* headers of a request, so the server's proxy must supply the manifest `Accept` itself.
//
// A multi-node exercise (BootOptions.nodes) boots one such VM per node and joins them to the lab network (packages/vm/src/web/net.ts): a
// layer-3 switch in the page, reached by each guest over its vsock device (a kernel worker can't take a NetTunnel), on which
// node i has vmNodeAddress(i) and every node answers to its name. The nodes' mirror and registry routes work as in a single VM.
//
// The "k3s" feature boots unkernel's SMP kernel (`cpus`), which a browser runs only on a cross-origin isolated page; if the
// page isn't, the VM boots with one CPU and provisioning k3s fails at once, saying so.

import { autoMemoryMiB, checkSupport, createKernel, type WorkerKernel } from "unkernel/web";
import { MAX_TERMINAL_OUTPUT, VM_MEMORY_MIB, type VmFeature, type VmScriptResult } from "@get-ouroboros/metalearn-protocol";
import { prepareVm, runOnNodes } from "./cluster.ts";
import { cpuShortfall, K3S_AGENT_KERNEL_OPTIONS, K3S_KERNEL_OPTIONS, REGISTRY_HOST } from "./k3s.ts";
import { attachLabNode, labNodes, LabSwitch } from "./net.ts";
import { createBootProgress, type NodeBootProgress } from "./progress.ts";
import { apkRouteBase, distroUrl, registryRouteBase } from "../urls.ts";
import { type CommandResult, VM_HOME } from "./protocol.ts";
import { runSteppedScript } from "./steps.ts";
import { spawnShell, type VmShell, type VmShellHooks } from "./shell.ts";

export type VmCommandResult = CommandResult;
export type { NodeBootProgress, VmShell, VmShellHooks };

/** One VM of an exercise: a single-VM exercise has one, named "" (it has no use for a name); a multi-node exercise has one per name. */
export interface VmNode {
	readonly name: string;
	/** Its address on the lab network ("" for a single VM). */
	readonly address: string;
	/** Runs `script` as root with `sh -c` on this node, stdout and stderr interleaved; stopped (exitCode null) after `timeoutMs`.
	 *  With `onStep`, the step markers the script prints (steps.ts) are reported as they arrive and left out of the output. */
	runScript(script: string, timeoutMs: number, onStep?: (text: string, fraction: number) => void): Promise<VmScriptResult>;
	/** Opens the learner's terminal on this node: bash on a pty as `user`, in /home/user, with no time limit. Every command it
	 *  runs is reported to `hooks.onEntry` as it finishes. Several shells may be open (a restart opens a new one). */
	openShell(size: { cols: number; rows: number }, hooks: VmShellHooks): Promise<VmShell>;
}

export interface Vm {
	/** What provisioning the exercise's `vmFeatures` did (undefined: none asked), for all nodes in one result. Its output is for the tutor, not the learner. */
	readonly provision?: VmScriptResult;
	/** The VMs, in the order of the exercise's `vmNodes` (one for a single VM). */
	readonly nodes: readonly VmNode[];
	/** On a single VM: as VmNode.runScript. On a cluster: runs the script on every node at the same time, as root, with ML_NODE
	 *  (the node's name) and ML_NODES (all names) set, and reports one result (see combineNodeResults). */
	runScript(script: string, timeoutMs: number): Promise<VmScriptResult>;
	close(): void;
}

export interface BootOptions {
	/** Software to install before the tutor's setup runs (ExercisePayload.vmFeatures). */
	features?: readonly VmFeature[];
	/** Node names of a multi-node exercise (ExercisePayload.vmNodes, 2 to 3): one VM each on the lab network. Absent or one: a single VM. */
	nodes?: readonly string[];
	/** Every node's progress, at each change: its plain-language text ("Downloading the Linux kernel…") and how far it is (0..1,
	 *  never going back), in the order of `nodes` (one entry, named "", for a single VM). The last part is left for what the caller
	 *  does after the boot. */
	onProgress?: (nodes: readonly NodeBootProgress[]) => void;
}

/** Where the guest's apk mirror requests go, and the name it asks for. */
const APK_HOST = "dl-cdn.alpinelinux.org";
/** The spec needs a Wisp server, and there is none: connections the routes don't answer fail at once. */
const NO_WISP_SERVER = "wss://no-network.invalid/";

/** Boots the VM, or the cluster of VMs of a multi-node exercise; rejects with a plain-language Error when the browser can't run it. */
export async function bootVm(options: BootOptions = {}): Promise<Vm> {
	const support = await checkSupport();
	if (!support.ok) {
		throw new Error(`This browser can't run the Linux VM (${support.problems.join("; ") || "WebAssembly features are missing"}). Try a current Chrome or Edge.`);
	}
	const features = options.features ?? [];
	const names = options.nodes && options.nodes.length > 1 ? [...options.nodes] : [""];
	const multi = names.length > 1;
	const k3s = features.includes("k3s");
	// The same access token the page connects with (none under `authenticate`, or in the dev page): /ext/ routes need it.
	const pageToken = new URLSearchParams(location.search).get("token");
	const progress = createBootProgress(names, options.onProgress);
	const lab = multi ? new LabSwitch(labNodes(names)) : undefined;

	const started = await Promise.allSettled(
		names.map(async (name, i) => {
			const kernel = await createKernel({
				worker: true,
				distro: distroUrl(location.origin, pageToken),
				...(k3s ? (i === 0 ? K3S_KERNEL_OPTIONS : K3S_AGENT_KERNEL_OPTIONS) : { memoryMiB: Math.min(VM_MEMORY_MIB, autoMemoryMiB().mib) }),
				net: {
					kind: "net",
					backend: {
						kind: "wisp",
						servers: [NO_WISP_SERVER],
						routes: { [APK_HOST]: apkRouteBase(location.origin, pageToken), ...(k3s ? { [REGISTRY_HOST]: registryRouteBase(location.origin, pageToken) } : {}) },
					},
				},
				onProgress: (p) => progress.onKernel(i, p),
			});
			if (lab && !kernel.vsock) {
				kernel.stop();
				throw new Error("this Linux VM has no vsock device, which the lab network needs");
			}
			const detach = lab && kernel.vsock ? attachLabNode(kernel.vsock, lab.port(name), (m) => console.warn(m)) : undefined;
			return new BrowserNode(kernel, name, lab ? lab.port(name).node.address : "", detach);
		}),
	);
	const nodes = started.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
	const failure = started.find((r): r is PromiseRejectedResult => r.status === "rejected");
	if (failure) {
		for (const node of nodes) node.close();
		const e = failure.reason;
		throw new Error(`The Linux VM did not start: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
	}
	const vm = new BrowserVm(nodes, names);
	try {
		// stats() is filled in before createKernel resolves (the worker's "started" message carries it).
		const clusterNodes = nodes.map((node) => ({ node, noK3s: k3s ? cpuShortfall(node.stats().cpus, node.stats().cpuLimit) : undefined }));
		vm.provision = await prepareVm(clusterNodes, lab, features, progress.onPrepare);
	} catch (e) {
		vm.close();
		throw e;
	}
	return vm;
}

/** One VM: a kernel in a worker, and the shells opened on it. */
class BrowserNode implements VmNode {
	private readonly shells = new Set<VmShell>();
	private closed = false;

	constructor(
		private readonly kernel: WorkerKernel,
		readonly name: string,
		readonly address: string,
		private readonly detachLab?: () => void,
	) {}

	/** The kernel's own report: how many CPUs it got. */
	stats() {
		return this.kernel.stats();
	}

	async runScript(script: string, timeoutMs: number, onStep?: (text: string, fraction: number) => void): Promise<VmScriptResult> {
		const started = performance.now();
		const result = (ok: boolean, output: string, exitCode: number | null): VmScriptResult => ({
			ok,
			output: output.slice(0, MAX_TERMINAL_OUTPUT),
			exitCode,
			durationMs: Math.round(performance.now() - started),
		});
		if (onStep) return runSteppedScript(this.kernel, script, timeoutMs, onStep);
		const timeout = AbortSignal.timeout(timeoutMs);
		const timeoutText = `The script did not finish within ${Math.round(timeoutMs / 1000)} s.`;
		try {
			const r = await this.kernel.exec("sh", ["-c", `exec 2>&1\n${script}`], { user: "root", cwd: VM_HOME, signal: timeout, maxBuffer: 4 * 1024 * 1024 });
			return result(r.exitCode === 0, r.stdout, r.exitCode);
		} catch (e) {
			const timedOut = e instanceof Error && (e.name === "TimeoutError" || (e as { code?: string }).code === "ABORTED");
			return result(false, timedOut ? timeoutText : e instanceof Error ? e.message : String(e), null);
		}
	}

	async openShell(size: { cols: number; rows: number }, hooks: VmShellHooks): Promise<VmShell> {
		if (this.closed) throw new Error("The Linux VM is closed.");
		const shell = await spawnShell(this.kernel, size, hooks);
		this.shells.add(shell);
		return { ...shell, close: () => (this.shells.delete(shell), shell.close()) };
	}

	close() {
		this.closed = true;
		for (const shell of this.shells) shell.close();
		this.shells.clear();
		this.detachLab?.();
		try {
			this.kernel.stop();
		} catch {
			// already stopped
		}
	}
}

class BrowserVm implements Vm {
	provision?: VmScriptResult;

	constructor(
		readonly nodes: readonly BrowserNode[],
		private readonly names: readonly string[],
	) {}

	async runScript(script: string, timeoutMs: number): Promise<VmScriptResult> {
		return runOnNodes(this.nodes, this.names, script, timeoutMs);
	}

	close() {
		for (const node of this.nodes) node.close();
	}
}
