// The call's speech: audio from our server's speech route, decoded and played through the call's AudioContext (the
// page's CSP allows no blob: media, so there is no audio element).

import { token } from "@get-ouroboros/ouroboros-client";
import type { Playback } from "@get-ouroboros/metalearn-client";
import { SPEECH_PATH, type SpeechRequest } from "@get-ouroboros/metalearn-protocol";

const FETCH_TIMEOUT_MS = 30_000;

export async function fetchSpeech(ctx: AudioContext, request: SpeechRequest, signal: AbortSignal): Promise<AudioBuffer> {
	const res = await fetch(`${location.origin}${SPEECH_PATH}${token ? `?token=${encodeURIComponent(token)}` : ""}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(request),
		signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
	});
	if (!res.ok) throw new Error((await res.text()).slice(0, 200) || `HTTP ${res.status}`);
	return ctx.decodeAudioData(await res.arrayBuffer());
}

export function playSpeech(ctx: AudioContext, buffer: AudioBuffer): Playback {
	// iOS suspends the context when the page goes to the background.
	if (ctx.state !== "running") void ctx.resume();
	const source = ctx.createBufferSource();
	source.buffer = buffer;
	source.connect(ctx.destination);
	let finish!: () => void;
	const done = new Promise<void>((resolve) => (finish = resolve));
	source.onended = () => finish();
	source.start();
	return {
		done,
		stop() {
			source.stop();
			source.disconnect();
			finish();
		},
	};
}
