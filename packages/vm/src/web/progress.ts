// The boot's progress as text and a fraction (0..1) of the whole boot. Pure: no unkernel at runtime, so it can be tested.
import type { BootProgress } from "unkernel/web";

/** What share of the whole boot (0..1) each stage fills. The kernel's and the image's downloads run in parallel (the kernel's
 *  compile may be announced before them, when it streams on the main thread), so each fills its own share. */
const WEIGHTS = {
	kernelDownload: 0.2,
	imageDownload: 0.25,
	compiled: 0.5,
	start: 0.6,
	/** Where the preparing of the VM (prepareVm's own 0..1) starts and ends in the boot. */
	prepareFrom: 0.65,
	prepareTo: 0.95,
};

/** A size in megabytes: one decimal under 10 MB ("6.2"), else whole ("13"). */
function megabytes(bytes: number): string {
	const tenths = Math.round(bytes / 100_000);
	return tenths < 100 ? (tenths / 10).toFixed(1) : String(Math.round(tenths / 10));
}

/** Plain-language text for a kernel boot event. */
function describe(p: BootProgress): string | undefined {
	switch (p.stage) {
		case "download":
			return p.total > 0 && !p.done
				? `Downloading the Linux ${p.what === "kernel" ? "kernel" : "image"}: ${megabytes(p.loaded)} of ${megabytes(p.total)} MB (${Math.round((p.loaded / p.total) * 100)}%)…`
				: undefined;
		case "compile":
			return "Preparing the Linux kernel…";
		case "start":
			return "Starting Linux…";
		default:
			return undefined;
	}
}

export interface BootProgressTracker {
	/** A kernel boot event of node `node`. */
	onKernel(node: number, p: BootProgress): void;
	/** prepareVm's progress on node `node`: `fraction` is how far the preparing is (0..1). */
	onPrepare(node: number, text: string, fraction: number): void;
}

/** Tracks the boot of the nodes `names` ([""] for a single VM) and reports it to `onProgress`: the text (with the node's name
 *  in front on several nodes) and the whole boot's fraction, the mean of each node's highest so far, which never goes down.
 *  Reports "Starting…" at 0 at once. */
export function createBootProgress(names: readonly string[], onProgress: (text: string, fraction: number) => void = () => {}): BootProgressTracker {
	const multi = names.length > 1;
	const nodes = names.map(() => ({ kernel: 0, image: 0, reached: 0, text: "Starting the Linux VM…" }));
	let reported = 0;
	const report = (i: number, text: string, fraction?: number) => {
		const node = nodes[i]!;
		if (fraction !== undefined) node.reached = Math.max(node.reached, fraction);
		reported = Math.max(reported, nodes.reduce((sum, n) => sum + n.reached, 0) / nodes.length);
		onProgress(multi ? `${names[i]}: ${text}` : text, reported);
	};
	onProgress(multi ? `Starting ${names.join(", ")}…` : "Starting the Linux VM…", 0);
	return {
		onKernel(i, p) {
			const node = nodes[i]!;
			const text = describe(p);
			if (text) node.text = text;
			let fraction: number | undefined;
			if (p.stage === "download") {
				const f = p.done ? 1 : p.total > 0 ? Math.min(1, p.loaded / p.total) : undefined;
				if (f !== undefined) {
					if (p.what === "kernel") node.kernel = Math.max(node.kernel, f);
					else node.image = Math.max(node.image, f);
					fraction = WEIGHTS.kernelDownload * node.kernel + WEIGHTS.imageDownload * node.image;
				}
			} else if (p.stage === "compiled") fraction = WEIGHTS.compiled;
			else if (p.stage === "start") fraction = WEIGHTS.start;
			// "compiled" (and a finished download) have no text of their own: they move the bar under the last one.
			if (text || fraction !== undefined) report(i, node.text, fraction);
		},
		onPrepare(i, text, fraction) {
			report(i, text, WEIGHTS.prepareFrom + (WEIGHTS.prepareTo - WEIGHTS.prepareFrom) * fraction);
		},
	};
}
