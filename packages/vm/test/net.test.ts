import { expect, test } from "bun:test";
import { inSubnet, ipv4ToNumber, LAB_INTERFACE, labGuestScript, labNodes, LabSwitch, LAB_BRIDGE, packetEnds, PacketSplitter } from "../src/web/net.ts";
import { vmNodeAddress } from "@get-ouroboros/metalearn-protocol";

// The behaviour in real VMs is checked by scripts/vm-multinode-check.ts; these are the parts that need no VM.

/** A minimal IPv4 packet (header only plus `payload` bytes). */
function packet(src: string, dst: string, payload = 8): Uint8Array {
	const p = new Uint8Array(20 + payload);
	p[0] = 0x45;
	p[2] = p.length >> 8;
	p[3] = p.length & 255;
	p.set(src.split(".").map(Number), 12);
	p.set(dst.split(".").map(Number), 16);
	p.fill(0xab, 20);
	return p;
}
const tick = () => new Promise<void>((r) => queueMicrotask(r));

test("node i is vmNodeAddress(i) and the address parses", () => {
	expect(labNodes(["a", "b", "c"]).map((n) => n.address)).toEqual(["10.88.0.11", "10.88.0.12", "10.88.0.13"]);
	expect(ipv4ToNumber("10.88.0.11")).toBe(0x0a58000b);
	expect(ipv4ToNumber("10.88.0.256")).toBeNull();
	expect(ipv4ToNumber("nope")).toBeNull();
	expect(inSubnet(ipv4ToNumber(vmNodeAddress(1))!, "10.88.0.0/24")).toBe(true);
	expect(inSubnet(ipv4ToNumber("10.88.1.1")!, "10.88.0.0/24")).toBe(false);
});

test("a packet goes to the node that owns its destination address, unchanged", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker", "db"]));
	const got: Record<string, Uint8Array[]> = { control: [], worker: [], db: [] };
	for (const n of ["control", "worker", "db"]) lab.port(n).onPacket = (ip) => got[n]!.push(ip);
	const p = packet("10.88.0.11", "10.88.0.13");
	expect(lab.port("control").send(p)).toBe(true);
	await tick();
	expect(got.db).toEqual([p]);
	expect(got.worker).toEqual([]);
	expect(got.control).toEqual([]);
	// The receiver has its own copy.
	p[20] = 0;
	expect(got.db![0]![20]).toBe(0xab);
	expect(lab.port("db").delivered).toBe(1);
});

test("unknown destinations, the sender's own address and spoofed sources are dropped", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const got: Uint8Array[] = [];
	lab.port("control").onPacket = (ip) => got.push(ip);
	lab.port("worker").onPacket = (ip) => got.push(ip);
	const control = lab.port("control");
	expect(control.send(packet("10.88.0.11", "10.88.0.99"))).toBe(false);
	expect(control.send(packet("10.88.0.11", "8.8.8.8"))).toBe(false);
	expect(control.send(packet("10.88.0.11", "10.88.0.11"))).toBe(false); // no loop back to the sender
	expect(control.send(packet("10.88.0.12", "10.88.0.12"))).toBe(false); // posing as worker
	expect(control.send(new Uint8Array(10))).toBe(false);
	expect(control.send(new Uint8Array(40))).toBe(false); // not IPv4
	await tick();
	expect(got).toEqual([]);
	expect(control.dropped).toBe(6);
});

test("a ping and its answer cross the switch without looping", async () => {
	const lab = new LabSwitch(labNodes(["control", "worker"]));
	const seen: string[] = [];
	lab.port("worker").onPacket = (ip) => {
		seen.push("worker");
		lab.port("worker").send(packet("10.88.0.12", "10.88.0.11"));
		expect(ip.length).toBe(28);
	};
	lab.port("control").onPacket = () => seen.push("control");
	lab.port("control").send(packet("10.88.0.11", "10.88.0.12"));
	await tick();
	await tick();
	expect(seen).toEqual(["worker", "control"]);
});

test("a port with no receiver drops what arrives", async () => {
	const lab = new LabSwitch(labNodes(["a", "b"]));
	lab.port("a").send(packet("10.88.0.11", "10.88.0.12"));
	await tick();
	expect(lab.port("b").dropped).toBe(1);
});

test("the lab refuses duplicate addresses, addresses outside the subnet, and unknown names", () => {
	expect(() => new LabSwitch([{ name: "a", address: "10.88.0.11" }, { name: "b", address: "10.88.0.11" }])).toThrow();
	expect(() => new LabSwitch([{ name: "a", address: "192.168.1.5" }])).toThrow();
	expect(() => new LabSwitch(labNodes(["a", "b"])).port("c")).toThrow();
});

test("packetEnds reads source and destination", () => {
	expect(packetEnds(packet("10.88.0.11", "10.88.0.12"))).toEqual({ src: ipv4ToNumber("10.88.0.11")!, dst: ipv4ToNumber("10.88.0.12")! });
	expect(packetEnds(new Uint8Array(19))).toBeNull();
});

test("the splitter cuts a stream into packets however it arrives", () => {
	const a = packet("10.88.0.11", "10.88.0.12", 10);
	const b = packet("10.88.0.12", "10.88.0.11", 100);
	const c = packet("10.88.0.11", "10.88.0.12", 0);
	const stream = new Uint8Array([...a, ...b, ...c]);
	const whole = new PacketSplitter().push(stream);
	expect(whole).toEqual([a, b, c]);
	// One byte at a time.
	const s = new PacketSplitter();
	const bytes: Uint8Array[] = [];
	for (const byte of stream) bytes.push(...s.push(new Uint8Array([byte])));
	expect(bytes).toEqual([a, b, c]);
	// A split in the middle of a header and of a payload.
	const t = new PacketSplitter();
	expect([...t.push(stream.slice(0, 2)), ...t.push(stream.slice(2, 40)), ...t.push(stream.slice(40))]).toEqual([a, b, c]);
});

test("a stream out of step is an error, not garbage packets", () => {
	expect(() => new PacketSplitter().push(new Uint8Array([0x60, 0, 0, 40, 0, 0]))).toThrow(/out of step/);
	expect(() => new PacketSplitter().push(new Uint8Array([0x45, 0, 0xff, 0xff]))).toThrow(/out of step/);
	expect(() => new PacketSplitter().push(new Uint8Array([0x45, 0, 0, 3]))).toThrow(/out of step/);
});

test("the guest script names the node, its peers and its lab address, and is valid sh", () => {
	const nodes = labNodes(["control", "worker"]);
	const script = labGuestScript(nodes[1]!, nodes);
	expect(script).toContain("hostname worker");
	expect(script).toContain("10.88.0.11 control control.lab");
	expect(script).toContain("10.88.0.12 worker worker.lab");
	expect(script).toContain(`ip addr add 10.88.0.12/24 dev ${LAB_INTERFACE}`);
	expect(script).toContain("command -v python3 >/dev/null 2>&1 || apk_main python3");
	expect(script).not.toContain("${");
	const r = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(script) });
	expect(r.stderr.toString()).toBe("");
	expect(r.exitCode).toBe(0);
});

test("the guest's bridge is valid Python that connects to the page's port", () => {
	expect(LAB_BRIDGE).toContain("s.connect((2, 1088))");
	const r = Bun.spawnSync(["python3", "-c", "import ast,sys; ast.parse(sys.stdin.read())"], { stdin: new TextEncoder().encode(LAB_BRIDGE) });
	expect(r.stderr.toString()).toBe("");
	expect(r.exitCode).toBe(0);
});
