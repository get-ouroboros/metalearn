import { expect, test } from "bun:test";
import { CRICTL_ENDPOINT, cpuShortfall, K3S_AGENT_KERNEL_OPTIONS, K3S_KERNEL_OPTIONS, K3S_PROVISION, k3sAgentKubeconfig, k3sCommand, k3sProvision, k3sWaitNodes, K3S_WRAPPER, REGISTRY_HOST } from "../src/web/k3s.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VM_K3S_AGENT_MEMORY_MIB, VM_K3S_CPUS, VM_K3S_MEMORY_MIB } from "@get-ouroboros/metalearn-protocol";

// The behaviour in a real VM is checked by scripts/vm-k3s-check.ts; these are the parts that need no VM.

test("the provisioning script is valid POSIX sh", () => {
	const r = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(K3S_PROVISION) });
	expect(r.stderr.toString()).toBe("");
	expect(r.exitCode).toBe(0);
});

test("crictl, ctr and kubectl are linked, crictl is pointed at k3s's containerd, and the k3s wrapper is installed", () => {
	expect(K3S_PROVISION).toContain("for tool in kubectl crictl ctr; do");
	expect(CRICTL_ENDPOINT).toBe("unix:///run/k3s/containerd/containerd.sock");
	expect(K3S_PROVISION).toContain(`cat > /etc/crictl.yaml <<'__ML_CRICTL__'\nruntime-endpoint: ${CRICTL_ENDPOINT}\nimage-endpoint: ${CRICTL_ENDPOINT}\n__ML_CRICTL__\n`);
	expect(K3S_PROVISION).toContain(`cat > /usr/local/bin/k3s <<'__ML_K3S__'\n${K3S_WRAPPER}__ML_K3S__\nchmod 755 /usr/local/bin/k3s\n`);
	// installed after the k3s package, before k3s starts
	expect(K3S_PROVISION.indexOf("/usr/local/bin/k3s")).toBeGreaterThan(K3S_PROVISION.indexOf("apk add --no-progress k3s\n"));
	expect(K3S_PROVISION.indexOf("/usr/local/bin/k3s")).toBeLessThan(K3S_PROVISION.indexOf("setsid k3s"));
});

test("the k3s wrapper is valid POSIX sh", () => {
	expect(K3S_WRAPPER.startsWith("#!/bin/sh\n")).toBe(true);
	const r = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(K3S_WRAPPER) });
	expect(r.stderr.toString()).toBe("");
	expect(r.exitCode).toBe(0);
});

test("the k3s wrapper sends crictl, ctr and kubectl to their links and everything else to k3s", () => {
	const dir = mkdtempSync(join(tmpdir(), "k3s-wrapper-"));
	try {
		for (const name of ["k3s", "crictl", "ctr", "kubectl"]) writeFileSync(join(dir, name), `#!/bin/sh\necho ${name} "$@"\n`, { mode: 0o755 });
		const wrapper = join(dir, "wrapper");
		writeFileSync(wrapper, K3S_WRAPPER.replaceAll("/usr/bin/", `${dir}/`), { mode: 0o755 });
		const run = (...args: string[]) => Bun.spawnSync([wrapper, ...args]).stdout.toString();
		expect(run("ctr", "-n", "k8s.io", "containers", "ls")).toBe("ctr -n k8s.io containers ls\n");
		expect(run("crictl", "ps", "-a")).toBe("crictl ps -a\n");
		expect(run("kubectl", "get", "nodes")).toBe("kubectl get nodes\n");
		expect(run("--version")).toBe("k3s --version\n");
		expect(run("server", "--flannel-backend=host-gw")).toBe("k3s server --flannel-backend=host-gw\n");
		expect(run("check-config", "a b")).toBe("k3s check-config a b\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the template leaves no `$` and brace for the string to swallow", () => {
	expect(K3S_PROVISION).not.toContain("${");
});

test("iptables is installed first, as its own step, then k3s", () => {
	const iptables = K3S_PROVISION.indexOf("apk add --no-progress iptables\n");
	const k3s = K3S_PROVISION.indexOf("apk add --no-progress k3s\n");
	expect(iptables).toBeGreaterThan(0);
	expect(k3s).toBeGreaterThan(iptables);
});

test("it checks the kernel before it downloads anything", () => {
	const check = K3S_PROVISION.indexOf("nproc");
	expect(check).toBeGreaterThan(0);
	expect(check).toBeLessThan(K3S_PROVISION.indexOf("apk add"));
	expect(K3S_PROVISION).toContain("cpuset");
	expect(K3S_PROVISION).toContain("cross-origin isolated");
});

test("containerd pulls docker.io through the plain-HTTP mirror", () => {
	expect(K3S_PROVISION).toContain("/etc/rancher/k3s/registries.yaml");
	expect(K3S_PROVISION).toContain(`- "http://${REGISTRY_HOST}"`);
	expect(K3S_PROVISION).toContain("docker.io:");
});

test("k3s starts detached and only once, and the script is idempotent in shape", () => {
	expect(K3S_PROVISION).toMatch(/setsid k3s server .*<\/dev\/null >\/var\/log\/k3s\.log 2>&1 &/);
	expect(K3S_PROVISION).toContain("--flannel-backend=host-gw");
	// A second run on a running cluster returns before installing or starting anything.
	const already = K3S_PROVISION.indexOf("already running");
	expect(already).toBeGreaterThan(0);
	expect(already).toBeLessThan(K3S_PROVISION.indexOf("apk add"));
	expect(K3S_PROVISION).toContain("mountpoint -q /var/lib/rancher/k3s ||");
});

test("a failure shows the end of the k3s log, and the learner gets a kubeconfig", () => {
	expect(K3S_PROVISION).toContain("tail -n 40 /var/log/k3s.log");
	expect(K3S_PROVISION).toContain("$home/.kube/config");
	expect(K3S_PROVISION).toContain("chown -R user:user /home/user/.kube");
});

test("a k3s VM boots the SMP kernel with its memory", () => {
	expect(K3S_KERNEL_OPTIONS).toEqual({ cpus: VM_K3S_CPUS, memoryMiB: VM_K3S_MEMORY_MIB, memoryFallbackMiB: [2560, 2048] });
});

test("fewer CPUs than asked for is explained, with the reason", () => {
	expect(cpuShortfall(VM_K3S_CPUS, undefined)).toBeUndefined();
	const notIsolated = cpuShortfall(1, { requested: VM_K3S_CPUS, reason: "not-isolated" });
	expect(notIsolated).toContain("cross-origin isolated");
	expect(notIsolated).toContain(`1 of ${VM_K3S_CPUS} CPUs`);
	expect(cpuShortfall(1, { requested: VM_K3S_CPUS, reason: "unsupported" })).toContain("unsupported");
	expect(cpuShortfall(1, undefined)).toContain("one CPU");
});

const shValid = (script: string) => {
	const r = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(script) });
	expect(r.stderr.toString()).toBe("");
	expect(r.exitCode).toBe(0);
};
const server = { role: "server", address: "10.88.0.11", token: "abc123" } as const;
const agent = { role: "agent", address: "10.88.0.12", serverAddress: "10.88.0.11", token: "abc123" } as const;

test("a single VM's script is the one for a role-less VM: host-gw, no addresses", () => {
	expect(K3S_PROVISION).toBe(k3sProvision({ role: "single" }));
	expect(k3sCommand({ role: "single" })).not.toContain("--node-ip");
});

test("the server advertises its lab address, uses vxlan on the lab interface and a fixed token", () => {
	const cmd = k3sCommand(server);
	expect(cmd).toStartWith("server ");
	expect(cmd).toContain("--flannel-backend=vxlan");
	expect(cmd).not.toContain("host-gw");
	for (const flag of ["--node-ip 10.88.0.11", "--node-external-ip 10.88.0.11", "--advertise-address 10.88.0.11", "--flannel-iface lab0", "--token abc123"]) expect(cmd).toContain(flag);
	expect(k3sProvision(server)).toMatch(/setsid k3s server .*--token abc123 .*<\/dev\/null >\/var\/log\/k3s\.log 2>&1 &/);
	shValid(k3sProvision(server));
});

test("an agent joins the server's lab address with the token, and reports once it has joined", () => {
	const cmd = k3sCommand(agent);
	expect(cmd).toStartWith("agent --server https://10.88.0.11:6443 --token abc123 ");
	expect(cmd).toContain("--node-ip 10.88.0.12");
	expect(cmd).toContain("--flannel-iface lab0");
	const script = k3sProvision(agent);
	expect(script).toContain("kubelet.kubeconfig");
	expect(script).not.toContain("get serviceaccount");
	expect(script).not.toContain("${");
	// It installs and checks the same things before it starts k3s.
	expect(script.indexOf("apk add --no-progress iptables\n")).toBeLessThan(script.indexOf("apk add --no-progress k3s\n"));
	expect(script.indexOf("nproc")).toBeLessThan(script.indexOf("apk add"));
	shValid(script);
});

test("the agent's kubeconfig points at the server's lab address, for root and the learner", () => {
	const script = k3sAgentKubeconfig("apiVersion: v1\nclusters:\n- cluster:\n    server: https://127.0.0.1:6443\n", "10.88.0.11");
	expect(script).toContain("sed -i 's|https://127.0.0.1:6443|https://10.88.0.11:6443|'");
	expect(script).toContain("$home/.kube/config");
	expect(script).toContain("chown -R user:user /home/user/.kube");
	shValid(script);
	expect(() => k3sAgentKubeconfig("x\n__ML_KUBECONFIG__\n", "10.88.0.11")).toThrow();
});

test("the cluster is done when all nodes are Ready", () => {
	const script = k3sWaitNodes(3);
	expect(script).toContain('[ "$total" -eq 3 ] && [ "$ready" -eq 3 ]');
	shValid(script);
});

test("an agent boots the SMP kernel with the agent's memory", () => {
	expect(K3S_AGENT_KERNEL_OPTIONS.cpus).toBe(VM_K3S_CPUS);
	expect(K3S_AGENT_KERNEL_OPTIONS.memoryMiB).toBe(VM_K3S_AGENT_MEMORY_MIB);
});
