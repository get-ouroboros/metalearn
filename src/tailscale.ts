// Remote control over Tailscale: find the Tailscale CLI, check the tailnet can serve HTTPS, and run a foreground
// `tailscale serve` that proxies https://<machine>.<tailnet>.ts.net:<port> to the loopback server. The proxy lives
// only as long as the child process, so it never touches the user's saved serve config.
//
// Copied from the upstream ouroboros app (src/tailscale.ts), which keeps it outside the published packages; see
// HANDOFF.md ("Export the Tailscale remote-control helper from ouroboros-server"). Delete this file once the
// package exports it.

import { existsSync } from "node:fs";

export interface TailscaleDeps {
	which(name: string): string | null;
	exists(path: string): boolean;
	run(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
	/** Long-running child; onOutput gets stdout and stderr text as it arrives. */
	spawn(cmd: string[], onOutput: (text: string) => void): { exited: Promise<number>; kill(): void };
}

/** A running foreground `tailscale serve`. */
export interface TailnetProxy {
	stop(): void;
	exited: Promise<number>;
}

/** A tailnet that can serve HTTPS: its MagicDNS name and a way to proxy a local port to it. */
export interface Tailnet {
	hostname: string;
	/** Aborting `signal` while it starts kills the child and rejects once the child has exited. */
	serve(port: number, signal?: AbortSignal): Promise<TailnetProxy>;
}

export class TailscaleError extends Error {}

const APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

async function pump(stream: ReadableStream<Uint8Array>, onText: (text: string) => void) {
	const decoder = new TextDecoder();
	for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
	const rest = decoder.decode();
	if (rest) onText(rest);
}

const defaultDeps: TailscaleDeps = {
	which: Bun.which,
	exists: existsSync,
	async run(cmd) {
		const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, stdout, stderr };
	},
	spawn(cmd, onOutput) {
		// stdin must be a pipe, not /dev/null: the macOS app's CLI fails ("The Tailscale GUI failed to start") without one.
		const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		const pumps = Promise.all([pump(proc.stdout, onOutput).catch(() => {}), pump(proc.stderr, onOutput).catch(() => {})]);
		// Exited only once all its output has been delivered, so an error message is not lost to a fast exit.
		const exited = pumps.then(() => proc.exited);
		return { exited, kill: () => proc.kill() };
	},
};

/** The tailscale CLI: on PATH, else the one inside the macOS app. */
export function findTailscale(deps: TailscaleDeps = defaultDeps): string {
	const onPath = deps.which("tailscale");
	if (onPath) return onPath;
	if (deps.exists(APP_CLI)) return APP_CLI;
	throw new TailscaleError("the tailscale CLI was not found; install Tailscale or put `tailscale` on PATH");
}

/** This machine's MagicDNS name, e.g. mac.tail1234.ts.net, after checking it can get an HTTPS certificate. */
export async function tailscaleHostname(bin: string, deps: TailscaleDeps = defaultDeps): Promise<string> {
	const { code, stdout, stderr } = await deps.run([bin, "status", "--json"]);
	if (code !== 0) throw new TailscaleError(`\`tailscale status\` failed (exit ${code}): ${stderr.trim() || stdout.trim()}`);
	let status: { BackendState?: string; Self?: { DNSName?: string }; CertDomains?: string[] | null };
	try {
		status = JSON.parse(stdout);
	} catch {
		throw new TailscaleError(`\`tailscale status --json\` printed something other than JSON${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
	}
	if (status.BackendState !== "Running") throw new TailscaleError(`Tailscale is not connected (state: ${status.BackendState ?? "unknown"}); open Tailscale and sign in`);
	const name = (status.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase();
	if (!name) throw new TailscaleError("MagicDNS is not enabled for this tailnet");
	if (!(status.CertDomains ?? []).some((d) => d.toLowerCase() === name)) {
		throw new TailscaleError("HTTPS certificates are not enabled for this tailnet; enable them at https://login.tailscale.com/admin/dns and run again");
	}
	return name;
}

/** Runs `tailscale serve` in the foreground; resolves once it prints the URL it serves. Aborting `signal` before that
 *  kills the child and rejects once it has exited. */
export function startServe(bin: string, port: number, hostname: string, deps: TailscaleDeps = defaultDeps, timeoutMs = 15_000, signal?: AbortSignal): Promise<TailnetProxy> {
	let output = "";
	let stopped = false;
	let settled = false;
	let aborted = false;
	const detail = () => {
		const o = output.trim();
		return o ? `: ${o}` : "";
	};
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new TailscaleError("metalearn is shutting down."));
			return;
		}
		const settle = () => {
			settled = true;
			output = "";
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const child = deps.spawn([bin, "serve", `--https=${port}`, `http://127.0.0.1:${port}`], (text) => {
			// After an abort, a URL the dying child still flushes must not resolve with a killed proxy.
			if (settled || aborted) return;
			output += text;
			ready();
		});
		function ready() {
			if (!output.includes(`https://${hostname}`)) return;
			settle();
			resolve({ stop, exited: child.exited });
		}
		const stop = () => {
			if (stopped) return;
			stopped = true;
			child.kill();
		};
		const timer = setTimeout(() => {
			if (settled) return;
			const msg = `\`tailscale serve\` did not start within ${Math.round(timeoutMs / 1000)} s${detail()}`;
			settle();
			stop();
			reject(new TailscaleError(msg));
		}, timeoutMs);
		function onAbort() {
			if (settled) return;
			aborted = true;
			output = "";
			clearTimeout(timer);
			stop();
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		void child.exited.then((code) => {
			if (settled) return;
			const msg = aborted ? "metalearn is shutting down." : `\`tailscale serve\` exited (code ${code})${detail()}`;
			settle();
			reject(new TailscaleError(msg));
		});
	});
}

/** The tailnet this machine can serve HTTPS on: its MagicDNS name and how to start `tailscale serve` for a port. */
export async function findTailnet(deps: TailscaleDeps = defaultDeps): Promise<Tailnet> {
	const bin = findTailscale(deps);
	const hostname = await tailscaleHostname(bin, deps);
	return { hostname, serve: (port, signal) => startServe(bin, port, hostname, deps, undefined, signal) };
}

export interface RemoteControlOptions {
	/** Finds the tailnet when enable() isn't given one. */
	find?: () => Promise<Tailnet>;
	port: () => number;
	/** The tailnet is known, before `tailscale serve` starts. */
	onStart(hostname: string): void;
	/** The proxy came up (true) or went away (false). */
	onLive(live: boolean): void;
	/** The proxy died on its own; never called for a stop we asked for. */
	onUnexpectedExit(): void;
	/** How long to wait for a stopped `tailscale serve` to exit. */
	stopTimeoutMs?: number;
}

/** Owns the `tailscale serve` child and serializes enable/disable, so two never run on the same port and "off" means
 *  the old child is gone (or the bounded wait ran out). */
export class RemoteControl {
	private proxy: TailnetProxy | undefined;
	private enabling: Promise<void> | undefined;
	private disabling: Promise<boolean> | undefined;
	// After stop(): an enable still in flight must not leave a child behind.
	private closed = false;
	// Aborted by kill(): a `tailscale serve` still starting is killed.
	private readonly abort = new AbortController();

	constructor(private readonly o: RemoteControlOptions) {}

	get active(): boolean {
		return this.proxy !== undefined;
	}

	/** An enable is in flight: the tailnet is being found or `tailscale serve` is starting. */
	get starting(): boolean {
		return this.enabling !== undefined;
	}

	/** Starts the proxy; no-op when running. Concurrent calls share one attempt, which waits for a disable in flight.
	 *  Rejects once stop() or kill() ran, even mid-attempt. */
	enable(ts?: Tailnet): Promise<void> {
		this.enabling ??= (async () => {
			await this.disabling;
			this.checkOpen();
			if (this.proxy) return;
			const tailnet = ts ?? (await (this.o.find ?? findTailnet)());
			this.checkOpen();
			this.o.onStart(tailnet.hostname);
			const p = await tailnet.serve(this.o.port(), this.abort.signal);
			if (this.closed) {
				p.stop();
				await this.waitExit(p.exited);
			}
			this.checkOpen();
			this.proxy = p;
			this.o.onLive(true);
			void p.exited.then(() => {
				// Not the current proxy when it was stopped on purpose.
				if (this.proxy !== p) return;
				this.proxy = undefined;
				this.o.onLive(false);
				this.o.onUnexpectedExit();
			});
		})().finally(() => {
			this.enabling = undefined;
		});
		return this.enabling;
	}

	/** Stops the proxy once an enable in flight settles. Resolves true if it stopped one, false if it was already off. */
	disable(): Promise<boolean> {
		this.disabling ??= (async () => {
			await this.enabling?.catch(() => {});
			const p = this.proxy;
			if (!p) return false;
			this.proxy = undefined;
			this.o.onLive(false);
			p.stop();
			await this.waitExit(p.exited);
			return true;
		})().finally(() => {
			this.disabling = undefined;
		});
		return this.disabling;
	}

	/** For quit and restart: stops the proxy now and never lets another start. Waits for the exit, bounded. */
	async stop(): Promise<void> {
		const starting = this.enabling;
		const p = this.kill();
		// An enable in flight settles once its child (aborted by kill()) has exited.
		await Promise.all([this.disabling, p && this.waitExit(p.exited), starting && this.waitExit(starting.catch(() => {}))]);
	}

	/** Synchronous stop for the process "exit" hook. */
	kill(): TailnetProxy | undefined {
		this.closed = true;
		this.abort.abort();
		const p = this.proxy;
		this.proxy = undefined;
		p?.stop();
		return p;
	}

	// After stop() or kill() an enable must fail rather than resolve with nothing serving.
	private checkOpen() {
		if (this.closed) throw new Error("metalearn is shutting down.");
	}

	private async waitExit(exited: Promise<unknown>) {
		let timer: ReturnType<typeof setTimeout>;
		await Promise.race([exited, new Promise((r) => (timer = setTimeout(r, this.o.stopTimeoutMs ?? 5000)))]);
		clearTimeout(timer!);
	}
}
