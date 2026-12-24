// The voice call's moving parts that need no browser: ElevenLabs' transcription messages, joining what the learner says
// into messages, keeping them over a lost connection, the transcript of what was said, the queue of speech to play, and
// the status the page shows.
// DOM-free: timers, requests and playback are passed in.

import { MAX_SAY_CHARS, spokenReplaces, spokenText, spokenWidget, type Widget } from "@get-ouroboros/metalearn-protocol";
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
const FILLERS = new Set(["uh", "um", "uhm", "erm", "hm", "hmm", "mm", "mhm", "ah", "eh", "oh", "\u044d", "\u044d\u043c"]);
/** Whether a partial transcript is someone really speaking, so the tutor should stop: not a blip or a filler sound. */
export function isRealSpeech(partial: string): boolean {
	const words = cleanTranscript(partial).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	return words.filter((w) => !FILLERS.has(w)).join("").length >= 2;
}

export interface Timers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}
export const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

/** Silence after a committed segment before it is sent, on top of the silence the transcription waits for to commit it
 *  (call-stt.ts): when what was said so far ends a sentence. */
export const FINISHED_GRACE_MS = 600;
/** The same when it ends no sentence, or ends one the learner was hesitating over. */
export const UTTERANCE_GRACE_MS = 1500;
/** The same when it looks unfinished: the learner is likely thinking how to go on. */
export const UNFINISHED_GRACE_MS = 3300;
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

/** A sentence's end, then perhaps closing quotes or brackets. */
const SENTENCE_END = /[.!?\u3002\uff01\uff1f]["'\u201d\u2019\u00bb)\]}\u300d\u300f\uff09\u3011\u300b]*$/;
/** Whether a transcript shows the learner searching for words: a filler past its very start ("\u044d-\u044d-\u044d" is one), or
 *  the dots that transcription begins a continuation with. */
function hesitates(text: string): boolean {
	const words = text.toLowerCase().match(/[\p{L}\p{N}'\u2019-]+/gu) ?? [];
	return /^\s*(?:\.\.\.|\u2026)/.test(text) || words.slice(1).some((w) => w.split("-").every((part) => FILLERS.has(part)));
}
const grace = (text: string) => (looksUnfinished(text) ? UNFINISHED_GRACE_MS : SENTENCE_END.test(text.trim()) && !hesitates(text) ? FINISHED_GRACE_MS : UTTERANCE_GRACE_MS);

/**
 * Joins the committed segments of one utterance: it is sent once no new speech follows a segment for a grace (the less
 * finished it looks, the longer), so a pause mid-thought doesn't split an answer. `sendNow` sends it without the grace.
 * `hold` keeps it from being sent until `release`, and `reopen` takes back what was sent (callAnswers).
 */
export function utteranceJoiner(send: (text: string) => void, timers: Timers = realTimers) {
	let parts: string[] = [];
	let timer: unknown;
	/** Speech heard that is not committed yet; "committing": "Send now" was pressed during it, so its commit is sent at once. */
	let speech: "idle" | "uncommitted" | "committing" = "idle";
	/** Nothing is sent while "held" or "due"; "due": it would have been. */
	let gate: "open" | "held" | "due" = "open";
	const stop = () => {
		if (timer !== undefined) timers.clear(timer);
		timer = undefined;
	};
	const flush = () => {
		stop();
		if (gate !== "open") {
			gate = "due";
			return;
		}
		const text = parts.join(" ");
		parts = [];
		if (text) send(text);
	};
	const wait = (ms: number) => {
		stop();
		if (gate === "due") gate = "held";
		if (parts.length) timer = timers.set(flush, ms);
	};
	/** The speech under way is over (committed or lost): send, or wait for more. */
	const settled = () => {
		const asked = speech === "committing";
		speech = "idle";
		if (asked) flush();
		else wait(grace(parts.join(" ")));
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
			gate = "open";
		},
		hold() {
			gate = "held";
		},
		/** Puts `text`, sent already, back in front of what is held. */
		reopen(text: string) {
			parts.unshift(text);
		},
		/** Sends what became due while held, else waits as after the last thing heard. */
		release() {
			const due = gate === "due";
			gate = "open";
			if (due) flush();
			else wait(speech === "idle" ? grace(parts.join(" ")) : speech === "committing" ? SEND_NOW_WAIT_MS : UNCOMMITTED_WAIT_MS);
		},
		/** "Send now" waits for the commit of the speech under way. */
		get committing() {
			return speech === "committing";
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
	/** The widget they had last heard when they began to say it. */
	widgetId?: number;
}

/**
 * What the learner said in the chat's calls, from the session events of its `role`: the hidden messages learn.say made,
 * following clears, edits (rewinds) and withdrawn messages. A message that replaces the one before it (the learner went
 * on talking) is listed instead of it.
 */
export function spokenTracker(role: string) {
	// The spoken messages, and every message an edit can rewind to (it has a mid), in order.
	let entries: { mid?: string; id?: string; line?: SpokenLine; replaces?: boolean }[] = [];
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
			const widgetId = said === undefined ? undefined : spokenWidget(e.text);
			const line = said === undefined ? undefined : { text: said, ts: e.ts, ...(widgetId !== undefined && { widgetId }) };
			entries.push({ mid, ...(e.source === "steer" && { id: e.id }), ...(line && { line, replaces: spokenReplaces(e.text) }) });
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
			// Worked out here, so that rewinding the replacement brings back what it replaced.
			const spoken = entries.filter((x) => x.line);
			return spoken.flatMap((x, i) => (spoken[i + 1]?.replaces ? [] : [x.line!]));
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
 * is called again. A refused one is dropped and reported. `replaces`: it stands for the one before it; `onSent`: the
 * server has it.
 */
export function outbox(send: (text: string, replaces: boolean) => Promise<unknown>, isOnline: () => boolean, onError: (e: unknown) => void) {
	const queue: { text: string; replaces: boolean; onSent?: () => void }[] = [];
	let sending = false;
	async function flush() {
		if (sending) return;
		sending = true;
		try {
			while (queue.length && isOnline()) {
				const { text, replaces, onSent } = queue[0]!;
				try {
					await send(text, replaces);
					onSent?.();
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
		add(text: string, replaces = false, onSent?: () => void) {
			queue.push({ text: text.slice(0, MAX_SAY_CHARS), replaces, onSent });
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

/** How long to wait for the server to say whether it stops the tutor's turn (learn.resumeSay). */
export const RESUME_TIMEOUT_MS = 1500;

/**
 * The learner's answers on their way to the tutor: joined (utteranceJoiner), sent in order (outbox), and taken back when
 * they go on talking before the tutor has said anything. The tutor's turn is then stopped and what was sent is put back
 * in the joiner, to be sent again with the rest as one message that replaces it: always, so that a stopped turn leaves
 * no one without a reply, even when the new speech was only noise.
 *
 * Only the server knows whether the turn can be stopped. While it is asked, nothing is sent, so nothing overtakes the
 * answer that may come back. A request that fails or times out counts as stopped: the server may have done it, and
 * hearing an answer twice beats no reply.
 */
export function callAnswers(opts: {
	say: (text: string, replaces: boolean) => Promise<unknown>;
	/** Asks the server to stop the turn answering the last message; false when it won't. */
	stopTurn: () => Promise<boolean>;
	/** Reads aloud what the tutor wrote. */
	speak: (text: string) => void;
	isOnline: () => boolean;
	onError: (e: unknown) => void;
	/** `sending` or what is held changed. */
	onChange: () => void;
	timers?: Timers;
}) {
	let state:
		| { kind: "idle" }
		/** The answer last sent, while going on talking still takes it back: until the tutor says or shows something. */
		| { kind: "sent"; text: string; delivered: boolean }
		/** The server is being asked to stop the turn answering `text`; `ends`: turns that ended meanwhile. */
		| { kind: "asking"; text: string; ends: { text?: string; cancelled: boolean }[] }
		/** The joiner holds an answer taken back, so what it sends next replaces it. */
		| { kind: "reopened" }
		/** The call has ended. */
		| { kind: "over" } = { kind: "idle" };
	/** The end of the stopped turn is still to come: what it wrote is not read. */
	let drop = false;
	let sending = 0;
	const box = outbox(opts.say, opts.isOnline, opts.onError);
	const joiner = utteranceJoiner((text) => {
		const answer = { kind: "sent" as const, text, delivered: false };
		const replaces = state.kind === "reopened";
		state = answer;
		sending++;
		opts.onChange();
		void box.add(text, replaces, () => (answer.delivered = true)).finally(() => {
			sending--;
			opts.onChange();
		});
	}, opts.timers);
	/** What is said from now on is a new message. */
	const settle = () => {
		if (state.kind === "sent") state = { kind: "idle" };
	};
	/** The tutor said or showed something. */
	const tutorSays = (text: string) => {
		settle();
		opts.speak(text);
	};
	function decided(stopped: boolean) {
		if (state.kind !== "asking") return;
		const { text, ends } = state;
		state = { kind: stopped ? "reopened" : "idle" };
		if (stopped) {
			joiner.reopen(text);
			// Offline, its end is not heard: the history comes back without live events.
			drop = opts.isOnline() && !ends.some((e) => e.cancelled);
		}
		for (const end of ends) if (end.text && !(stopped && end.cancelled)) tutorSays(end.text);
		joiner.release();
		opts.onChange();
	}
	/** The learner goes on talking: takes the last answer back, if it still can be. */
	const takeBack = () => {
		// Not while "Send now" waits for the commit: what is heard is the rest of what it just sent the start of.
		if (state.kind !== "sent" || !state.delivered || joiner.committing) return;
		state = { kind: "asking", text: state.text, ends: [] };
		joiner.hold();
		opts.stopTurn().then(decided, () => decided(true));
	};
	return {
		get sending() {
			return sending;
		},
		/** What is committed and not sent yet. */
		get held() {
			return joiner.held;
		},
		/** What is being heard, so far. */
		partial(text: string) {
			joiner.partial(text);
			if (isRealSpeech(text)) takeBack();
		},
		/** A segment of speech, done. It is sent whatever it says, so even a word too short to count in a partial takes the
		 *  last answer back: before it is joined, or it could go on its own. */
		committed(text: string) {
			if (isMeaningful(text)) takeBack();
			joiner.committed(text);
		},
		interrupted: joiner.interrupted,
		sendNow: joiner.sendNow,
		/** Sends what could not be sent for lack of a connection. */
		flush: box.flush,
		tutorSays,
		/** A turn of the tutor ended; `text`: what it wrote, to read aloud. */
		turnEnded(text: string | undefined, cancelled: boolean) {
			// The server's answer says what this end means.
			if (state.kind === "asking") return void state.ends.push({ text, cancelled });
			const stoppedOne = drop && cancelled;
			drop = false;
			if (stoppedOne) return;
			settle();
			if (text) opts.speak(text);
		},
		/** The connection dropped: nothing sent before it is taken back, and the end of a stopped turn is not heard. */
		disconnected() {
			settle();
			drop = false;
		},
		/** The call ends. An answer taken back is sent at once, as far as it goes, as its turn was stopped; the rest of
		 *  what is unsent is dropped. */
		hangUp() {
			const text = state.kind === "asking" ? [state.text, joiner.held].filter(Boolean).join(" ") : state.kind === "reopened" ? joiner.held : "";
			state = { kind: "over" };
			joiner.cancel();
			box.clear();
			if (text) opts.say(text.slice(0, MAX_SAY_CHARS), true).catch(() => {});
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
