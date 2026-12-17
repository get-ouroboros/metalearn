// The "k3s" feature of "vm" terminal exercises: the script the page runs once per VM boot, as root, before the tutor's setup.
// POSIX sh (busybox ash), idempotent. It checks that the kernel can run Kubernetes (unkernel's SMP kernel: cpusets, memory
// cgroups; it needs a cross-origin isolated page), installs iptables (so k3s's iptables uses nf_tables: the kernel has no
// legacy tables, and k3s's bundled iptables picks legacy mode on Alpine) and k3s, points containerd's docker.io mirror at the
// page's registry route (plain HTTP to registry-1.docker.io, which the page answers from the server's allowlist), starts
// `k3s server` detached and waits for a Ready node. Keep `$` followed by a brace out of this file: it is a template string.
//
// A multi-node exercise (ExercisePayload.vmNodes) runs one k3s cluster over the lab network (packages/vm/src/web/net.ts): the first node as
// the server and the others as agents. Flannel's vxlan backend carries the pods' traffic between the nodes (host-gw needs
// the nodes on one layer-2 segment, which the layer-3 lab network is not); every k3s component advertises the node's lab
// address on the lab interface, and a fixed token (made by the page per cluster) lets the agents join. The agents start only
// once the server is Ready (packages/vm/src/web/vm.ts orders it), and the cluster is done when `kubectl get nodes` shows all nodes Ready.

import { VM_K3S_AGENT_MEMORY_MIB, VM_K3S_CPUS, VM_K3S_MEMORY_MIB, VM_REGISTRY_IMAGES } from "@get-ouroboros/metalearn-protocol";
import { LAB_INTERFACE } from "./net.ts";
import { ML_STEP_SH } from "./steps.ts";

/** The host name containerd asks for images: the page routes it to the server's registry proxy (packages/vm/src/web/vm.ts). */
export const REGISTRY_HOST = "registry-1.docker.io";

/** The kernel options of a VM with the "k3s" feature: unkernel's SMP kernel (more than one CPU) and memory for the cluster,
 *  asking smaller sizes when the browser can't allocate it. */
export const K3S_KERNEL_OPTIONS = { cpus: VM_K3S_CPUS, memoryMiB: VM_K3S_MEMORY_MIB, memoryFallbackMiB: [2560, 2048] };
/** The kernel options of a k3s agent node: the SMP kernel too, with VM_K3S_AGENT_MEMORY_MIB (an agent needs no control plane). */
export const K3S_AGENT_KERNEL_OPTIONS = { cpus: VM_K3S_CPUS, memoryMiB: VM_K3S_AGENT_MEMORY_MIB, memoryFallbackMiB: [1536, 1024] };

/** The sentence for a k3s VM that got fewer CPUs than it asked for (`reason` is unkernel's `stats().cpuLimit.reason`), or
 *  undefined when it got them all. It reaches the tutor in the setup output. */
export function cpuShortfall(cpus: number, cpuLimit: { requested: number; reason: string } | undefined): string | undefined {
	if (cpus >= VM_K3S_CPUS) return undefined;
	const why =
		cpuLimit?.reason === "not-isolated" ? "this page isn't cross-origin isolated, which the browser needs to run more than one CPU"
		: cpuLimit?.reason === "not-worker" ? "the VM does not run in a worker"
		: cpuLimit?.reason ? `the browser can't start more CPUs (${cpuLimit.reason})`
		: "the VM booted with one CPU";
	return `Kubernetes (k3s) needs the multi-CPU Linux VM, which this page can't run: ${why}. The VM got ${cpus} of ${VM_K3S_CPUS} CPUs.`;
}

/** The MiB of free space on / and of available memory the whole k3s install needs, checked before it starts. Measured in a
 *  2048 MiB VM: / is an overlay on a tmpfs of half the RAM (about 996 MB, so its pages are RAM too), the 26 packages take
 *  about 347 MB (/usr/bin/k3s alone is 208 MB; `apk info -s k3s` says 198 MiB), and the install succeeds with about 650 MB
 *  left. An agent falling back to 1024 MiB has about 500 MiB on /, which is enough. */
export const K3S_INSTALL_MIB = 400;
/** The MiB a failed `apk add` must still leave for a retry to be worth it: what is left to install after the dependencies is
 *  mostly /usr/bin/k3s (208 MB), so less than this is a capacity failure, more is likely an interrupted download. */
export const K3S_RETRY_MIB = 250;

/** Shell for the install's capacity check and `ml_apk_add PERCENT PACKAGE`: needs `fail` and `ml_step` from the script. The
 *  check runs first, so a VM too small for k3s says so at once (and the tutor learns that a retry is pointless). apk streams
 *  the download into the extraction, so an interrupted download shows up as "failed to extract ...: I/O error"; a capacity
 *  problem shows up the same way. After a failure the helper measures again: too little room means capacity, otherwise it
 *  retries once (the server's cache serves a fresh, full copy) and then fails with a message that says a retry may work. */
export const K3S_APK_SH = `ml_room() {
	NEED_MIB=$1
	FREE_MIB=$(df -Pm / | awk 'NR==2 {print $4}') || FREE_MIB=
	MEM_MIB=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo) || MEM_MIB=
	[ -n "$FREE_MIB" ] || FREE_MIB=999999
	[ -n "$MEM_MIB" ] || MEM_MIB=999999
	[ "$FREE_MIB" -ge "$NEED_MIB" ] && [ "$MEM_MIB" -ge "$NEED_MIB" ]
}
ml_capacity_fail() {
	fail "not enough room (capacity): $1the VM has $FREE_MIB MiB free on / and $MEM_MIB MiB of memory available; installing k3s needs about $NEED_MIB MiB more. Retrying k3s will not help."
}
ml_apk_add() {
	pct=$1
	shift
	if apk add --no-progress "$@"; then return 0; fi
	ml_room ${K3S_RETRY_MIB} || ml_capacity_fail "installing $* failed: "
	echo "k3s: installing $* failed (likely an interrupted download); retrying once…" >&2
	ml_step "$pct" "Retrying the Kubernetes download…"
	if apk add --no-progress "$@"; then return 0; fi
	ml_room ${K3S_RETRY_MIB} || ml_capacity_fail "installing $* failed: "
	fail "installing $* failed twice, with $FREE_MIB MiB free (not a capacity problem; likely the package download was interrupted). Retrying the exercise once may work; if it fails again, use a non-k3s exercise."
}
`;

/** What k3s writes to the learner's and root's kubeconfig: the file k3s makes itself. */
const K3S_KUBECONFIG = "/etc/rancher/k3s/k3s.yaml";

/** How long the script waits for the node and its first pods before it gives up and shows the k3s log. */
const K3S_READY_TIMEOUT_S = 420;
/** How long an agent waits to join the server, and the cluster to show all its nodes Ready. */
const K3S_JOIN_TIMEOUT_S = 300;

/** /usr/local/bin/k3s, ahead of Alpine's /usr/bin/k3s in PATH: that build has no crictl, ctr and kubectl subcommands, so this
 *  sends `k3s crictl`, `k3s ctr` and `k3s kubectl` to the links of those names, and everything else to k3s. */
export const K3S_WRAPPER = `#!/bin/sh
case "$1" in
crictl|ctr|kubectl) tool=$1; shift; exec "/usr/bin/$tool" "$@" ;;
esac
exec /usr/bin/k3s "$@"
`;

/** crictl's config: k3s's containerd, so crictl does not try (and warn about) its five default sockets. */
export const CRICTL_ENDPOINT = "unix:///run/k3s/containerd/containerd.sock";

/** Which part of a cluster a VM is. A single VM is its own cluster (flannel host-gw, the address k3s picks). */
export type K3sRole = { role: "single" } | { role: "server"; address: string; token: string } | { role: "agent"; address: string; serverAddress: string; token: string };

/** The k3s command line of a role (after `k3s`). */
export function k3sCommand(r: K3sRole): string {
	const disable = "--disable=traefik,servicelb,metrics-server,local-storage";
	switch (r.role) {
		case "single":
			return `server --flannel-backend=host-gw ${disable} --write-kubeconfig-mode 644`;
		case "server":
			return `server --flannel-backend=vxlan --flannel-iface ${LAB_INTERFACE} --node-ip ${r.address} --node-external-ip ${r.address} --advertise-address ${r.address} --tls-san ${r.address} --token ${r.token} ${disable} --write-kubeconfig-mode 644`;
		case "agent":
			return `agent --server https://${r.serverAddress}:6443 --token ${r.token} --node-ip ${r.address} --node-external-ip ${r.address} --flannel-iface ${LAB_INTERFACE}`;
	}
}

/** Run as root once per boot, before the tutor's setup. Prints a one-line summary at the end; on failure it says why and,
 *  when k3s ran, shows the end of /var/log/k3s.log. It reports its steps (see steps.ts): the waits, the longest part, move the
 *  bar from 50 to 90 as the seconds pass. `role` defaults to a single VM. */
export function k3sProvision(r: K3sRole = { role: "single" }): string {
	const agent = r.role === "agent";
	const readyCheck = agent ? `[ -s /var/lib/rancher/k3s/agent/kubelet.kubeconfig ]` : `$KUBECTL get nodes --no-headers 2>/dev/null | grep -qw Ready`;
	return `set -e
${ML_STEP_SH}START=$(date +%s)
fail() {
	echo "k3s: $*" >&2
	if [ -s /var/log/k3s.log ]; then
		echo "--- end of /var/log/k3s.log ---" >&2
		tail -n 40 /var/log/k3s.log >&2
	fi
	exit 1
}
KUBECTL="kubectl --kubeconfig ${K3S_KUBECONFIG}"

# 1. Can this kernel do it? Kubernetes needs several CPUs and the cpuset cgroup controller, which only unkernel's SMP kernel
# has, and the browser runs that only on a cross-origin isolated page.
ml_step 2 "Checking that this VM can run Kubernetes…"
if [ "$(nproc)" -lt 2 ]; then
	fail "Kubernetes needs the multi-CPU Linux VM, which this page can't run (it isn't cross-origin isolated, so the VM got $(nproc) CPU)."
fi
if ! mountpoint -q /sys/fs/cgroup; then mount -t cgroup2 none /sys/fs/cgroup || fail "cannot mount the cgroup2 filesystem"; fi
grep -qw cpuset /sys/fs/cgroup/cgroup.controllers || fail "this Linux kernel has no cpuset cgroup controller, so Kubernetes can't run (it needs the multi-CPU Linux VM, which this page can't run)."

# A second run on a provisioned VM: k3s is up, so only report.
if [ -s /run/ml-k3s.pid ] && kill -0 "$(cat /run/ml-k3s.pid)" 2>/dev/null && ${readyCheck}; then
	echo "k3s $(k3s --version | head -n 1 | cut -d' ' -f3) is already running${agent ? "; joined the cluster" : "; node Ready"}"
	exit 0
fi

# 2. Room for the install (K3S_INSTALL_MIB), then iptables first, as its own step: with it, k3s's iptables is the nf_tables one this kernel can use.
${K3S_APK_SH}# Skipped when k3s is already installed (a second run whose k3s is not up): apk then has nothing to add.
[ -x /usr/bin/k3s ] || ml_room ${K3S_INSTALL_MIB} || ml_capacity_fail ""
ml_step 8 "Installing iptables…"
ml_apk_add 8 iptables
ml_step 15 "Downloading Kubernetes (k3s)…"
ml_apk_add 15 k3s
for tool in kubectl crictl ctr; do command -v $tool >/dev/null 2>&1 || ln -s /usr/bin/k3s /usr/bin/$tool; done
# Alpine's k3s has no crictl, ctr and kubectl subcommands (\`k3s ctr\` says "No help topic"), but its links of those names work: this
# wrapper, ahead of /usr/bin in PATH (sudo's too), sends \`k3s crictl\`, \`k3s ctr\` and \`k3s kubectl\` to them.
cat > /usr/local/bin/k3s <<'__ML_K3S__'
${K3S_WRAPPER}__ML_K3S__
chmod 755 /usr/local/bin/k3s
# crictl reads its endpoint from /etc/crictl.yaml; without it, it tries five default sockets and warns (or errors) about each.
cat > /etc/crictl.yaml <<'__ML_CRICTL__'
runtime-endpoint: ${CRICTL_ENDPOINT}
image-endpoint: ${CRICTL_ENDPOINT}
__ML_CRICTL__

# 3. Images come from docker.io through the page's registry route: plain HTTP to ${REGISTRY_HOST}, nothing else. Pods in this VM
# can run only ${VM_REGISTRY_IMAGES.map((i) => i.replace(/^library\//, "")).join(", ")}.
ml_step 40 "Setting up the image registry mirror…"
mkdir -p /etc/rancher/k3s
cat > /etc/rancher/k3s/registries.yaml <<'__REGISTRIES__'
mirrors:
  docker.io:
    endpoint:
      - "http://${REGISTRY_HOST}"
__REGISTRIES__

# 4. The data directory lives on tmpfs: containerd's overlayfs snapshots can't sit on the VM's own overlay root.
mkdir -p /var/lib/rancher/k3s /var/log
mountpoint -q /var/lib/rancher/k3s || mount -t tmpfs -o size=1536m tmpfs /var/lib/rancher/k3s

# 5. Start k3s detached, once.
ml_step 45 "Starting Kubernetes (k3s)…"
if ! { [ -s /run/ml-k3s.pid ] && kill -0 "$(cat /run/ml-k3s.pid)" 2>/dev/null; }; then
	: > /var/log/k3s.log
	PATH="$PATH:/usr/libexec/cni" setsid k3s ${k3sCommand(r)} </dev/null >/var/log/k3s.log 2>&1 &
	echo $! > /run/ml-k3s.pid
fi
${agent ? agentWait(r.serverAddress) : serverWait()}`;
}

/** Steps 6 and 7 of a single VM or a cluster's server: wait for a Ready node and the default service account (pods can't be
 *  made before it exists), then kubectl for root and the learner, and CoreDNS. */
const serverWait = () => `
# 6. Wait for a Ready node and the default service account (pods can't be made before it exists).
i=0
until $KUBECTL get nodes --no-headers 2>/dev/null | grep -qw Ready && $KUBECTL get serviceaccount default -n default >/dev/null 2>&1; do
	kill -0 "$(cat /run/ml-k3s.pid)" 2>/dev/null || fail "k3s stopped before the node was ready."
	ml_step $((50 + i * 40 / ${K3S_READY_TIMEOUT_S})) "Waiting for the Kubernetes node to be Ready ($i s)…"
	i=$((i + 5))
	[ "$i" -le ${K3S_READY_TIMEOUT_S} ] || fail "the Kubernetes node was not ready after ${K3S_READY_TIMEOUT_S} s."
	sleep 5
done

# 7. kubectl for root and for the learner.
ml_step 92 "Setting up kubectl…"
for home in /root /home/user; do
	mkdir -p "$home/.kube"
	cp ${K3S_KUBECONFIG} "$home/.kube/config"
	chmod 600 "$home/.kube/config"
done
chown -R user:user /home/user/.kube

# CoreDNS gives pods names for services: wait a little for it, but its state is only reported.
ml_step 95 "Waiting for CoreDNS…"
j=0
until $KUBECTL -n kube-system get pods -l k8s-app=kube-dns --no-headers 2>/dev/null | grep -qw Running || [ "$j" -ge 120 ]; do
	sleep 5
	j=$((j + 5))
done
DNS=$($KUBECTL -n kube-system get pods -l k8s-app=kube-dns --no-headers 2>/dev/null | head -n 1 | tr -s ' ' | cut -d' ' -f3)
[ -n "$DNS" ] || DNS="not started"
echo "k3s $(k3s --version | head -n 1 | cut -d' ' -f3): node Ready after $(( $(date +%s) - START )) s, CoreDNS $DNS; kubectl works for root and user"
`;

/** Step 6 of an agent: wait until it has joined the server (its kubelet has credentials; the server's own view, a Ready node,
 *  is checked by k3sWaitNodes once every agent is up). */
const agentWait = (serverAddress: string) => `
# 6. Wait until the agent has joined the server at ${serverAddress}.
i=0
until [ -s /var/lib/rancher/k3s/agent/kubelet.kubeconfig ]; do
	kill -0 "$(cat /run/ml-k3s.pid)" 2>/dev/null || fail "k3s agent stopped before it joined the server."
	ml_step $((50 + i * 45 / ${K3S_JOIN_TIMEOUT_S})) "Joining the Kubernetes cluster ($i s)…"
	i=$((i + 5))
	[ "$i" -le ${K3S_JOIN_TIMEOUT_S} ] || fail "the agent had not joined the server at ${serverAddress} after ${K3S_JOIN_TIMEOUT_S} s."
	sleep 5
done
echo "k3s $(k3s --version | head -n 1 | cut -d' ' -f3): agent joined the server at ${serverAddress} after $(( $(date +%s) - START )) s"
`;

/** The script of a single VM (a VM with the "k3s" feature and no other nodes). */
export const K3S_PROVISION = k3sProvision();

/** Run on a cluster's agent once the server is up: gives root and the learner a kubeconfig that reaches the server over the lab
 *  network (the server's own file says 127.0.0.1). `kubeconfig` is the server's /etc/rancher/k3s/k3s.yaml. */
export function k3sAgentKubeconfig(kubeconfig: string, serverAddress: string): string {
	if (kubeconfig.includes("__ML_KUBECONFIG__")) throw new Error("the kubeconfig contains the script's end marker");
	return `set -e
mkdir -p /etc/rancher/k3s
cat > ${K3S_KUBECONFIG} <<'__ML_KUBECONFIG__'
${kubeconfig.replace(/\n*$/, "\n")}__ML_KUBECONFIG__
sed -i 's|https://127.0.0.1:6443|https://${serverAddress}:6443|' ${K3S_KUBECONFIG}
for home in /root /home/user; do
	mkdir -p "$home/.kube"
	cp ${K3S_KUBECONFIG} "$home/.kube/config"
	chmod 600 "$home/.kube/config"
done
chown -R user:user /home/user/.kube
echo "kubectl works for root and user (server ${serverAddress})"
`;
}

/** Run on a cluster's server after the agents joined: waits until `kubectl get nodes` shows `count` nodes, all Ready. */
export function k3sWaitNodes(count: number): string {
	return `${ML_STEP_SH}KUBECTL="kubectl --kubeconfig ${K3S_KUBECONFIG}"
i=0
while :; do
	total=$($KUBECTL get nodes --no-headers 2>/dev/null | grep -c . || true)
	ready=$($KUBECTL get nodes --no-headers 2>/dev/null | grep -cw Ready || true)
	[ "$total" -eq ${count} ] && [ "$ready" -eq ${count} ] && break
	ml_step $((i * 100 / ${K3S_JOIN_TIMEOUT_S})) "Waiting for every node to be Ready ($i s)…"
	i=$((i + 5))
	if [ "$i" -gt ${K3S_JOIN_TIMEOUT_S} ]; then
		echo "k3s: the cluster did not have ${count} Ready nodes after ${K3S_JOIN_TIMEOUT_S} s:" >&2
		$KUBECTL get nodes >&2 || true
		tail -n 20 /var/log/k3s.log >&2 || true
		exit 1
	fi
	sleep 5
done
echo "all ${count} nodes Ready:"
$KUBECTL get nodes
`;
}
