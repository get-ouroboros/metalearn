import { expect, test } from "bun:test";
import type { BootProgress } from "unkernel/web";
import { createBootProgress } from "../src/web/progress.ts";

/** A download that is `percent` done of `total` bytes (20 MB unless said). */
const download = (what: "kernel" | "initrd", percent: number, total = 20_000_000, done = percent >= 100): BootProgress =>
	({ stage: "download", what, loaded: total > 0 ? (percent / 100) * total : percent, total, done }) as BootProgress;
const stage = (s: "compile" | "start"): BootProgress => ({ stage: s }) as BootProgress;
const compiled = { stage: "compiled", ms: 5, memory64: false } as BootProgress;

/** A tracker and the reports it made. */
function track(names: readonly string[] = [""]) {
	const reports: { text: string; fraction: number }[] = [];
	const progress = createBootProgress(names, (text, fraction) => reports.push({ text, fraction }));
	return { progress, reports, last: () => reports.at(-1)! };
}

test("starts at 0 with the node names on several nodes", () => {
	expect(track().reports).toEqual([{ text: "Starting the Linux VM…", fraction: 0 }]);
	expect(track(["control", "worker"]).reports).toEqual([{ text: "Starting control, worker…", fraction: 0 }]);
});

test("the unkernel's order: the bar rises during the downloads and never falls", () => {
	const { progress, reports, last } = track();
	const events: BootProgress[] = [stage("compile"), download("kernel", 0), download("initrd", 0), download("kernel", 50), download("initrd", 20), download("kernel", 100), download("initrd", 60), download("initrd", 100), compiled, stage("start")];
	for (const e of events) progress.onKernel(0, e);
	// compile, announced before the downloads, does not move the bar.
	expect(reports[1]).toEqual({ text: "Preparing the Linux kernel…", fraction: 0 });
	expect(reports.find((r) => r.text === "Downloading the Linux kernel: 10 of 20 MB (50%)…")!.fraction).toBeCloseTo(0.1, 10);
	for (let i = 1; i < reports.length; i++) expect(reports[i]!.fraction).toBeGreaterThanOrEqual(reports[i - 1]!.fraction);
	// Both downloads done: the whole download share (0.45); compiled keeps the last text; then start.
	expect(reports.at(-3)!.fraction).toBeCloseTo(0.45, 10);
	expect(reports.at(-2)).toEqual({ text: "Downloading the Linux image: 12 of 20 MB (60%)…", fraction: 0.5 });
	expect(last()).toEqual({ text: "Starting Linux…", fraction: 0.6 });
});

test("download sizes: one decimal under 10 MB, whole above", () => {
	const { progress, last } = track();
	progress.onKernel(0, download("kernel", 31, 20_000_000));
	expect(last().text).toBe("Downloading the Linux kernel: 6.2 of 20 MB (31%)…");
	progress.onKernel(0, download("kernel", 50, 13_000_000));
	expect(last().text).toBe("Downloading the Linux kernel: 6.5 of 13 MB (50%)…");
	progress.onKernel(0, download("kernel", 99.9, 10_000_000));
	expect(last().text).toBe("Downloading the Linux kernel: 10 of 10 MB (100%)…");
});

test("a download without a size, or one that goes back, does not move the bar", () => {
	const { progress, last } = track();
	progress.onKernel(0, download("kernel", 80));
	progress.onKernel(0, download("kernel", 40));
	expect(last().fraction).toBeCloseTo(0.16, 10);
	progress.onKernel(0, download("kernel", 5, 0, false));
	expect(last().fraction).toBeCloseTo(0.16, 10);
});

test("the preparing fills 0.65 to 0.95", () => {
	const { progress, last } = track();
	progress.onPrepare(0, "Preparing the Linux VM…", 0);
	expect(last()).toEqual({ text: "Preparing the Linux VM…", fraction: 0.65 });
	progress.onPrepare(0, "Installing git…", 1);
	expect(last().fraction).toBeCloseTo(0.95, 10);
});

test("several nodes: named text, the mean of each node's highest, never decreasing", () => {
	const { progress, last } = track(["a", "b"]);
	progress.onKernel(0, compiled);
	expect(last()).toEqual({ text: "a: Starting the Linux VM…", fraction: 0.25 }); // no text of its own: the node's last
	progress.onKernel(0, stage("start"));
	expect(last()).toEqual({ text: "a: Starting Linux…", fraction: 0.3 });
	progress.onKernel(1, download("kernel", 100));
	expect(last().fraction).toBeCloseTo(0.4, 10);
	// A lower report from a node changes nothing.
	progress.onKernel(0, download("kernel", 10));
	expect(last().fraction).toBeCloseTo(0.4, 10);
	progress.onPrepare(0, "Preparing the Linux VM…", 1);
	progress.onPrepare(1, "Preparing the Linux VM…", 1);
	expect(last()).toEqual({ text: "b: Preparing the Linux VM…", fraction: 0.95 });
});
