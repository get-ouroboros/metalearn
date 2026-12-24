import { expect, test } from "bun:test";

type Processor = { process(inputs: Float32Array[][]): boolean; port: { postMessage(b: ArrayBuffer): void } };

async function load(sampleRate: number) {
	const chunks: Int16Array[] = [];
	let Pcm!: new () => Processor;
	Object.assign(globalThis, {
		sampleRate,
		AudioWorkletProcessor: class {
			port = { postMessage: (b: ArrayBuffer) => chunks.push(new Int16Array(b)) };
		},
		registerProcessor: (_name: string, c: new () => Processor) => (Pcm = c),
	});
	// A fresh module for each rate.
	await import(`../src/call-worklet.js?${sampleRate}`);
	return { pcm: new Pcm(), chunks };
}

test("downsamples to 16 kHz PCM in 100 ms chunks", async () => {
	for (const rate of [48_000, 44_100, 16_000]) {
		const { pcm, chunks } = await load(rate);
		// A second of audio in render quanta.
		const samples = new Float32Array(rate).fill(0.5);
		for (let i = 0; i < rate; i += 128) expect(pcm.process([[samples.subarray(i, i + 128)]])).toBe(true);
		expect(chunks.length).toBeGreaterThanOrEqual(9);
		expect(chunks.every((c) => c.length === 1600 && c.every((v) => Math.abs(v - 16384) <= 1))).toBe(true);
	}
});

test("clips and survives a node with no input", async () => {
	const { pcm, chunks } = await load(16_001);
	pcm.process([[]]);
	pcm.process([]);
	pcm.process([[new Float32Array(2000).fill(-2)]]);
	expect(chunks[0]![0]).toBe(-32768);
});
