// The call's microphone: PCM chunks from the worklet (call-worklet.js).

import workletUrl from "./call-worklet.js?url&no-inline";

export interface Mic {
	/** While muted the chunks are silence, which keeps the transcription socket open. */
	mute(muted: boolean): void;
	close(): void;
}

/** Why the microphone can't be used here, or undefined. */
export function voiceUnsupported(): string | undefined {
	if (!window.isSecureContext) return "Voice calls need a secure page: open metalearn over https or on localhost.";
	if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") return "This browser can't make voice calls.";
}

const MIC_ERRORS: Record<string, string> = {
	NotAllowedError: "The microphone is blocked. Allow it for this page in your browser, then call again.",
	NotFoundError: "No microphone was found.",
	NotReadableError: "The microphone is in use or not working.",
};

export async function openMic(ctx: AudioContext, onChunk: (pcm: ArrayBuffer) => void, onEnded: () => void): Promise<Mic> {
	let stream: MediaStream;
	try {
		stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
	} catch (e) {
		throw new Error(MIC_ERRORS[(e as Error).name] ?? `The microphone could not be opened: ${(e as Error).message}`, { cause: e });
	}
	const stop = () => stream.getTracks().forEach((t) => t.stop());
	try {
		await ctx.audioWorklet.addModule(workletUrl);
		const source = ctx.createMediaStreamSource(stream);
		const node = new AudioWorkletNode(ctx, "metalearn-pcm", { channelCount: 1, channelCountMode: "explicit" });
		node.port.onmessage = (e: MessageEvent<ArrayBuffer>) => onChunk(e.data);
		// The graph only runs a node that leads to the output; the gain keeps the learner from hearing themselves.
		const silent = ctx.createGain();
		silent.gain.value = 0;
		source.connect(node).connect(silent).connect(ctx.destination);
		for (const track of stream.getAudioTracks()) track.addEventListener("ended", onEnded);
		return {
			mute(muted) {
				for (const track of stream.getAudioTracks()) track.enabled = !muted;
			},
			close() {
				node.port.onmessage = null;
				source.disconnect();
				node.disconnect();
				silent.disconnect();
				stop();
			},
		};
	} catch (e) {
		stop();
		throw e;
	}
}
