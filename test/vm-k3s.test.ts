import { expect, test } from "bun:test";
import { cpuShortfall, K3S_KERNEL_OPTIONS, K3S_PROVISION, REGISTRY_HOST } from "../web/vm-k3s.ts";
import { VM_K3S_CPUS, VM_K3S_MEMORY_MIB } from "../src/types.ts";

// The behaviour in a real VM is checked by scripts/vm-k3s-check.ts; these are the parts that need no VM.

test("the provisioning script is valid POSIX sh", () => {
	const r = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(K3S_PROVISION) });
	expect(r.stderr.toString()).toBe("");
	expect(r.exitCode).toBe(0);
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
