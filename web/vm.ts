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
// The "k3s" feature boots unkernel's SMP kernel (`cpus`), which a browser runs only on a cross-origin isolated page; if the
// page isn't, the VM boots with one CPU and provisioning k3s fails at once, saying so.

import { autoMemoryMiB, checkSupport, createKernel, type BootProgress, type Subprocess, type WorkerKernel } from "unkernel/web";
import { MAX_TERMINAL_OUTPUT, type TerminalEntry, TERMINAL_TIMEOUT_MS, VM_MEMORY_MIB, VM_PROVISION_TIMEOUT_MS, type VmFeature, type VmScriptResult } from "../src/types.ts";
import { GIT_PROVISION } from "./vm-git.ts";
import { cpuShortfall, K3S_KERNEL_OPTIONS, K3S_PROVISION, REGISTRY_HOST } from "./vm-k3s.ts";
import { apkRouteBase, distroUrl, registryRouteBase } from "../src/vm-urls.ts";
import { newNonce, SentinelParser, shownCwd, VM_HOME, wrapCommand } from "./vm-protocol.ts";

export type VmCommandResult = Omit<TerminalEntry, "seq" | "ranAt">;

export interface Vm {
	/** What provisioning the exercise's `vmFeatures` did (undefined: none asked). Its output is for the tutor, not the learner. */
	readonly provision?: VmScriptResult;
	/** Runs `script` as root with `sh -c`, stdout and stderr interleaved; stopped (exitCode null) after `timeoutMs`. */
	runScript(script: string, timeoutMs: number): Promise<VmScriptResult>;
	/** Runs one command in the learner's persistent shell (as `user`, in /home/user at first). */
	run(command: string): Promise<VmCommandResult>;
	close(): void;
}

export interface BootOptions {
	/** Software to install before the tutor's setup runs (ExercisePayload.vmFeatures). */
	features?: readonly VmFeature[];
	/** Plain-language progress ("Downloading the Linux kernel…"). */
	onProgress?: (text: string) => void;
}

/** Where the guest's apk mirror requests go, and the name it asks for. */
const APK_HOST = "dl-cdn.alpinelinux.org";
/** The spec needs a Wisp server, and there is none: connections the routes don't answer fail at once. */
const NO_WISP_SERVER = "wss://no-network.invalid/";

function describeProgress(p: BootProgress): string | undefined {
	switch (p.stage) {
		case "download":
			return p.total > 0 && !p.done ? `Downloading the Linux ${p.what === "kernel" ? "kernel" : "image"} (${Math.round((p.loaded / p.total) * 100)}%)…` : undefined;
		case "compile":
			return "Preparing the Linux kernel…";
		case "start":
			return "Starting Linux…";
		default:
			return undefined;
	}
}

/** Boots the VM; rejects with a plain-language Error when the browser can't run it. */
export async function bootVm(options: BootOptions = {}): Promise<Vm> {
	const support = await checkSupport();
	if (!support.ok) {
		throw new Error(`This browser can't run the Linux VM (${support.problems.join("; ") || "WebAssembly features are missing"}). Try a current Chrome or Edge.`);
	}
	const features = options.features ?? [];
	// The same access token the page connects with (none under `authenticate`, or in the dev page): /ext/ routes need it.
	const pageToken = new URLSearchParams(location.search).get("token");
	options.onProgress?.("Starting the Linux VM…");
	let kernel: WorkerKernel;
	try {
		kernel = await createKernel({
			worker: true,
			distro: distroUrl(location.origin, pageToken),
			...(features.includes("k3s") ? K3S_KERNEL_OPTIONS : { memoryMiB: Math.min(VM_MEMORY_MIB, autoMemoryMiB().mib) }),
			net: {
				kind: "net",
				backend: {
					kind: "wisp",
					servers: [NO_WISP_SERVER],
					routes: { [APK_HOST]: apkRouteBase(location.origin, pageToken), ...(features.includes("k3s") ? { [REGISTRY_HOST]: registryRouteBase(location.origin, pageToken) } : {}) },
				},
			},
			onProgress: (p) => {
				const text = describeProgress(p);
				if (text) options.onProgress?.(text);
			},
		});
	} catch (e) {
		throw new Error(`The Linux VM did not start: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
	}
	const vm = new BrowserVm(kernel, features);
	try {
		await vm.prepare(options.onProgress);
	} catch (e) {
		vm.close();
		throw e;
	}
	return vm;
}

/** Plain HTTP for fetchRoutes: https:// repositories become http://, and the community repository joins main. */
const PREPARE_APK = `set -e
f=/etc/apk/repositories
sed -i 's|^https://|http://|' "$f"
if ! grep -q '/community$' "$f"; then
  main=$(grep '/main$' "$f" | head -n 1 || true)
  if [ -n "$main" ]; then echo "\${main%/main}/community" >> "$f"; fi
fi
`;

/** Installs the exercise's features as root, in order, stopping at the first failure. The output goes to the tutor with
 *  the setup result; a failure names the feature at the start of the output. */
async function provisionFeatures(vm: Vm, features: readonly VmFeature[], onProgress?: (text: string) => void, noK3s?: string): Promise<VmScriptResult> {
	const started = performance.now();
	const deadline = started + VM_PROVISION_TIMEOUT_MS;
	let output = "";
	const finish = (ok: boolean, exitCode: number | null): VmScriptResult => ({ ok, output: output.slice(0, MAX_TERMINAL_OUTPUT), exitCode, durationMs: Math.round(performance.now() - started) });
	for (const feature of features) {
		if (feature === "k3s" && noK3s) {
			// Before any download: the VM can't run it.
			output = `k3s failed: ${noK3s}\n${output}`;
			return finish(false, null);
		}
		onProgress?.(feature === "k3s" ? "Installing Kubernetes (k3s)… this takes a few minutes" : "Installing git…");
		const r = await vm.runScript(feature === "k3s" ? K3S_PROVISION : GIT_PROVISION, Math.max(1000, deadline - performance.now()));
		output += `[${feature}] ${r.output}${r.output.endsWith("\n") || !r.output ? "" : "\n"}`;
		if (!r.ok) {
			output = `${feature} failed: provisioning did not succeed (exit ${r.exitCode ?? "none"}).\n${output}`;
			return finish(false, r.exitCode);
		}
	}
	return finish(true, 0);
}

interface Shell {
	proc: Subprocess;
	reader: ReadableStreamDefaultReader<Uint8Array>;
	writer: WritableStreamDefaultWriter<Uint8Array | string>;
	decoder: TextDecoder;
}

class BrowserVm implements Vm {
	private shell?: Shell;
	private busy = false;
	private closed = false;

	provision?: VmScriptResult;

	constructor(
		private readonly kernel: WorkerKernel,
		private readonly features: readonly VmFeature[],
	) {}

	async prepare(onProgress?: (text: string) => void) {
		const r = await this.runScript(PREPARE_APK, 60_000);
		if (!r.ok) throw new Error(`The Linux VM started but could not be prepared: ${r.output.trim() || "exit " + r.exitCode}`);
		// stats() is filled in before createKernel resolves (the worker's "started" message carries it).
		const { cpus, cpuLimit } = this.kernel.stats();
		const noK3s = this.features.includes("k3s") ? cpuShortfall(cpus, cpuLimit) : undefined;
		if (this.features.length) this.provision = await provisionFeatures(this, this.features, onProgress, noK3s);
	}

	async runScript(script: string, timeoutMs: number): Promise<VmScriptResult> {
		const started = performance.now();
		const result = (ok: boolean, output: string, exitCode: number | null): VmScriptResult => ({
			ok,
			output: output.slice(0, MAX_TERMINAL_OUTPUT),
			exitCode,
			durationMs: Math.round(performance.now() - started),
		});
		try {
			const r = await this.kernel.exec("sh", ["-c", `exec 2>&1\n${script}`], { user: "root", cwd: VM_HOME, signal: AbortSignal.timeout(timeoutMs), maxBuffer: 4 * 1024 * 1024 });
			return result(r.exitCode === 0, r.stdout, r.exitCode);
		} catch (e) {
			const timedOut = e instanceof Error && (e.name === "TimeoutError" || (e as { code?: string }).code === "ABORTED");
			const message = timedOut ? `The script did not finish within ${Math.round(timeoutMs / 1000)} s.` : e instanceof Error ? e.message : String(e);
			return result(false, message, null);
		}
	}

	private async startShell(): Promise<Shell> {
		const proc = await this.kernel.spawn("sh", [], { pty: false, user: "user", cwd: VM_HOME, env: { TERM: "dumb", PAGER: "cat", HOME: VM_HOME, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", EDITOR: "true" } });
		void proc.stderr.cancel().catch(() => {});
		const writer = proc.stdin.getWriter();
		await writer.write("exec 2>&1\n");
		return { proc, reader: proc.stdout.getReader(), writer, decoder: new TextDecoder() };
	}

	private dropShell(shell: Shell) {
		if (this.shell === shell) this.shell = undefined;
		try {
			shell.proc.kill("SIGKILL");
		} catch {
			// already gone
		}
		void shell.reader.cancel().catch(() => {});
		void shell.proc.close().catch(() => {});
	}

	async run(command: string): Promise<VmCommandResult> {
		if (this.closed) throw new Error("The Linux VM is closed.");
		if (this.busy) throw new Error("A command is still running in this terminal.");
		this.busy = true;
		const started = performance.now();
		try {
			const shell = (this.shell ??= await this.startShell());
			const nonce = newNonce();
			const parser = new SentinelParser(nonce);
			let timedOut = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			// Raced against the reads: a killed guest session need not end its stream promptly.
			const timeout = new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), TERMINAL_TIMEOUT_MS);
			});
			try {
				await shell.writer.write(wrapCommand(command, nonce));
				for (let done = false; !done; ) {
					const r = await Promise.race([shell.reader.read(), timeout]);
					if (r === "timeout") {
						timedOut = true;
						break;
					}
					if (r.done) break;
					done = parser.push(shell.decoder.decode(r.value, { stream: true }));
				}
			} catch {
				// the shell is gone (it exited): handled below
			}
			clearTimeout(timer);
			parser.finish();
			const status = parser.status;
			const result: VmCommandResult = {
				command,
				output: parser.out,
				exitCode: status ? status.code : null,
				cwd: status ? shownCwd(status.pwd) : ".",
				durationMs: Math.round(performance.now() - started),
				...(timedOut ? { timedOut: true } : {}),
				...(parser.truncated ? { truncated: true } : {}),
			};
			if (!status) {
				this.dropShell(shell);
				if (!timedOut) result.shellExited = true;
			}
			return result;
		} finally {
			this.busy = false;
		}
	}

	close() {
		this.closed = true;
		if (this.shell) this.dropShell(this.shell);
		try {
			this.kernel.stop();
		} catch {
			// already stopped
		}
	}
}

