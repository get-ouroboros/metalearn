// Checks multi-node "vm" exercises for real: boots Alpine VMs under Bun the way the page does (kernel workers with the page's
// network spec: fetchRoutes to the Alpine mirror and Docker Hub, answered by a local server running packages/vm/src/server.ts's
// vmHandler), joins them to the lab network of packages/vm/src/web/net.ts over their vsock devices, and runs the page's own preparation and
// provisioning (packages/vm/src/web/cluster.ts prepareVm) on them. First two plain nodes: ping by name both ways, a TCP transfer, the
// combined result of a script run on every node. Then a k3s cluster (the server and one agent): both nodes Ready, a deployment
// with a pod on each node, and a pod reaching the pod on the other node over flannel's VXLAN. Not part of `bun test` (it
// downloads the image, about 110 MB of packages and the images, and takes many minutes).
//   bun scripts/vm-multinode-check.ts [--net-only | --k3s-only] [--memory MIB]   (--memory: guest memory of the plain nodes)

import { createKernel, fetchDistro, type WorkerKernel } from "unkernel/node";
import { vmHandler } from "@get-ouroboros/metalearn-vm/server";
import { MAX_TERMINAL_OUTPUT, type VmScriptResult } from "@get-ouroboros/metalearn-protocol";
import { apkRouteBase, registryRouteBase } from "@get-ouroboros/metalearn-vm/urls";
import { prepareVm, runOnNodes, type PreparedNode } from "@get-ouroboros/metalearn-vm/web/cluster";
import { K3S_AGENT_KERNEL_OPTIONS, K3S_KERNEL_OPTIONS, REGISTRY_HOST } from "@get-ouroboros/metalearn-vm/web/k3s";
import { attachLabNode, labNodes, LabSwitch } from "@get-ouroboros/metalearn-vm/web/net";
import { VM_HOME } from "@get-ouroboros/metalearn-vm/web/protocol";

const args = process.argv.slice(2);
const netOnly = args.includes("--net-only");
const k3sOnly = args.includes("--k3s-only");
const memoryMiB = Number(args[args.indexOf("--memory") + 1]) || 512;

const handler = vmHandler();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { return (await handler(req, new URL(req.url))) ?? new Response("not found", { status: 404 }); } });
const origin = `http://127.0.0.1:${server.port}`;
const distro = await fetchDistro("alpine");
let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : `\n  got: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
};
const stamp = (t0: number) => `${Math.round((Date.now() - t0) / 1000)} s`;
const rss = () => `${Math.round(process.memoryUsage().rss / 1048576)} MiB`;

class Node {
	constructor(
		readonly name: string,
		readonly kernel: WorkerKernel,
	) {}
	async runScript(script: string, timeoutMs: number): Promise<VmScriptResult> {
		const started = performance.now();
		try {
			const r = await this.kernel.exec("sh", ["-c", `exec 2>&1\n${script}`], { user: "root", cwd: VM_HOME, signal: AbortSignal.timeout(timeoutMs), maxBuffer: 4 * 1024 * 1024 });
			return { ok: r.exitCode === 0, output: r.stdout.slice(0, MAX_TERMINAL_OUTPUT), exitCode: r.exitCode, durationMs: Math.round(performance.now() - started) };
		} catch (e) {
			return { ok: false, output: e instanceof Error ? e.message : String(e), exitCode: null, durationMs: Math.round(performance.now() - started) };
		}
	}
	async as(user: "root" | "user", script: string, timeoutMs = 300_000): Promise<string> {
		const r = await this.kernel.exec("sh", ["-c", `exec 2>&1\n${script}`], { user, cwd: VM_HOME, signal: AbortSignal.timeout(timeoutMs), maxBuffer: 8 * 1024 * 1024 });
		return `${r.stdout}[exit ${r.exitCode}]`;
	}
}

/** Boots the nodes as packages/vm/src/web/vm.ts's bootVm does. `kernelOptions(i)`: memory and CPUs of node i. */
async function boot(names: string[], k3s: boolean, kernelOptions: (i: number) => Record<string, unknown>) {
	const lab = new LabSwitch(labNodes(names));
	const nodes = await Promise.all(
		names.map(async (name, i) => {
			const kernel = await createKernel({
				worker: true,
				distro,
				...kernelOptions(i),
				net: {
					kind: "net",
					backend: { kind: "wisp", servers: ["wss://no-network.invalid/"], routes: { "dl-cdn.alpinelinux.org": apkRouteBase(origin, null), ...(k3s ? { [REGISTRY_HOST]: registryRouteBase(origin, null) } : {}) } },
				},
			});
			if (!kernel.vsock) throw new Error("no vsock");
			attachLabNode(kernel.vsock, lab.port(name), (m) => console.log(`  [lab] ${m}`));
			return new Node(name, kernel);
		}),
	);
	return { lab, nodes, stop: () => Promise.all(nodes.map((n) => n.kernel.stop())) };
}

async function plainNodes() {
	console.log(`\n== two plain nodes (${memoryMiB} MiB each) ==`);
	const t0 = Date.now();
	const names = ["control", "worker"];
	const { lab, nodes, stop } = await boot(names, false, () => ({ memoryMiB }));
	try {
		console.log(`booted in ${stamp(t0)}, bun rss ${rss()}`);
		const prepared: PreparedNode[] = nodes.map((node) => ({ node }));
		const provision = await prepareVm(prepared, lab, ["git"], (i, text) => console.log(`  [${names[i]}] ${text}`));
		console.log(`prepared and provisioned git in ${stamp(t0)}`);
		check("combined provisioning: ok, one header per node", !!provision?.ok && /== node control \(exit 0\) ==/.test(provision.output) && /== node worker \(exit 0\) ==/.test(provision.output), provision);
		const [control, worker] = nodes as [Node, Node];

		check("host names", (await control.as("root", "hostname")).startsWith("control") && (await worker.as("root", "hostname")).startsWith("worker"));
		const pingW = await control.as("root", "ping -c2 -W3 worker");
		check("control pings worker by name", /2 packets received/.test(pingW) && pingW.includes("10.88.0.12"), pingW);
		const pingC = await worker.as("root", "ping -c2 -W3 control");
		check("worker pings control by name", /2 packets received/.test(pingC) && pingC.includes("10.88.0.11"), pingC);
		check("the lab address is on a real interface, with a real source address", /inet 10\.88\.0\.11\/24/.test(await control.as("root", "ip addr show lab0")));
		const lost = await control.as("root", "ping -c1 -W2 10.88.0.99");
		check("an address nobody owns does not answer (and nothing hangs)", /100% packet loss/.test(lost), lost);

		// TCP, with enough data for many packets in both directions.
		const sum = (await control.as("root", "head -c 300000 /dev/urandom > /tmp/blob && sha256sum /tmp/blob | cut -d' ' -f1")).split("\n")[0];
		const listen = worker.as("root", "nc -l -p 9000 | sha256sum | cut -d' ' -f1", 60_000);
		await new Promise((r) => setTimeout(r, 1500));
		const send = await control.as("root", "nc -w 5 worker 9000 < /tmp/blob", 60_000);
		const got = (await listen).split("\n")[0];
		check("300 kB over TCP (nc) from control to worker arrives intact", got === sum && send.endsWith("[exit 0]"), { sum, got, send });
		const listen2 = control.as("root", "nc -l -p 9001", 60_000);
		await new Promise((r) => setTimeout(r, 1500));
		await worker.as("root", "echo hello-from-worker | nc -w 5 10.88.0.11 9001", 60_000);
		check("and a line the other way, by address", (await listen2).includes("hello-from-worker"));

		const ok = await runOnNodes(nodes, names, 'echo "I am $ML_NODE of: $ML_NODES"', 60_000);
		check("a script on every node sees ML_NODE and ML_NODES, one combined result", ok.ok && ok.exitCode === 0 && ok.output === "== node control (exit 0) ==\nI am control of: control worker\n== node worker (exit 0) ==\nI am worker of: control worker\n", ok);
		const bad = await runOnNodes(nodes, names, 'echo "checking $ML_NODE"; [ "$ML_NODE" != worker ] || { echo "worker is wrong" >&2; exit 3; }', 60_000);
		check("a failing node fails the result, with its exit code", !bad.ok && bad.exitCode === 3 && /== node worker \(exit 3\) ==\nchecking worker\nworker is wrong/.test(bad.output) && /== node control \(exit 0\)/.test(bad.output), bad);
		console.log(`memory:\n${await worker.as("root", "free -m | head -2")}`);
	} finally {
		await stop();
	}
}

async function k3sCluster() {
	console.log("\n== k3s: server and one agent ==");
	const t0 = Date.now();
	const names = ["control", "worker"];
	const { lab, nodes, stop } = await boot(names, true, (i) => (i === 0 ? K3S_KERNEL_OPTIONS : K3S_AGENT_KERNEL_OPTIONS));
	try {
		console.log(`booted in ${stamp(t0)}, bun rss ${rss()}`);
		for (const n of nodes) console.log(`  ${n.name}: ${n.kernel.stats().cpus} CPUs, ${n.kernel.memoryMiB} MiB`);
		const prepared: PreparedNode[] = nodes.map((node) => ({ node }));
		const provision = await prepareVm(prepared, lab, ["k3s"], (i, text) => console.log(`  [${names[i]}] ${text} (${stamp(t0)})`));
		console.log(`provisioned in ${stamp(t0)}, bun rss ${rss()}:\n${provision?.output.split("\n").slice(-30).join("\n")}`);
		check("provisioning ok", !!provision?.ok, provision);
		if (!provision?.ok) {
			for (const n of nodes) console.log(`--- ${n.name} /var/log/k3s.log ---\n${await n.as("root", "tail -n 40 /var/log/k3s.log").catch(() => "")}`);
			return;
		}
		const [control, worker] = nodes as [Node, Node];
		const nodesOut = await control.as("user", "kubectl get nodes -o wide");
		console.log(nodesOut);
		check("kubectl as user on the server: 2 nodes Ready", (nodesOut.match(/\sReady\s/g) ?? []).length === 2, nodesOut);
		const fromAgent = await worker.as("user", "kubectl get nodes");
		check("kubectl as user on the agent works too", (fromAgent.match(/\sReady\s/g) ?? []).length === 2, fromAgent);
		check("kubectl as root on the agent works too", ((await worker.as("root", "kubectl get nodes")).match(/\sReady\s/g) ?? []).length === 2);

		const manifest = `apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec:
  replicas: 2
  selector: {matchLabels: {app: web}}
  template:
    metadata: {labels: {app: web}}
    spec:
      topologySpreadConstraints:
        - {maxSkew: 1, topologyKey: kubernetes.io/hostname, whenUnsatisfiable: DoNotSchedule, labelSelector: {matchLabels: {app: web}}}
      containers:
        - {name: nginx, image: nginx, ports: [{containerPort: 80}]}`;
		const dep = await control.as("user", `cat <<'EOF' | kubectl apply -f - && kubectl rollout status deployment/web --timeout=420s\n${manifest}\nEOF`, 480_000);
		console.log(dep);
		const pods = await control.as("user", "kubectl get pods -o wide");
		console.log(pods);
		const placed = pods.split("\n").filter((l) => l.startsWith("web-") && /\sRunning\s/.test(l));
		check("2 replicas Running, one on each node", placed.length === 2 && placed.some((l) => /\scontrol\s/.test(l)) && placed.some((l) => /\sworker\s/.test(l)), pods);
		const ipOn = (node: string) => placed.find((l) => new RegExp(`\\s${node}\\s`).test(l))?.split(/\s+/)[5];
		const [ipControl, ipWorker] = [ipOn("control"), ipOn("worker")];
		console.log(`pod IPs: control ${ipControl}, worker ${ipWorker}`);
		const probe = (name: string, on: string, ip: string | undefined) =>
			control.as("user", `kubectl run ${name} --image=busybox --restart=Never --overrides='{"spec":{"nodeName":"${on}"}}' --command -- sh -c 'wget -q -T 10 -O- http://${ip} | head -n 4' && kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/${name} --timeout=300s; kubectl logs ${name}`, 360_000);
		const a = await probe("from-control", "control", ipWorker);
		check("a pod on control reaches the nginx pod on worker (VXLAN)", /Welcome to nginx/.test(a), a);
		const b = await probe("from-worker", "worker", ipControl);
		check("a pod on worker reaches the nginx pod on control (VXLAN)", /Welcome to nginx/.test(b), b);
		console.log(`flannel: ${await control.as("root", "ip addr show flannel.1; ip route")}`);
		console.log("memory:\n" + (await control.as("root", "free -m | head -2")) + (await worker.as("root", "free -m | head -2")) + `bun rss ${rss()}`);
	} finally {
		for (const n of nodes) console.log(`--- tail of ${n.name}'s /var/log/k3s.log ---\n${await n.as("root", "tail -n 6 /var/log/k3s.log").catch(() => "")}`);
		await stop();
	}
}

try {
	if (!k3sOnly) await plainNodes();
	if (!netOnly) await k3sCluster();
} finally {
	server.stop(true);
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
