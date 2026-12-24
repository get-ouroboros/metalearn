// The call's transcription: ElevenLabs' realtime speech to text socket, opened with a single-use token from our server.

import { parseSttMessage, type SttMessage } from "@get-ouroboros/metalearn-client";

const URL_BASE = "wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v2_realtime&audio_format=pcm_16000&commit_strategy=vad&vad_silence_threshold_secs=1.2";
/** Sent with a commit: 100 ms of silence (16 kHz, 16 bit), as a chunk carries audio. */
const SILENCE = new ArrayBuffer(3200);
/** How long to wait for the session to start. */
const START_TIMEOUT_MS = 10_000;

export interface Stt {
	/** False when the socket is not open: the chunk was not sent. */
	send(pcm: ArrayBuffer): boolean;
	/** Asks for what was heard to be committed now, without waiting for the silence. */
	commit(): void;
	close(): void;
}

function base64(pcm: ArrayBuffer): string {
	let s = "";
	for (const byte of new Uint8Array(pcm)) s += String.fromCharCode(byte);
	return btoa(s);
}

/** `onClose` is called once when the socket ends for another reason than `close`. */
export function openStt(token: string, onMessage: (m: SttMessage) => void, onClose: () => void): Stt {
	const ws = new WebSocket(`${URL_BASE}&token=${encodeURIComponent(token)}`);
	let started = false;
	const timeout = setTimeout(() => dropped(), START_TIMEOUT_MS);
	function close() {
		clearTimeout(timeout);
		ws.onmessage = ws.onclose = null;
		ws.close();
	}
	function dropped() {
		close();
		onClose();
	}
	ws.onmessage = (e) => {
		const m = parseSttMessage(e.data);
		if (!m) return;
		if (m.kind === "started") {
			started = true;
			clearTimeout(timeout);
		}
		onMessage(m);
	};
	ws.onclose = dropped;
	const chunk = (pcm: ArrayBuffer, commit: boolean) => {
		if (!started || ws.readyState !== WebSocket.OPEN) return false;
		ws.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: base64(pcm), commit, sample_rate: 16000 }));
		return true;
	};
	return {
		send: (pcm) => chunk(pcm, false),
		// Refused or ignored (commit_throttled), the silence still commits it (vad_silence_threshold_secs).
		commit: () => void chunk(SILENCE, true),
		close,
	};
}
