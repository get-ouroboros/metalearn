// The call's microphone worklet: the audio as 16 kHz mono 16-bit PCM, posted in chunks of 100 ms. Plain JavaScript, as
// it is loaded as a file of its own (call-mic.ts): the page's CSP allows no inline or data: scripts.

const RATE = 16000;
const CHUNK = RATE / 10;

class Pcm extends AudioWorkletProcessor {
	constructor() {
		super();
		/** Input samples per output sample. */
		this.ratio = sampleRate / RATE;
		/** How many input samples the next output sample still needs, and their sum so far. */
		this.left = this.ratio;
		this.sum = 0;
		this.chunk = new Int16Array(CHUNK);
		this.length = 0;
	}

	process(inputs) {
		for (const x of inputs[0]?.[0] ?? []) {
			// Each output sample is the average of the input it spans, which also filters out most of what would alias.
			let weight = 1;
			while (weight > 0) {
				const take = Math.min(weight, this.left);
				this.sum += x * take;
				this.left -= take;
				weight -= take;
				if (this.left > 1e-9) continue;
				const v = Math.max(-1, Math.min(1, this.sum / this.ratio));
				this.chunk[this.length++] = Math.round(v * (v < 0 ? 0x8000 : 0x7fff));
				this.sum = 0;
				this.left = this.ratio;
				if (this.length === CHUNK) {
					this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
					this.chunk = new Int16Array(CHUNK);
					this.length = 0;
				}
			}
		}
		return true;
	}
}

registerProcessor("metalearn-pcm", Pcm);
