// The voice call's moving parts that need no browser: ElevenLabs' transcription messages, joining what the learner says
// into messages, keeping them over a lost connection, the transcript of what was said, the queue of speech to play, and
// the status the page shows.
// DOM-free: timers, requests and playback are passed in.

import { MAX_SAY_CHARS, spokenText, type Widget } from "@get-ouroboros/metalearn-protocol";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { type SpeechChunk, speechChunks } from "./voice.ts";

export type SttMessage =
	| { kind: "started" }
	| { kind: "partial"; text: string }
	| { kind: "committed"; text: string }
	/** `fatal`: reconnecting can't help; `message` says why, for the learner. */
	| { kind: "error"; code: string; message: string; fatal: boolean };

const FATAL_STT: Record<string, string> = {
	auth_error: "ElevenLabs refused the API key.",
	quota_exceeded: "Your ElevenLabs quota is used up.",
	unaccepted_terms: "Accept ElevenLabs' terms for speech to text in your ElevenLabs account first.",
};
const STT_ERRORS = new Set(["error", "commit_throttled", "rate_limited", "queue_overflow", "resource_exhausted", "session_time_limit_exceeded", "input_error", "invalid_request", "chunk_size_exceeded", "insufficient_audio_activity", "transcriber_error", ...Object.keys(FATAL_STT)]);

/** A message of ElevenLabs' realtime transcription socket; undefined for one the call has no use for. */
export function parseSttMessage(data: unknown): SttMessage | undefined {
	let m: { message_type?: unknown; text?: unknown; error?: unknown };
	try {
		m = JSON.parse(String(data));
	} catch {
		return;
	}
	const type = m?.message_type;
	if (typeof type !== "string") return;
	if (type === "session_started") return { kind: "started" };
	if (type === "partial_transcript" || type === "committed_transcript") return { kind: type === "partial_transcript" ? "partial" : "committed", text: typeof m.text === "string" ? m.text : "" };
	if (!STT_ERRORS.has(type)) return;
	const fatal = Object.hasOwn(FATAL_STT, type);
	const detail = typeof m.error === "string" ? m.error : type;
	return { kind: "error", code: type, fatal, message: fatal ? FATAL_STT[type]! : `Transcription error: ${detail}` };
}

/** A transcript without the noise tags ("(coughs)", "[music]"). */
export const cleanTranscript = (text: string) => text.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
/** Whether a transcript says anything (not empty, noise or punctuation only). */
export const isMeaningful = (text: string) => /[\p{L}\p{N}]/u.test(cleanTranscript(text));
const FILLERS = new Set(["uh", "um", "uhm", "erm", "hm", "hmm", "mm", "mhm", "ah", "eh", "oh"]);
/** Whether a partial transcript is someone really speaking, so the tutor should stop: not a blip or a filler sound. */
export function isRealSpeech(partial: string): boolean {
	const words = cleanTranscript(partial).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	return words.filter((w) => !FILLERS.has(w)).join("").length >= 2;
}

export interface Timers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

/** Silence after a committed segment before it is sent, on top of the silence the transcription waits for to commit it
 *  (call-stt.ts). */
export const UTTERANCE_GRACE_MS = 2300;
/** The same when what was said so far looks unfinished: the learner is likely thinking how to go on. */
export const UNFINISHED_GRACE_MS = 4300;
/** How long to wait for the commit of speech that started after one, before sending without it. */
export const UNCOMMITTED_WAIT_MS = 6000;
/** How long "Send now" waits for the commit of speech under way. */
export const SEND_NOW_WAIT_MS = 1500;

/** English words a sentence rarely ends with. Not those a short answer often ends with ("in", "on", "not", "one"). */
const OPEN_WORDS = new Set("and or nor but because so if the a an of to with from for by is are was were that which whose when where while than unless until whether although though plus my your their its our".split(" "));
/** Whether a transcript reads as cut off mid-sentence: by its punctuation, or by ending in a filler or an open word. */
export function looksUnfinished(text: string): boolean {
	const t = text.trim();
	if (/(?:[,:\-\u2013\u2014\u2026]|\.\.)$/.test(t)) return true;
	const last = t.toLowerCase().match(/[\p{L}\p{N}'\u2019]+/gu)?.at(-1) ?? "";
	return FILLERS.has(last) || OPEN_WORDS.has(last);
}

/**
 * Joins the committed segments of one utterance: it is sent once no new speech follows a segment for a grace (longer
 * when it looks unfinished), so a pause mid-thought doesn't split an answer. `sendNow` sends it without the grace.
 */
export function utteranceJoiner(send: (text: string) => void, timers: Timers = realTimers) {
	let parts: string[] = [];
	let timer: unknown;
	/** Speech heard that is not committed yet; "committing": "Send now" was pressed during it, so its commit is sent at once. */
	let speech: "idle" | "uncommitted" | "committing" = "idle";
	const stop = () => {
		if (timer !== undefined) timers.clear(timer);
		timer = undefined;
	};
	const flush = () => {
		stop();
		const text = parts.join(" ");
		parts = [];
		if (text) send(text);
	};
	const wait = (ms: number) => {
		stop();
		if (parts.length) timer = timers.set(flush, ms);
	};
	/** The speech under way is over (committed or lost): send, or wait for more. */
	const settled = () => {
		const asked = speech === "committing";
		speech = "idle";
		if (asked) flush();
		else wait(looksUnfinished(parts.join(" ")) ? UNFINISHED_GRACE_MS : UTTERANCE_GRACE_MS);
	};
	return {
		partial(text: string) {
			if (!isMeaningful(text) || speech === "committing") return;
			speech = "uncommitted";
			// This only sends what is held: the speech under way stays uncommitted until it settles.
			wait(UNCOMMITTED_WAIT_MS);
		},
		committed(text: string) {
			const clean = cleanTranscript(text);
			if (isMeaningful(clean)) parts.push(clean);
			settled();
		},
		/** The transcription socket dropped: speech it had not committed is lost, so wait no longer for it. */
		interrupted: settled,
		/**
		 * Sends what is held at once; with speech under way, as soon as it is committed, or what is held after
		 * SEND_NOW_WAIT_MS (the rest then follows when it is committed). True when the caller should ask for that commit.
		 */
		sendNow(): boolean {
			if (speech === "committing") return false;
			if (speech === "idle") {
				flush();
				return false;
			}
			speech = "committing";
			wait(SEND_NOW_WAIT_MS);
			return true;
		},
		cancel() {
			stop();
			parts = [];
			speech = "idle";
		},
		/** What is committed and not sent yet. */
		get held() {
			return parts.join(" ");
		},
	};
}

/** Something the learner said in a call, as the voice call transcript shows it. */
export interface SpokenLine {
	text: string;
	/** When it reached the chat (epoch ms). */
	ts?: number;
}

/**
 * What the learner said in the chat's calls, from the session events of its `role`: the hidden messages learn.say made,
 * following clears, edits (rewinds) and withdrawn messages.
 */
export function spokenTracker(role: string) {
	// The spoken messages, and every message an edit can rewind to (it has a mid), in order.
	let entries: { mid?: string; id?: string; line?: SpokenLine }[] = [];
	/** Whether the lines may have changed. */
	function event(e: SessionEvent): boolean {
		if (e.type === "rewound" && e.events) {
			reset(e.events);
			return true;
		}
		if (!("role" in e) || e.role !== role) return false;
		if (e.type === "user") {
			if (e.source !== "chat" && e.source !== "steer") return false;
			const said = e.hidden ? spokenText(e.text) : undefined;
			const mid = e.source === "chat" ? e.mid : undefined;
			if (said === undefined && mid === undefined) return false;
			entries.push({ mid, ...(e.source === "steer" && { id: e.id }), ...(said !== undefined && { line: { text: said, ts: e.ts } }) });
			return said !== undefined;
		}
		if (e.type === "cleared") entries = [];
		else if (e.type === "steer-cancelled") entries = entries.filter((x) => x.id !== e.id);
		else if (e.type === "rewound") {
			const from = entries.findIndex((x) => x.mid === e.mid);
			if (from >= 0) entries.length = from;
		} else return false;
		return true;
	}
	/** Starts over from a history. */
	function reset(events: readonly SessionEvent[] = []) {
		entries = [];
		for (const e of events) event(e);
	}
	return {
		event,
		reset,
		get lines(): SpokenLine[] {
			return entries.flatMap((x) => (x.line ? [x.line] : []));
		},
	};
}

/**
 * The lines that may be on show. While a closed-book test is `open` in the workspace the earlier conversation is hidden:
 * only what was said after the test was shown in this chat (`sessionId`) stays, and nothing when that can't be told.
 */
export function spokenShown(lines: SpokenLine[], open: Pick<Widget, "sessionId" | "createdAt"> | undefined, sessionId: string | undefined): SpokenLine[] {
	if (!open) return lines;
	const since = sessionId !== undefined && open.sessionId === sessionId ? Date.parse(open.createdAt) : NaN;
	return lines.filter((l) => l.ts !== undefined && l.ts > since);
}

/**
 * Sends the learner's utterances in order, keeping one that could not be sent for lack of a connection until `flush`
 * is called again. A refused one is dropped and reported.
 */
export function outbox(send: (text: string) => Promise<unknown>, isOnline: () => boolean, onError: (e: unknown) => void) {
	const queue: string[] = [];
	let sending = false;
	async function flush() {
		if (sending) return;
		sending = true;
		try {
			while (queue.length && isOnline()) {
				try {
					await send(queue[0]!);
				} catch (e) {
					// Dropped mid-request: keep it (the server may get it twice, which beats losing the answer).
					if (!isOnline() || (e instanceof Error && e.message === "connection lost")) break;
					onError(e);
				}
				queue.shift();
			}
		} finally {
			sending = false;
		}
	}
	return {
		add(text: string) {
			queue.push(text.slice(0, MAX_SAY_CHARS));
			return flush();
		},
		flush,
		clear() {
			queue.length = 0;
		},
		get pending() {
			return queue.length;
		},
	};
}

/** Something to play: `done` resolves when it has played or was stopped. */
export interface Playback {
	done: Promise<void>;
	stop(): void;
}

/** The silence after a block of speech, so the learner can take it in. */
export const BLOCK_PAUSE_MS = 200;

/**
 * Speaks texts in order, chunk by chunk, fetching the next chunk while one plays, with a pause between blocks. A chunk
 * that fails is reported and skipped. `stop` silences it and forgets the rest.
 */
export function speechQueue<A>(opts: {
	fetch: (text: string, signal: AbortSignal) => Promise<A>;
	play: (audio: A) => Playback;
	/** Called when it starts or stops having something to say. */
	onActive: (active: boolean) => void;
	onError: (e: unknown) => void;
	/** Times the pauses. */
	timers?: Timers;
}) {
	const timers = opts.timers ?? realTimers;
	type Item = SpeechChunk & { audio?: Promise<{ audio: A } | { error: unknown }> };
	let items: Item[] = [];
	let abort = new AbortController();
	let playback: Playback | undefined;
	let active = false;
	const setActive = (next: boolean) => {
		if (next === active) return;
		active = next;
		opts.onActive(next);
	};
	const load = (item: Item) =>
		(item.audio ??= opts.fetch(item.text, abort.signal).then(
			(audio) => ({ audio }),
			(error: unknown) => ({ error }),
		));
	/** Resolves after BLOCK_PAUSE_MS, or at once when stopped. */
	const pause = (signal: AbortSignal) =>
		new Promise<void>((resolve) => {
			const end = () => {
				timers.clear(timer);
				signal.removeEventListener("abort", end);
				resolve();
			};
			const timer = timers.set(end, BLOCK_PAUSE_MS);
			signal.addEventListener("abort", end);
		});
	async function run(signal: AbortSignal) {
		while (items.length && !signal.aborted) {
			const item = items[0]!;
			const loading = load(item);
			if (items[1]) load(items[1]);
			const result = await loading;
			if (signal.aborted) return;
			let played = false;
			try {
				if ("error" in result) throw result.error;
				playback = opts.play(result.audio);
				// A chunk that arrived meanwhile is fetched while this one plays.
				if (items[1]) load(items[1]);
				await playback.done;
				played = true;
			} catch (e) {
				if (!signal.aborted) opts.onError(e);
			}
			if (signal.aborted) return;
			playback = undefined;
			items.shift();
			if (played && item.pause && items.length) {
				load(items[0]!);
				await pause(signal);
				if (signal.aborted) return;
			}
		}
		setActive(false);
	}
	return {
		say(text: string) {
			const chunks: Item[] = speechChunks(text);
			if (!chunks.length) return;
			const idle = !items.length;
			items.push(...chunks);
			if (!idle) {
				if (playback && items[1]) load(items[1]);
				return;
			}
			setActive(true);
			void run(abort.signal);
		},
		stop() {
			abort.abort();
			abort = new AbortController();
			items = [];
			playback?.stop();
			playback = undefined;
			setActive(false);
		},
		get active() {
			return active;
		},
	};
}

export type CallStatus = "connecting" | "reconnecting" | "speaking" | "thinking" | "muted" | "listening";
export const CALL_STATUS_TEXT: Record<CallStatus, string> = {
	connecting: "Connecting…",
	reconnecting: "Reconnecting…",
	speaking: "Tutor is speaking",
	thinking: "Tutor is thinking",
	muted: "Microphone muted",
	listening: "Listening",
};

/** What the call bar says, the most pressing first. `connection`: of the transcription, "connecting" until it was first up. */
export function callStatus(c: { connection: "connecting" | "live" | "reconnecting"; speaking: boolean; thinking: boolean; muted: boolean }): CallStatus {
	if (c.connection !== "live") return c.connection;
	if (c.speaking) return "speaking";
	if (c.thinking) return "thinking";
	return c.muted ? "muted" : "listening";
}

const RECONNECT_DELAYS = [500, 1000, 2000, 4000, 8000];
/** The wait before reconnection attempt `attempt` (from 0); undefined: give up. */
export const reconnectDelay = (attempt: number): number | undefined => RECONNECT_DELAYS[attempt];

const two = (n: number) => String(n).padStart(2, "0");

/** "1:05", "1:02:03". */
export function callDuration(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
	return h ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}
