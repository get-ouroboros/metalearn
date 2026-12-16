// Checks the "k3s" VM feature for real: boots Alpine under Bun on unkernel's SMP kernel (2 CPUs, 3 GiB), gives the guest the
// page's network (fetchRoutes for the Alpine mirror and Docker Hub, answered by a local server running packages/vm/src/server.ts's
// vmHandler: the same routes packages/vm/src/web/vm.ts sets up in the browser), runs packages/vm/src/web/k3s.ts's provisioning as root, then uses
// kubectl as `user`: the node, a pod from an allowlisted image, a ClusterIP service reached by its DNS name from another
// pod, a NodePort reached from the VM, an image outside the allowlist, and a second provisioning run. Not part of `bun test`
// (it downloads the image, about 110 MB of packages and the images, and takes several minutes).
//   bun scripts/vm-k3s-check.ts

import { createKernel, fetchDistro, fetchRoutes } from "unkernel/node";
import { vmHandler } from "@get-ouroboros/metalearn-vm/server";
import { VM_K3S_CPUS, VM_K3S_MEMORY_MIB } from "@get-ouroboros/metalearn-protocol";
import { apkRouteBase, registryRouteBase } from "@get-ouroboros/metalearn-vm/urls";
import { K3S_PROVISION, REGISTRY_HOST } from "@get-ouroboros/metalearn-vm/web/k3s";

const handler = vmHandler();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { return (await handler(req, new URL(req.url))) ?? new Response("not found", { status: 404 }); } });
const origin = `http://127.0.0.1:${server.port}`;
const net = fetchRoutes(undefined, { "dl-cdn.alpinelinux.org": apkRouteBase(origin, null), [REGISTRY_HOST]: registryRouteBase(origin, null) }, { log: (m) => console.log(m) });
const vm = await createKernel({ distro: await fetchDistro("alpine"), net, memoryMiB: VM_K3S_MEMORY_MIB, cpus: VM_K3S_CPUS });
let failures = 0;

async function sh(user: "root" | "user", script: string, timeoutMs = 300_000): Promise<string> {
	const r = await vm.exec("sh", ["-c", `exec 2>&1\n${script}`], { user, cwd: "/home/user", signal: AbortSignal.timeout(timeoutMs), maxBuffer: 8 * 1024 * 1024 });
	return `${r.stdout}[exit ${r.exitCode}]`;
}
async function expectOut(label: string, user: "root" | "user", script: string, want: RegExp | string, timeoutMs?: number) {
	const out = await sh(user, script, timeoutMs);
	const ok = typeof want === "string" ? out.includes(want) : want.test(out);
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : `\n  wanted ${want}\n  got: ${out}`}`);
}

try {
	console.log(`CPUs ${vm.stats().cpus}${vm.stats().cpuLimit ? ` (limit: ${JSON.stringify(vm.stats().cpuLimit)})` : ""}`);
	// What the page does before provisioning (PREPARE_APK in packages/vm/src/web/vm.ts).
	await sh("root", "sed -i 's|^https://|http://|' /etc/apk/repositories; main=$(grep '/main$' /etc/apk/repositories | head -n 1); echo \"${main%/main}/community\" >> /etc/apk/repositories");
	const t0 = Date.now();
	const first = await sh("root", K3S_PROVISION, 600_000);
	console.log(`provision (${Math.round((Date.now() - t0) / 1000)} s):\n${first.split("\n").slice(-25).join("\n")}`);
	if (!/node Ready after/.test(first)) failures++;
	const t1 = Date.now();
	const again = await sh("root", K3S_PROVISION, 120_000);
	const quick = Date.now() - t1 < 20_000;
	if (!quick || !/already running/.test(again)) failures++;
	console.log(`${quick && /already running/.test(again) ? "PASS" : "FAIL"} second provision is a quick success (${Math.round((Date.now() - t1) / 1000)} s): ${again.trim()}`);

	await expectOut("kubectl as user: node Ready", "user", "kubectl get nodes", /\sReady\s/);
	await expectOut("kubectl as root: node Ready", "root", "kubectl get nodes", /\sReady\s/);
	await expectOut("kubeconfig owned by user, mode 600", "root", "stat -c '%U %a' /home/user/.kube/config", "user 600");
	await expectOut("CoreDNS running", "user", "kubectl -n kube-system get pods", /coredns\S*\s+1\/1\s+Running/);
	await expectOut("sudo crictl ps shows CoreDNS, without endpoint warnings", "user", "sudo crictl ps", /^CONTAINER[^\n]*\n[\s\S]*coredns/);
	await expectOut("sudo k3s crictl images", "user", "sudo k3s crictl images", /^IMAGE[^\n]*\n[\s\S]*coredns/);
	await expectOut("sudo k3s ctr lists the containers", "user", "sudo k3s ctr -n k8s.io containers ls", /mirrored-coredns/);
	await expectOut("sudo ctr lists the containers", "user", "sudo ctr -n k8s.io containers ls", /mirrored-coredns/);
	await expectOut("k3s still runs its own commands", "user", "k3s --version && k3s kubectl get nodes", /\sReady\s/);

	await expectOut("run nginx", "user", "kubectl run web --image=nginx --port=80 && kubectl wait --for=condition=Ready pod/web --timeout=240s", "pod/web condition met", 300_000);
	await expectOut("expose as ClusterIP and reach it by DNS name from a busybox pod", "user", "kubectl expose pod web --port=80 && kubectl run probe --image=busybox --restart=Never --command -- sh -c 'sleep 3; wget -q -O- http://web.default.svc.cluster.local | head -n 4' && kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/probe --timeout=240s && kubectl logs probe", /Welcome to nginx/, 300_000);
	await expectOut("NodePort reachable from the VM", "user", "kubectl expose pod web --type=NodePort --name=web-np --port=80 >/dev/null; P=$(kubectl get svc web-np -o jsonpath='{.spec.ports[0].nodePort}'); sleep 3; wget -q -O- -T 10 http://127.0.0.1:$P | head -n 4", /Welcome to nginx/);
	await expectOut("an image outside the allowlist fails to pull", "user", "kubectl run nope --image=postgres && sleep 45; kubectl get pod nope", /ErrImagePull|ImagePullBackOff/, 120_000);
	console.log("memory:\n" + (await sh("root", "free -m; ps -o rss,comm | sort -rn | head -5")));
} finally {
	console.log("--- tail of /var/log/k3s.log ---\n" + (await sh("root", "tail -n 15 /var/log/k3s.log").catch(() => "")));
	await vm.stop();
	server.stop(true);
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
