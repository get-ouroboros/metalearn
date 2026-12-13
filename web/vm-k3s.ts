// The "k3s" feature of "vm" terminal exercises: the script the page runs once per VM boot, as root, before the tutor's setup.
// POSIX sh (busybox ash), idempotent. It checks that the kernel can run Kubernetes (unkernel's SMP kernel: cpusets, memory
// cgroups; it needs a cross-origin isolated page), installs iptables (so k3s's iptables uses nf_tables: the kernel has no
// legacy tables, and k3s's bundled iptables picks legacy mode on Alpine) and k3s, points containerd's docker.io mirror at the
// page's registry route (plain HTTP to registry-1.docker.io, which the page answers from the server's allowlist), starts
// `k3s server` detached and waits for a Ready node. Keep `$` followed by a brace out of this file: it is a template string.

import { VM_K3S_CPUS, VM_K3S_MEMORY_MIB, VM_REGISTRY_IMAGES } from "../src/types.ts";

/** The host name containerd asks for images: the page routes it to the server's registry proxy (web/vm.ts). */
export const REGISTRY_HOST = "registry-1.docker.io";

/** The kernel options of a VM with the "k3s" feature: unkernel's SMP kernel (more than one CPU) and memory for the cluster,
 *  asking smaller sizes when the browser can't allocate it. */
export const K3S_KERNEL_OPTIONS = { cpus: VM_K3S_CPUS, memoryMiB: VM_K3S_MEMORY_MIB, memoryFallbackMiB: [2560, 2048] };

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

/** What k3s writes to the learner's and root's kubeconfig: the file k3s makes itself. */
const K3S_KUBECONFIG = "/etc/rancher/k3s/k3s.yaml";

/** How long the script waits for the node and its first pods before it gives up and shows the k3s log. */
const K3S_READY_TIMEOUT_S = 420;

/** Run as root once per boot, before the tutor's setup. Prints a one-line summary at the end; on failure it says why and,
 *  when k3s ran, shows the end of /var/log/k3s.log. */
export const K3S_PROVISION = `set -e
START=$(date +%s)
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
if [ "$(nproc)" -lt 2 ]; then
	fail "Kubernetes needs the multi-CPU Linux VM, which this page can't run (it isn't cross-origin isolated, so the VM got $(nproc) CPU)."
fi
if ! mountpoint -q /sys/fs/cgroup; then mount -t cgroup2 none /sys/fs/cgroup || fail "cannot mount the cgroup2 filesystem"; fi
grep -qw cpuset /sys/fs/cgroup/cgroup.controllers || fail "this Linux kernel has no cpuset cgroup controller, so Kubernetes can't run (it needs the multi-CPU Linux VM, which this page can't run)."

# A second run on a provisioned VM: k3s is up, so only report.
if [ -s /run/ml-k3s.pid ] && kill -0 "$(cat /run/ml-k3s.pid)" 2>/dev/null && $KUBECTL get nodes --no-headers 2>/dev/null | grep -qw Ready; then
	echo "k3s $(k3s --version | head -n 1 | cut -d' ' -f3) is already running; node Ready"
	exit 0
fi

# 2. iptables first, as its own step: with it, k3s's iptables is the nf_tables one this kernel can use.
apk add --no-progress iptables
apk add --no-progress k3s
command -v kubectl >/dev/null 2>&1 || ln -s /usr/bin/k3s /usr/bin/kubectl

# 3. Images come from docker.io through the page's registry route: plain HTTP to ${REGISTRY_HOST}, nothing else. Pods in this VM
# can run only ${VM_REGISTRY_IMAGES.map((i) => i.replace(/^library\//, "")).join(", ")}.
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
if ! { [ -s /run/ml-k3s.pid ] && kill -0 "$(cat /run/ml-k3s.pid)" 2>/dev/null; }; then
	: > /var/log/k3s.log
	PATH="$PATH:/usr/libexec/cni" setsid k3s server --flannel-backend=host-gw --disable=traefik,servicelb,metrics-server,local-storage --write-kubeconfig-mode 644 </dev/null >/var/log/k3s.log 2>&1 &
	echo $! > /run/ml-k3s.pid
fi

# 6. Wait for a Ready node and the default service account (pods can't be made before it exists).
i=0
until $KUBECTL get nodes --no-headers 2>/dev/null | grep -qw Ready && $KUBECTL get serviceaccount default -n default >/dev/null 2>&1; do
	kill -0 "$(cat /run/ml-k3s.pid)" 2>/dev/null || fail "k3s stopped before the node was ready."
	i=$((i + 5))
	[ "$i" -le ${K3S_READY_TIMEOUT_S} ] || fail "the Kubernetes node was not ready after ${K3S_READY_TIMEOUT_S} s."
	sleep 5
done

# 7. kubectl for root and for the learner.
for home in /root /home/user; do
	mkdir -p "$home/.kube"
	cp ${K3S_KUBECONFIG} "$home/.kube/config"
	chmod 600 "$home/.kube/config"
done
chown -R user:user /home/user/.kube

# CoreDNS gives pods names for services: wait a little for it, but its state is only reported.
j=0
until $KUBECTL -n kube-system get pods -l k8s-app=kube-dns --no-headers 2>/dev/null | grep -qw Running || [ "$j" -ge 120 ]; do
	sleep 5
	j=$((j + 5))
done
DNS=$($KUBECTL -n kube-system get pods -l k8s-app=kube-dns --no-headers 2>/dev/null | head -n 1 | tr -s ' ' | cut -d' ' -f3)
[ -n "$DNS" ] || DNS="not started"
echo "k3s $(k3s --version | head -n 1 | cut -d' ' -f3): node Ready after $(( $(date +%s) - START )) s, CoreDNS $DNS; kubectl works for root and user"
`;
