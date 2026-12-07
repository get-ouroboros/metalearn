import assert from "node:assert";
import { expect, test } from "bun:test";
import { findTailscale, RemoteControl, startServe, TailscaleError, tailscaleHostname, type Tailnet, type TailscaleDeps } from "../src/tailscale.ts";

const APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

function deps(o: Partial<TailscaleDeps> = {}): TailscaleDeps {
	return {
		which: () => null,
		exists: () => false,
		run: async () => ({ code: 0, stdout: "", stderr: "" }),
		spawn: () => ({ exited: new Promise(() => {}), kill() {} }),
		...o,
	};
}

test("findTailscale: PATH first, then the app bundle, else an error", () => {
	expect(findTailscale(deps({ which: () => "/usr/local/bin/tailscale", exists: () => true }))).toBe("/usr/local/bin/tailscale");
	expect(findTailscale(deps({ exists: (p) => p === APP }))).toBe(APP);
	expect(() => findTailscale(deps())).toThrow(TailscaleError);
});

const status = (o: object) => async () => ({ code: 0, stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "Mac.tail1.ts.net." }, CertDomains: ["mac.tail1.ts.net"], ...o }), stderr: "" });

test("tailscaleHostname: the MagicDNS name, or why HTTPS can't be served", async () => {
	let argv: string[] = [];
	const ok = status({});
	expect(await tailscaleHostname("ts", deps({ run: (cmd) => ((argv = cmd), ok()) }))).toBe("mac.tail1.ts.net");
	expect(argv).toEqual(["ts", "status", "--json"]);
	await expect(tailscaleHostname("ts", deps({ run: status({ BackendState: "Stopped" }) }))).rejects.toThrow(/not connected \(state: Stopped\)/);
	await expect(tailscaleHostname("ts", deps({ run: status({ Self: { DNSName: "" } }) }))).rejects.toThrow(/MagicDNS/);
	await expect(tailscaleHostname("ts", deps({ run: status({ CertDomains: null }) }))).rejects.toThrow(/HTTPS certificates/);
	await expect(tailscaleHostname("ts", deps({ run: async () => ({ code: 1, stdout: "", stderr: "daemon down" }) }))).rejects.toThrow(/daemon down/);
	await expect(tailscaleHostname("ts", deps({ run: async () => ({ code: 0, stdout: "nope", stderr: "" }) }))).rejects.toThrow(TailscaleError);
});

/** A fake child: emit() writes output, exit() ends it; kills are counted. */
function fakeChild() {
	let exit!: (code: number) => void;
	const exited = new Promise<number>((r) => (exit = r));
	const c = { argv: [] as string[], kills: 0, emit: (() => {}) as (text: string) => void, exit, exited };
	const d = deps({
		spawn: (cmd, onOutput) => {
			c.argv = cmd;
			c.emit = onOutput;
			return { exited, kill: () => c.kills++ };
		},
	});
	return { c, d };
}

test("startServe resolves once the URL is printed; stop() kills once", async () => {
	const { c, d } = fakeChild();
	const p = startServe("ts", 4317, "mac.tail1.ts.net", d);
	c.emit("Available within your tailnet:\n\n");
	c.emit("https://mac.tail1.ts.net:4317/\n");
	const proxy = await p;
	expect(c.argv).toEqual(["ts", "serve", "--https=4317", "http://127.0.0.1:4317"]);
	proxy.stop();
	proxy.stop();
	expect(c.kills).toBe(1);
});

test("startServe rejects with the output when the child exits first", async () => {
	const { c, d } = fakeChild();
	const p = startServe("ts", 4317, "mac.tail1.ts.net", d);
	c.emit("serve: HTTPS is not enabled\n");
	c.exit(1);
	await expect(p).rejects.toThrow(/HTTPS is not enabled/);
});

test("startServe kills the child and rejects on timeout", async () => {
	const { c, d } = fakeChild();
	await expect(startServe("ts", 4317, "mac.tail1.ts.net", d, 20)).rejects.toThrow(/did not start/);
	expect(c.kills).toBe(1);
});

/** A tailnet whose serve() hands out fake proxies; each exits only when the test says so (stop() just records). */
function fakeTailnet() {
	const proxies: { stops: number; exit: () => void }[] = [];
	const events: string[] = [];
	const tailnet: Tailnet = {
		hostname: "mac.tail1.ts.net",
		async serve() {
			events.push("serve");
			let exit!: () => void;
			const exited = new Promise<number>((r) => (exit = () => r(0)));
			const px = { stops: 0, exit };
			proxies.push(px);
			return { stop: () => px.stops++, exited };
		},
	};
	const rc = new RemoteControl({
		find: async () => tailnet,
		port: () => 4317,
		onStart: (h) => events.push(`start ${h}`),
		onLive: (l) => events.push(`live ${l}`),
		onUnexpectedExit: () => events.push("unexpected"),
		stopTimeoutMs: 5000,
	});
	return { rc, proxies, events, tailnet };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

test("RemoteControl: enable, disable, enable again", async () => {
	const { rc, proxies } = fakeTailnet();
	await rc.enable();
	expect(rc.active).toBe(true);
	await rc.enable();
	expect(proxies.length).toBe(1);
	const off = rc.disable();
	proxies[0]!.exit();
	expect(await off).toBe(true);
	expect(rc.active).toBe(false);
	await rc.enable();
	expect(rc.active).toBe(true);
	expect(proxies.length).toBe(2);
});

test("RemoteControl: concurrent disables share one stop and resolve after the exit", async () => {
	const { rc, proxies } = fakeTailnet();
	await rc.enable();
	let done = 0;
	const a = rc.disable().then((r) => (done++, r));
	const b = rc.disable().then((r) => (done++, r));
	await tick();
	expect(done).toBe(0);
	expect(proxies[0]!.stops).toBe(1);
	proxies[0]!.exit();
	expect(await Promise.all([a, b])).toEqual([true, true]);
});

test("RemoteControl: enable during a disable waits for the old child to exit", async () => {
	const { rc, proxies } = fakeTailnet();
	await rc.enable();
	const off = rc.disable();
	const on = rc.enable();
	await tick();
	expect(proxies.length).toBe(1);
	proxies[0]!.exit();
	await Promise.all([off, on]);
	expect(proxies.length).toBe(2);
	expect(rc.active).toBe(true);
});

test("RemoteControl: disable during an enable stops the proxy once it is up", async () => {
	const { rc, proxies, tailnet } = fakeTailnet();
	let release!: () => void;
	const gate = new Promise<void>((r) => (release = r));
	const serve = tailnet.serve;
	tailnet.serve = async (port) => (await gate, serve(port));
	const on = rc.enable();
	const off = rc.disable();
	await tick();
	release();
	await on;
	await tick();
	expect(proxies[0]!.stops).toBe(1);
	proxies[0]!.exit();
	expect(await off).toBe(true);
	expect(rc.active).toBe(false);
});

test("RemoteControl: a stop we asked for is not an unexpected exit; a crash is", async () => {
	const { rc, proxies, events } = fakeTailnet();
	await rc.enable();
	const off = rc.disable();
	proxies[0]!.exit();
	await off;
	await tick();
	expect(events).not.toContain("unexpected");
	events.length = 0;
	await rc.enable();
	proxies[1]!.exit();
	await tick();
	expect(rc.active).toBe(false);
	expect(events.slice(-2)).toEqual(["live false", "unexpected"]);
});

test("RemoteControl: disable when off resolves false; a failed enable doesn't block it", async () => {
	const { rc, tailnet } = fakeTailnet();
	expect(await rc.disable()).toBe(false);
	tailnet.serve = async () => {
		throw new TailscaleError("nope");
	};
	const on = rc.enable();
	const off = rc.disable();
	await expect(on).rejects.toThrow("nope");
	expect(await off).toBe(false);
});

test("RemoteControl: an enable overlapping stop() or kill() rejects and leaves nothing running", async () => {
	// Closed while finding the tailnet: serve is never called.
	let found!: (t: Tailnet) => void;
	const a = fakeTailnet();
	const slow = new RemoteControl({ find: () => new Promise((r) => (found = r)), port: () => 4317, onStart: () => {}, onLive: () => {}, onUnexpectedExit: () => {} });
	const first = slow.enable();
	await tick();
	slow.kill();
	found(a.tailnet);
	await expect(first).rejects.toThrow("shutting down");
	expect(a.proxies.length).toBe(0);
	// Closed while serve() starts: the new child is stopped at once.
	const b = fakeTailnet();
	let served!: () => void;
	const gate = new Promise<void>((r) => (served = r));
	const serve = b.tailnet.serve.bind(b.tailnet);
	b.tailnet.serve = async (port) => {
		await gate;
		return serve(port);
	};
	const second = b.rc.enable();
	await tick();
	const stopping = b.rc.stop();
	served();
	await tick();
	b.proxies[0]!.exit();
	await expect(second).rejects.toThrow("shutting down");
	await stopping;
	expect(b.proxies[0]!.stops).toBe(1);
	expect(b.rc.active).toBe(false);
	expect(b.events).not.toContain("live true");
	// And after close, a fresh enable rejects too.
	await expect(b.rc.enable()).rejects.toThrow("shutting down");
});

test("startServe: aborting while it starts kills the child and rejects once it has exited", async () => {
	const { c, d } = fakeChild();
	const ctl = new AbortController();
	const p = startServe("ts", 4317, "mac.tail1.ts.net", d, 5000, ctl.signal);
	let rejected = false;
	p.catch(() => (rejected = true));
	ctl.abort();
	await tick();
	expect(c.kills).toBe(1);
	expect(rejected).toBe(false);
	// The dying child still flushes the URL: it is ignored.
	c.emit("https://mac.tail1.ts.net:4317/\n");
	await tick();
	expect(rejected).toBe(false);
	c.exit(0);
	await expect(p).rejects.toThrow("shutting down");
	// Already aborted: nothing is spawned.
	await expect(startServe("ts", 4317, "x", deps({ spawn: () => assert.fail("spawned") }), 5000, ctl.signal)).rejects.toThrow("shutting down");
});

test("RemoteControl: stop() during startup kills the starting child and waits for its exit", async () => {
	const { c, d } = fakeChild();
	const rc = new RemoteControl({
		find: async () => ({ hostname: "mac.tail1.ts.net", serve: (port, signal) => startServe("ts", port, "mac.tail1.ts.net", d, 5000, signal) }),
		port: () => 4317,
		onStart: () => {},
		onLive: () => {},
		onUnexpectedExit: () => {},
		stopTimeoutMs: 5000,
	});
	const on = rc.enable();
	on.catch(() => {});
	await tick();
	expect(rc.starting).toBe(true);
	let stopped = false;
	const stopping = rc.stop().then(() => (stopped = true));
	await tick();
	expect(c.kills).toBe(1);
	expect(stopped).toBe(false);
	c.exit(0);
	await stopping;
	await expect(on).rejects.toThrow("shutting down");
	expect(rc.starting).toBe(false);
	expect(rc.active).toBe(false);
});
