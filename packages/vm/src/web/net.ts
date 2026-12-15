// The lab network of a multi-node exercise: a virtual layer-3 switch in the page that routes IPv4 packets between the
// nodes' VMs, so the guests reach each other by address and name (ping, ssh, k3s's VXLAN).
//
// How a VM joins: unkernel's NetTunnel (a layer-3 tunnel beside the network backend, which would be the natural way) is
// something a kernel worker can't take from the page: in worker mode (`worker: true`, which the browser needs for the kernel
// and for the SMP kernel of k3s) only a Tailscale node can be the tunnel. So each guest brings its own: a TUN interface `lab0`
// that holds the node's lab address (a real interface address, so k3s's `--node-ip` and `--flannel-iface` work as on a LAN)
// and routes the lab subnet, and a small program in the guest (LAB_BRIDGE) that copies packets between `lab0` and a vsock
// connection to the page (public API: `vm.vsock.listen`). The page's end (`attachLabNode`) reads the packets of that
// connection, hands them to the LabSwitch, which delivers each to the connection of the node that owns the destination
// address. The stream is plain concatenated IPv4 packets, cut by their length fields (`PacketSplitter`).
//
// The switch itself (LabSwitch, LabPort) is pure and VM-free (packages/vm/test/net.test.ts); scripts/vm-multinode-check.ts runs it
// against real kernels under Bun, over the same vsock path.

import type { Vsock, VsockConnection } from "unkernel/web";
import { APK_MAIN_SH } from "./apk.ts";
import { VM_LAB_SUBNET, vmNodeAddress } from "@get-ouroboros/metalearn-protocol";

/** Link MTU of `lab0`: unkernel's tunnel size; leaves k3s's VXLAN (50 bytes of overhead) a Pod MTU of 1230. */
export const LAB_MTU = 1280;
/** The guest's lab interface. */
export const LAB_INTERFACE = "lab0";
/** The page's vsock port the guest's bridge connects to (each VM has its own vsock device). Unkernel's own use 1018 to 1024. */
export const LAB_VSOCK_PORT = 1088;
/** Biggest packet the switch takes from a guest (the link MTU, with room). */
const MAX_PACKET = 2048;

/** `a.b.c.d` as a 32-bit number, or null when it isn't an IPv4 address. */
export function ipv4ToNumber(address: string): number | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
	if (!m) return null;
	const parts = m.slice(1).map(Number);
	if (parts.some((p) => p > 255)) return null;
	return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

/** The destination and source of an IPv4 packet (numbers), or null when it is too short or not IPv4. */
export function packetEnds(ip: Uint8Array): { src: number; dst: number } | null {
	if (ip.length < 20 || ip[0]! >> 4 !== 4) return null;
	const at = (o: number) => ((ip[o]! << 24) | (ip[o + 1]! << 16) | (ip[o + 2]! << 8) | ip[o + 3]!) >>> 0;
	return { src: at(12), dst: at(16) };
}

/** Whether `address` (a number) lies in `cidr` ("a.b.c.d/n"). */
export function inSubnet(address: number, cidr: string): boolean {
	const [base, bits = "32"] = cidr.split("/");
	const b = ipv4ToNumber(base!);
	const n = Number(bits);
	if (b === null || !Number.isInteger(n) || n < 0 || n > 32) return false;
	const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
	return (address & mask) >>> 0 === (b & mask) >>> 0;
}

/** Cuts a byte stream of concatenated IPv4 packets into packets by their total-length fields. A header that can't be a packet
 *  (not IPv4, a length under 20 or over MAX_PACKET) means the stream is out of step: `push` then throws, and the link is closed. */
export class PacketSplitter {
	private buf: Uint8Array = new Uint8Array(0);

	push(chunk: Uint8Array): Uint8Array[] {
		if (this.buf.length) {
			const joined = new Uint8Array(this.buf.length + chunk.length);
			joined.set(this.buf);
			joined.set(chunk, this.buf.length);
			this.buf = joined;
		} else this.buf = chunk;
		const out: Uint8Array[] = [];
		let at = 0;
		while (this.buf.length - at >= 4) {
			if (this.buf[at]! >> 4 !== 4) throw new Error("the lab link is out of step (not an IPv4 packet)");
			const len = (this.buf[at + 2]! << 8) | this.buf[at + 3]!;
			if (len < 20 || len > MAX_PACKET) throw new Error(`the lab link is out of step (packet length ${len})`);
			if (this.buf.length - at < len) break;
			out.push(this.buf.slice(at, at + len));
			at += len;
		}
		this.buf = at ? this.buf.slice(at) : this.buf;
		return out;
	}
}

export interface LabNode {
	name: string;
	/** Its lab address. */
	address: string;
}

/** The lab's nodes for the names of an exercise: node i is `vmNodeAddress(i)`. */
export const labNodes = (names: readonly string[]): LabNode[] => names.map((name, i) => ({ name, address: vmNodeAddress(i) }));

/** One node's attachment to the switch. */
export class LabPort {
	readonly ipv4: number;
	/** Set by whoever carries packets to the guest: gets each packet the switch delivers to this node. */
	onPacket: ((ip: Uint8Array) => void) | null = null;
	/** Packets this node sent that went nowhere, and packets delivered to it. */
	dropped = 0;
	delivered = 0;

	constructor(
		private readonly lab: LabSwitch,
		readonly node: LabNode,
	) {
		this.ipv4 = ipv4ToNumber(node.address) ?? 0;
	}

	/** A packet from this node's guest; false when it can't go anywhere (it is dropped). */
	send(ip: Uint8Array): boolean {
		const ok = this.lab.forward(this, ip);
		if (!ok) this.dropped++;
		return ok;
	}
	/** Hands a packet to this node's guest (in a microtask: never from inside the sender's call). */
	deliver(ip: Uint8Array) {
		queueMicrotask(() => {
			if (!this.onPacket) return void this.dropped++;
			this.delivered++;
			this.onPacket(ip);
		});
	}
}

/** The switch: ports by address, packets forwarded by destination address. A packet to an unknown address, back to its sender,
 *  or from an address that isn't its port's is dropped, so nothing loops and no node can pose as another. */
export class LabSwitch {
	private readonly ports = new Map<number, LabPort>();

	constructor(
		readonly nodes: readonly LabNode[],
		readonly subnet: string = VM_LAB_SUBNET,
	) {
		for (const node of nodes) {
			const port = new LabPort(this, node);
			if (!port.ipv4 || !inSubnet(port.ipv4, subnet) || this.ports.has(port.ipv4)) throw new Error(`The lab address ${node.address} of ${node.name} is not a unique address of ${subnet}.`);
			this.ports.set(port.ipv4, port);
		}
	}

	/** The port of a node, by its name. */
	port(name: string): LabPort {
		for (const port of this.ports.values()) if (port.node.name === name) return port;
		throw new Error(`The lab has no node "${name}".`);
	}

	/** Forwards a packet from `from`; false when it can't go anywhere. */
	forward(from: LabPort, ip: Uint8Array): boolean {
		const ends = packetEnds(ip);
		if (!ends || ends.src !== from.ipv4) return false;
		const to = this.ports.get(ends.dst);
		if (!to || to === from) return false;
		// The sender's buffer is not ours: copy it.
		to.deliver(ip.slice());
		return true;
	}
}

/** Joins a VM to the switch over its vsock device: listens for the guest's bridge and pumps packets both ways until the
 *  connection ends (a restart of the bridge connects again). Returns a function that stops listening. `log` hears problems. */
export function attachLabNode(vsock: Vsock, port: LabPort, log: (message: string) => void = () => {}): () => void {
	let stopped = false;
	const listener = vsock.listen(LAB_VSOCK_PORT, (conn) => void pump(conn, port, (m) => stopped || log(m)));
	return () => {
		stopped = true;
		port.onPacket = null;
		listener.close();
	};
}

async function pump(conn: VsockConnection, port: LabPort, log: (message: string) => void) {
	const writer = conn.writable.getWriter();
	const send = (ip: Uint8Array) => void writer.write(ip).catch(() => {});
	port.onPacket = send;
	const reader = conn.readable.getReader();
	const splitter = new PacketSplitter();
	try {
		for (;;) {
			const r = await reader.read();
			if (r.done) break;
			for (const ip of splitter.push(r.value)) port.send(ip);
		}
	} catch (e) {
		log(`lab link of ${port.node.name}: ${e instanceof Error ? e.message : String(e)}`);
		conn.reset();
	}
	if (port.onPacket === send) port.onPacket = null;
}


/** The program in the guest that joins `lab0` to the page: copies each IPv4 packet read from the TUN device to the vsock
 *  connection to the page (CID 2), dropping anything else, and each packet from the connection to the device. Python is what Alpine has that can open a TUN device
 *  and a vsock socket in a few lines; it writes /run/ml-lab.ready once connected. */
export const LAB_BRIDGE = `import fcntl, os, select, socket, struct, sys
fd = os.open("/dev/net/tun", os.O_RDWR)
fcntl.ioctl(fd, 0x400454CA, struct.pack("16sH", b"${LAB_INTERFACE}", 0x1001))
s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
s.connect((2, ${LAB_VSOCK_PORT}))
open("/run/ml-lab.ready", "w").close()
buf = b""
while True:
    ready = select.select([fd, s], [], [])[0]
    if fd in ready:
        pkt = os.read(fd, 4096)
        # Only IPv4 goes on the link (the page splits the stream by IPv4 length fields): anything else is dropped here.
        if len(pkt) >= 20 and (pkt[0] >> 4) == 4:
            s.sendall(pkt)
    if s in ready:
        data = s.recv(65536)
        if not data:
            sys.exit(1)
        buf += data
        while len(buf) >= 4:
            n = (buf[2] << 8) | buf[3]
            if n < 20:
                sys.exit(1)
            if len(buf) < n:
                break
            os.write(fd, buf[:n])
            buf = buf[n:]
`;

/** The script (POSIX sh, as root) that makes a guest a lab node: its host name, /etc/hosts entries, the bridge, and `lab0`
 *  holding its lab address with the subnet routed through it (the bridge creates the device, which lives as long as it runs). Needs the package mirror (python3, installed from main unless prepareVm already did). Idempotent. */
export function labGuestScript(self: LabNode, nodes: readonly LabNode[], subnet: string = VM_LAB_SUBNET): string {
	const bits = subnet.split("/")[1] ?? "24";
	return `set -e
${APK_MAIN_SH}hostname ${self.name}
echo ${self.name} > /etc/hostname
sed -i '/# metalearn lab$/d' /etc/hosts
cat >> /etc/hosts <<'__ML_HOSTS__'
${nodes.map((n) => `${n.address} ${n.name} ${n.name}.lab # metalearn lab`).join("\n")}
__ML_HOSTS__
if [ ! -e /run/ml-lab.ready ]; then
	command -v python3 >/dev/null 2>&1 || apk_main python3
	cat > /usr/local/bin/ml-lab-bridge <<'__ML_BRIDGE__'
${LAB_BRIDGE}__ML_BRIDGE__
	setsid python3 /usr/local/bin/ml-lab-bridge </dev/null >/var/log/ml-lab.log 2>&1 &
	i=0
	until [ -e /run/ml-lab.ready ]; do
		i=$((i + 1))
		if [ "$i" -gt 150 ]; then echo "lab: the network bridge did not start" >&2; cat /var/log/ml-lab.log >&2; exit 1; fi
		sleep 0.2
	done
	ip link set ${LAB_INTERFACE} mtu ${LAB_MTU} up
	ip addr add ${self.address}/${bits} dev ${LAB_INTERFACE}
fi
echo "lab: ${self.name} is ${self.address}"
`;
}
