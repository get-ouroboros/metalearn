import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { combineNodeResults, nodeEnvScript, PREPARE_MIRROR, PREPARE_SHELL, prepareShell, prepareVm, randomToken, runOnNodes, type ClusterNode } from "../src/web/cluster.ts";
import { APK_MAIN_REPOSITORIES, APK_MAIN_SH } from "../src/web/apk.ts";
import { labNodes, LabSwitch } from "../src/web/net.ts";
import { WATCH_SH } from "../src/web/shell.ts";
import { MAX_TERMINAL_OUTPUT, type VmFeature, type VmScriptResult } from "@get-ouroboros/metalearn-protocol";

const result = (ok: boolean, output: string, exitCode: number | null = ok ? 0 : 1, durationMs = 10): VmScriptResult => ({ ok, output, exitCode, durationMs });

test("one result for all nodes: a header per node, ok only if all are", () => {
	const r = combineNodeResults([
		{ name: "control", result: result(true, "fine\n", 0, 30) },
		{ name: "worker", result: result(true, "also fine", 0, 50) },
	]);
	expect(r).toEqual({ ok: true, exitCode: 0, durationMs: 50, output: "== node control (exit 0) ==\nfine\n== node worker (exit 0) ==\nalso fine\n" });
});

test("the exit code is the first failing node's", () => {
	const r = combineNodeResults([
		{ name: "a", result: result(true, "x\n") },
		{ name: "b", result: result(false, "boom\n", 7) },
		{ name: "c", result: result(false, "bang\n", 9) },
	]);
	expect(r.ok).toBe(false);
	expect(r.exitCode).toBe(7);
	expect(r.output).toBe("== node a (exit 0) ==\nx\n== node b (exit 7) ==\nboom\n== node c (exit 9) ==\nbang\n");
});

test("a node that timed out has no exit code, and a silent one an empty section", () => {
	const r = combineNodeResults([
		{ name: "a", result: result(true, "") },
		{ name: "b", result: result(false, "The script did not finish within 5 s.", null) },
	]);
	expect(r.exitCode).toBeNull();
	expect(r.output).toBe("== node a (exit 0) ==\n== node b (exit none) ==\nThe script did not finish within 5 s.\n");
});

test("the combined output is cut to the terminal limit", () => {
	const r = combineNodeResults([
		{ name: "a", result: result(true, "x".repeat(MAX_TERMINAL_OUTPUT)) },
		{ name: "b", result: result(true, "y") },
	]);
	expect(r.output.length).toBe(MAX_TERMINAL_OUTPUT);
	expect(r.output.startsWith("== node a (exit 0) ==\n")).toBe(true);
});

test("ML_NODE and ML_NODES are exported for the script", () => {
	expect(nodeEnvScript("worker", ["control", "worker"])).toBe("export ML_NODE='worker' ML_NODES='control worker'\n");
	const r = Bun.spawnSync(["sh", "-c", `${nodeEnvScript("worker", ["control", "worker"])}echo "$ML_NODE|$ML_NODES"`]);
	expect(r.stdout.toString()).toBe("worker|control worker\n");
});

test("cluster tokens are random hex", () => {
	expect(randomToken()).toMatch(/^[0-9a-f]{32}$/);
	expect(randomToken()).not.toBe(randomToken());
});

/** A node that records the scripts it ran. */
function fake(name: string, answer: (script: string) => VmScriptResult = () => result(true, `${name} ok\n`)): ClusterNode & { scripts: string[] } {
	const scripts: string[] = [];
	return { name, scripts, runScript: async (script) => (scripts.push(script), answer(script)) };
}

test("runOnNodes: a single VM's script runs as it is, unlabelled", async () => {
	const only = fake("");
	const r = await runOnNodes([only], [""], "echo hi", 1000);
	expect(only.scripts).toEqual(["echo hi"]);
	expect(r.output).toBe(" ok\n");
});

test("runOnNodes: every node runs it with its own environment", async () => {
	const nodes = [fake("control"), fake("worker")];
	const r = await runOnNodes(nodes, ["control", "worker"], "true", 1000);
	expect(nodes[1]!.scripts[0]).toBe("export ML_NODE='worker' ML_NODES='control worker'\ntrue");
	expect(r.ok).toBe(true);
	expect(r.output).toContain("== node worker (exit 0) ==");
});

test("prepareVm: no features, nothing provisioned; the lab network joins every node", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const nodes = [fake("control"), fake("worker")];
	const provision = await prepareVm(nodes.map((node) => ({ node })), lab, [], () => {});
	expect(provision).toBeUndefined();
	for (const n of nodes) {
		const shell = n.scripts.indexOf(prepareShell(["python3"]));
		expect(shell).toBeGreaterThanOrEqual(0);
		expect(n.scripts.findIndex((s) => s.includes(`hostname ${n.name}`))).toBeGreaterThan(shell);
	}
});

test("prepareVm: git goes on every node, in one combined result", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const nodes = [fake("control"), fake("worker")];
	const provision = await prepareVm(nodes.map((node) => ({ node })), lab, ["git"], () => {});
	expect(provision?.ok).toBe(true);
	for (const n of nodes) expect(n.scripts.some((s) => s.includes("Installing git…"))).toBe(true);
	expect(provision?.output).toContain("== node control (exit 0) ==\n[git] control ok");
	expect(provision?.output).toContain("== node worker (exit 0) ==\n[git] worker ok");
});

test("prepareVm: k3s starts the agents only after the server, then waits for every node", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const order: string[] = [];
	const nodes = ["control", "worker"].map((name) =>
		fake(name, (script) => {
			if (script.includes("k3s server")) order.push(`${name}:server`);
			else if (script.includes("k3s agent")) order.push(`${name}:agent`);
			else if (script.includes("get nodes")) order.push(`${name}:wait`);
			return result(true, script.startsWith("cat /etc/rancher/k3s/k3s.yaml") ? "server: https://127.0.0.1:6443\n" : `${name} ok\n`);
		}),
	);
	const provision = await prepareVm(nodes.map((node) => ({ node })), lab, ["k3s"], () => {});
	expect(provision?.ok).toBe(true);
	expect(order).toEqual(["control:server", "worker:agent", "control:wait"]);
	const agentScript = nodes[1]!.scripts.find((s) => s.includes("k3s agent"))!;
	expect(agentScript).toContain("--server https://10.88.0.11:6443");
	const token = /--token (\w+)/.exec(nodes[0]!.scripts.find((s) => s.includes("k3s server"))!)![1];
	expect(agentScript).toContain(`--token ${token}`);
	// kubectl on the agent points at the server's lab address.
	expect(nodes[1]!.scripts.some((s) => s.includes("https://10.88.0.11:6443") && s.includes("for home in /root /home/user"))).toBe(true);
});

test("prepareVm: a failing server stops the cluster before the agents start", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const nodes = [fake("control", (s) => (s.includes("k3s server") ? result(false, "k3s: no\n", 1) : result(true, "ok\n"))), fake("worker")];
	const provision = await prepareVm(nodes.map((node) => ({ node })), lab, ["k3s"], () => {});
	expect(provision?.ok).toBe(false);
	expect(nodes[1]!.scripts.some((s) => s.includes("k3s agent"))).toBe(false);
	expect(provision?.output).toContain("k3s failed");
	expect(provision?.output).toContain("== node worker (exit none) ==\nNot started");
});

test("prepareVm: a node that can't join the lab fails the boot with its name", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const nodes = [fake("control"), fake("worker", (s) => (s.includes("hostname worker") ? result(false, "no python\n", 1) : result(true, "ok\n")))];
	await expect(prepareVm(nodes.map((node) => ({ node })), lab, [], () => {})).rejects.toThrow(/lab network could not be set up on worker: no python/);
});

/** What prepareVm reports: every fraction is within 0..1, and each node's never goes down. */
function recordProgress(): { calls: { node: number; text: string; fraction: number }[]; report: (node: number, text: string, fraction: number) => void; check: () => void } {
	const calls: { node: number; text: string; fraction: number }[] = [];
	return {
		calls,
		report: (node, text, fraction) => void calls.push({ node, text, fraction }),
		check: () => {
			const last = new Map<number, number>();
			for (const c of calls) {
				expect(c.fraction).toBeGreaterThanOrEqual(0);
				expect(c.fraction).toBeLessThanOrEqual(1);
				expect(c.fraction).toBeGreaterThanOrEqual(last.get(c.node) ?? 0);
				last.set(c.node, c.fraction);
			}
		},
	};
}

test("prepareVm progress: a single node with several features", async () => {
	const p = recordProgress();
	await prepareVm([{ node: fake("") }], undefined, ["git", "k3s"], p.report);
	p.check();
	expect(p.calls.map((c) => c.fraction)).toEqual([0, 0.05, 0.2, expect.closeTo(0.6, 10)]);
	expect(p.calls.map((c) => c.text)).toEqual(["Setting up the package mirror…", "Installing bash for the terminal…", "Installing git…", "Installing Kubernetes (k3s)… this takes a few minutes"]);
});

test("prepareVm progress: the mirror and the shell are separate scripts", async () => {
	const node = fake("");
	await prepareVm([{ node }], undefined, [], () => {});
	expect(node.scripts).toEqual([PREPARE_MIRROR, PREPARE_SHELL]);
	expect(PREPARE_MIRROR).toContain("/etc/apk/repositories");
	expect(PREPARE_SHELL).toContain("apk_main bash procps-ng\n");
	expect(PREPARE_MIRROR).toContain("/etc/apk/repositories.main");
	expect(PREPARE_SHELL).toContain("hostname alpine");
	expect(PREPARE_SHELL).toContain(WATCH_SH);
});

/** A node that reports the steps `steps` (text, fraction) to the `onStep` of each script it runs. */
function stepping(name: string, steps: [string, number][]): ClusterNode {
	return {
		name,
		runScript: async (script, _timeout, onStep) => {
			if (script.includes("Installing git…") || script.includes("k3s server")) for (const [text, f] of steps) onStep?.(text, f);
			return result(true, `${name} ok\n`);
		},
	};
}

test("prepareVm progress: a step moves the bar inside its feature's share of the range", async () => {
	const p = recordProgress();
	await prepareVm([{ node: stepping("", [["Configuring git…", 0.5], ["Almost…", 1]]) }], undefined, ["git", "k3s"], p.report);
	p.check();
	expect(p.calls.slice(2, 5)).toEqual([
		{ node: 0, text: "Installing git…", fraction: 0.2 },
		{ node: 0, text: "Configuring git…", fraction: expect.closeTo(0.4, 10) },
		{ node: 0, text: "Almost…", fraction: expect.closeTo(0.6, 10) },
	]);
});

test("prepareVm progress: on a cluster the features stop short of the wait for every node, whose steps fill the rest", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const nodes = ["control", "worker"].map((name) => ({
		name,
		runScript: async (script: string, _t: number, onStep?: (text: string, fraction: number) => void) => {
			if (script.includes("k3s server")) onStep?.("Almost…", 1);
			if (script.includes("nodes Ready:")) onStep?.("Waiting for every node to be Ready (5 s)…", 0.5);
			return result(true, script.startsWith("cat /etc/rancher/k3s/k3s.yaml") ? "server: https://127.0.0.1:6443\n" : `${name} ok\n`);
		},
	}));
	const p = recordProgress();
	await prepareVm(nodes.map((node) => ({ node })), lab, ["k3s"], p.report);
	p.check();
	expect(p.calls.find((c) => c.text === "Almost…")!.fraction).toBeCloseTo(0.95, 10);
	expect(p.calls.at(-1)).toEqual({ node: 0, text: "Waiting for every node to be Ready (5 s)…", fraction: expect.closeTo(0.975, 10) });
});

test("prepareVm progress: several nodes with k3s, including the wait for every node", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const nodes = ["control", "worker"].map((name) => fake(name, (script) => result(true, script.startsWith("cat /etc/rancher/k3s/k3s.yaml") ? "server: https://127.0.0.1:6443\n" : `${name} ok\n`)));
	const p = recordProgress();
	await prepareVm(nodes.map((node) => ({ node })), lab, ["k3s"], p.report);
	p.check();
	for (const node of [0, 1]) expect(p.calls.some((c) => c.node === node)).toBe(true);
	expect(p.calls.find((c) => c.text === "Waiting for every node to be Ready…")).toEqual({ node: 0, text: "Waiting for every node to be Ready…", fraction: 0.95 });
});

/** The scripts of the (first) node that install bash, when prepareVm prepares `names` with `features`. */
async function installsFor(names: string[], features: VmFeature[]): Promise<string[]> {
	const nodes = names.map((n) => fake(n));
	await prepareVm(nodes.map((node) => ({ node })), names.length > 1 ? new LabSwitch(labNodes(names)) : undefined, features, () => {});
	return nodes[0]!.scripts.filter((s) => /^apk_main bash/m.test(s));
}

test("prepareVm: one apk call at the shell step installs bash and what the boot needs", async () => {
	expect(await installsFor([""], [])).toEqual([PREPARE_SHELL]);
	expect((await installsFor([""], ["git"]))[0]).toContain("apk_main bash procps-ng git\n");
	expect((await installsFor(["a", "b"], []))[0]).toContain("apk_main bash procps-ng python3\n");
	const all = await installsFor(["a", "b"], ["git", "k3s"]);
	expect(all).toHaveLength(1);
	expect(all[0]).toContain("apk_main bash procps-ng git python3\n");
	expect(prepareShell(["git"])).toContain("hostname alpine");
});

test("PREPARE_MIRROR writes the main-only list, which the main-only install uses when it is there", () => {
	const dir = mkdtempSync(join(tmpdir(), "ml-mirror-"));
	try {
		const repos = join(dir, "repositories");
		writeFileSync(repos, "https://example.org/alpine/v3.24/main\nhttps://example.org/alpine/v3.24/community\n");
		// (without the sed -i line: its flags differ between BSD and GNU, and this only checks the lines after it)
		const script = PREPARE_MIRROR.replaceAll("/etc/apk/repositories.main", join(dir, "main")).replaceAll("/etc/apk/repositories", repos).replace(/^sed -i .*\n/m, "");
		expect(Bun.spawnSync(["sh", "-c", script]).exitCode).toBe(0);
		expect(readFileSync(join(dir, "main"), "utf8")).toBe("https://example.org/alpine/v3.24/main\n");
		expect(readFileSync(repos, "utf8")).toContain("/community");
		// apk_main, with a stub apk that prints its arguments: from the main-only list when it has lines, else as plain apk add.
		const apkMain = () => Bun.spawnSync(["sh", "-c", `apk() { printf '%s\\n' "$*"; }\n${APK_MAIN_SH.replaceAll(APK_MAIN_REPOSITORIES, join(dir, "main"))}apk_main bash git`]).stdout.toString();
		expect(apkMain()).toBe(`add --no-progress --repositories-file ${join(dir, "main")} bash git\n`);
		writeFileSync(join(dir, "main"), "");
		expect(apkMain()).toBe("add --no-progress bash git\n");
		rmSync(join(dir, "main"));
		expect(apkMain()).toBe("add --no-progress bash git\n");
	} finally {
		rmSync(dir, { recursive: true });
	}
});

/** Runs WATCH_SH with a stub for /bin/watch that logs its starts and the signals it gets; `exit N` as arguments makes it exit with N. */
async function withWatch(args: string[], use: (proc: Bun.Subprocess, logged: (lines: string[]) => Promise<void>) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "ml-watch-"));
	const log = join(dir, "log");
	const stub = join(dir, "stub");
	const script = join(dir, "watch");
	writeFileSync(log, "");
	writeFileSync(
		stub,
		`#!/bin/sh
on() { echo "$1" >> '${log}'; kill "$!" 2>/dev/null; exit 0; }
trap 'on TERM' TERM
trap 'on HUP' HUP
echo "start $*" >> '${log}'
[ "$1" = exit ] && exit "$2"
sleep 20 &
wait
`,
		{ mode: 0o755 },
	);
	writeFileSync(script, WATCH_SH.replaceAll("/bin/watch", stub));
	const proc = Bun.spawn(["bash", script, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const lines = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
	try {
		await use(proc, async (want) => {
			for (let i = 0; i < 150 && lines().length < want.length; i++) await Bun.sleep(20);
			expect(lines()).toEqual(want);
		});
	} finally {
		proc.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
	}
}

test("WATCH_SH passes the arguments and the exit code through", async () => {
	for (const code of [0, 3]) {
		await withWatch(["exit", String(code), "a  b"], async (proc, logged) => {
			expect(await proc.exited).toBe(code);
			await logged([`start exit ${code} a  b`]);
		});
	}
});

test("WATCH_SH starts watch again when the terminal is resized", async () => {
	await withWatch(["date"], async (proc, logged) => {
		await logged(["start date"]);
		proc.kill("SIGWINCH");
		await logged(["start date", "TERM", "start date"]);
		proc.kill("SIGTERM");
		await proc.exited;
	});
});

test("WATCH_SH ends watch before it ends itself when it is terminated or hung up", async () => {
	for (const [signal, code] of [["TERM", 143], ["HUP", 129]] as const) {
		await withWatch(["date"], async (proc, logged) => {
			await logged(["start date"]);
			proc.kill(`SIG${signal}`);
			expect(await proc.exited).toBe(code);
			expect(proc.signalCode).toBeNull();
			await logged(["start date", signal]);
		});
	}
});
