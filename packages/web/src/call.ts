// The voice call with the tutor: the composer's "Call" button and the call bar above the composer. The learner's speech
// is transcribed by ElevenLabs (call-mic.ts, call-stt.ts) and sent to the tutor as their message (learn.say), listed in
// the voice call transcript above the bar (call-transcript.ts) rather than as chat bubbles; what the tutor writes and
// shows is read aloud (call-tts.ts), and the chat follows it (call-scroll.ts). Going on talking before the tutor answers
// takes the sent answer back (callAnswers). Sound cues (call-sounds.ts) tell the call's states apart without looking.
// The logic without a browser is in metalearn-client (voice.ts, voice-call.ts, call-cues.ts, speech-match.ts). At most
// one call at a time; it ends when the page leaves its chat.

import { onConnection, onSessionEvent, onSessionSwitch, primaryRole, storageKey } from "@get-ouroboros/ouroboros-client";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { el, ui } from "@get-ouroboros/ouroboros-web/ui";
import { type ActionButton, addComposerButton, primaryPane } from "@get-ouroboros/ouroboros-web/extend";
import {
	ask,
	CALL_STATUS_TEXT,
	callAnswers,
	callCues,
	callDuration,
	callStatus,
	chatText,
	currentSessionId,
	currentSnapshot,
	isMeaningful,
	isRealSpeech,
	learn,
	reconnectDelay,
	RESUME_TIMEOUT_MS,
	speechQueue,
	subscribe,
	type SttMessage,
	viewedSessionBusy,
	widgetTracker,
} from "@get-ouroboros/metalearn-client";
import { CALL_RENEW_MS, type LearnServerMessage, type VoiceInfo } from "@get-ouroboros/metalearn-protocol";
import { keyDialog, type VoiceStatus } from "./call-key.ts";
import { type Mic, openMic, voiceUnsupported } from "./call-mic.ts";
import { playCue } from "./call-sounds.ts";
import { callScroll } from "./call-scroll.ts";
import { openStt, type Stt } from "./call-stt.ts";
import { initTranscript, placeTranscript, transcriptCall } from "./call-transcript.ts";
import { fetchSpeech, playSpeech } from "./call-tts.ts";
import s from "./call.module.css";
import { widgetCard } from "./widgets.ts";

/** The call ends when the server can't be reached for this long. */
const OFFLINE_LIMIT_MS = 30_000;
/** A transcription socket that lasted this long makes the next drop a fresh series of attempts. */
const STABLE_MS = 30_000;
/** Chunks (of 100 ms) kept while the transcription socket reconnects. */
const BACKLOG_CHUNKS = 50;
const NOTE_MS = 8000;
const UNSAVED = "This computer has no secure storage: the key is kept only until metalearn stops.";
const VOICE_KEY = "learn.voice";
/** "off" when the learner turned the sound cues off. */
const SOUNDS_KEY = "learn.callSounds";
/** A phone handset on the icons' 16x16 grid. */
const PHONE_ICON = { d: "M3.5 2.5h2.3l1.2 3-1.5 1.1a8 8 0 0 0 3.9 3.9L10.500 9l3 1.2v2.3a1 1 0 0 1-1 1C7 13.500 2.500 9 2.500 3.500a1 1 0 0 1 1-1z" };

interface Call {
	workspaceId: string;
	sessionId: string;
	ctx: AudioContext;
	/** Aborted when the call ends. */
	abort: AbortController;
	managed: boolean;
	/** The saved key won't outlive the server: said once the call is connected. */
	unsaved: boolean;
	mic?: Mic;
	stt?: Stt;
	/** Whether learn.startCall was sent, so the server is told when the call ends. */
	asked: boolean;
	/** Set once transcription has been up: the call is on. */
	on?: { startedAt: number; news: ReturnType<typeof widgetTracker>; scroll: ReturnType<typeof callScroll> };
	/** When the current transcription session started; undefined while there is none. */
	liveSince?: number;
	muted: boolean;
	partial: string;
	attempts: number;
	/** Reconnect transcription once the server is back. */
	waiting: boolean;
	backlog: ArrayBuffer[];
	timers: { retry?: ReturnType<typeof setTimeout>; renew?: ReturnType<typeof setInterval>; tick?: ReturnType<typeof setInterval>; offline?: ReturnType<typeof setTimeout>; note?: ReturnType<typeof setTimeout> };
	voiceId?: string;
	queue: ReturnType<typeof speechQueue<AudioBuffer>>;
	/** What the learner says, on its way to the tutor. */
	answers: ReturnType<typeof callAnswers>;
	chat: ReturnType<typeof chatText>;
	cues: ReturnType<typeof callCues>;
}

let call: Call | undefined;
let button: ActionButton | undefined;

let bar: HTMLElement;
let statusText: HTMLElement;
let time: HTMLElement;
let partial: HTMLElement;
let note: HTMLElement;
let mute: HTMLButtonElement;
let skip: HTMLButtonElement;
let sendHeld: HTMLButtonElement;
let sounds: HTMLButtonElement;
let voices: HTMLSelectElement;
let changeKey: HTMLButtonElement;
let end: HTMLButtonElement;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const soundsOn = () => localStorage.getItem(storageKey(SOUNDS_KEY)) !== "off";

// --- the bar ---

function buildBar() {
	bar = el("div", s.bar);
	bar.setAttribute("role", "region");
	bar.setAttribute("aria-label", "Voice call");
	const row = bar.appendChild(el("div", s.row));
	statusText = row.appendChild(el("span", s.status));
	statusText.setAttribute("role", "status");
	time = row.appendChild(el("span", s.time));
	const controls = row.appendChild(el("div", s.controls));
	const control = (label: string, onClick: () => void, cls = ui.ghost) => {
		const b = controls.appendChild(el("button", cls, label));
		b.type = "button";
		b.addEventListener("click", onClick);
		return b;
	};
	mute = control("Mute", toggleMute);
	skip = control("Skip", () => {
		call?.queue.stop();
		call?.answers.skipped();
	});
	skip.title = "Stop the tutor speaking";
	sendHeld = control("Send now", sendNow);
	sendHeld.title = "Send what you have said without waiting";
	sounds = control("Sounds", toggleSounds);
	sounds.title = "Play a sound when the call's state changes";
	voices = controls.appendChild(el("select"));
	voices.setAttribute("aria-label", "Voice");
	voices.addEventListener("change", () => {
		localStorage.setItem(storageKey(VOICE_KEY), voices.value);
		if (call) call.voiceId = voices.value;
	});
	changeKey = control("Change key", () => void replaceKey());
	end = control("End", () => (call ? hangUp(call) : closeBar()), `${ui.ghost} ${s.end}`);
	partial = bar.appendChild(el("p", s.partial));
	note = bar.appendChild(el("p", s.note));
	note.setAttribute("role", "alert");
}

/** Keeps the bar right above the composer; over the page's bottom while the settings page covers the chat. */
function placeBar() {
	if (!bar.isConnected && !call) return;
	const form = document.body.dataset.view === "settings" ? undefined : primaryPane()?.send.closest("form");
	bar.classList.toggle(s.floating!, !form);
	if (form) {
		if (bar.nextElementSibling !== form) form.before(bar);
	} else if (bar.parentElement !== document.body) document.body.append(bar);
	placeTranscript();
}

const closeBar = () => bar.remove();

function setText(node: HTMLElement, text: string) {
	// Unchanged text is left alone, so a screen reader doesn't hear it again.
	if (node.textContent !== text) node.textContent = text;
}

function render() {
	const c = call;
	if (!c) return;
	const speaking = c.queue.active;
	const connection = !c.on ? "connecting" : c.liveSince === undefined ? "reconnecting" : "live";
	const status = callStatus({ connection, speaking, thinking: c.answers.sending > 0 || viewedSessionBusy(), muted: c.muted });
	/** Something said is not sent yet. */
	const pending = !!c.answers.held || isMeaningful(c.partial);
	c.cues.update({ status, muted: c.muted, talking: pending });
	statusText.dataset.status = status;
	setText(statusText, CALL_STATUS_TEXT[status]);
	setText(time, c.on ? callDuration(Date.now() - c.on.startedAt) : "");
	// Everything not sent yet: what is held for the rest of the answer, then what is being heard.
	const unsent = [c.answers.held, c.partial].filter(Boolean).join(" ");
	if (partial.textContent !== unsent) {
		const words = el("bdi", null, unsent);
		partial.replaceChildren(...(unsent ? [words] : []));
	}
	mute.hidden = false;
	mute.disabled = !c.mic;
	setText(mute, c.muted ? "Unmute" : "Mute");
	mute.setAttribute("aria-pressed", String(c.muted));
	// The button about to go takes the focus along.
	if (!speaking && document.activeElement === skip) mute.focus();
	skip.hidden = !speaking;
	if (!pending && document.activeElement === sendHeld) mute.focus();
	sendHeld.hidden = !pending;
	sounds.hidden = false;
	sounds.setAttribute("aria-pressed", String(soundsOn()));
	voices.hidden = !voices.options.length;
	changeKey.hidden = c.managed || !c.on;
}

/** Shows a problem the call goes on despite; `notice`: nothing went wrong, so it makes no sound. */
function warn(c: Call, text: string, { notice = false } = {}) {
	// A request of an ended call can still fail: the bar is no longer its own.
	if (call !== c) return;
	note.textContent = text;
	if (!notice) c.cues.problem();
	clearTimeout(c.timers.note);
	c.timers.note = setTimeout(() => (note.textContent = ""), NOTE_MS);
}

// --- the call ---

const endCallMessage = (c: Call) => ask({ type: "learn.endCall", workspaceId: c.workspaceId, sessionId: c.sessionId }).catch(() => {
	// Not renewed, the server drops the call by itself.
});

/** Ends the call and releases everything; with a `reason`, the bar stays to say it. */
function hangUp(c: Call, reason?: string) {
	if (call !== c) return;
	call = undefined;
	c.abort.abort();
	clearTimeout(c.timers.retry);
	clearInterval(c.timers.renew);
	clearInterval(c.timers.tick);
	clearTimeout(c.timers.offline);
	clearTimeout(c.timers.note);
	// Before the call is ended: it may still have an answer to send.
	c.answers.hangUp();
	// Before the queue stops, which would take the chat to the bottom.
	c.on?.scroll.dispose();
	c.queue.stop();
	c.stt?.close();
	c.mic?.close();
	c.cues.stop();
	// Not for a call given up before it was on, with nothing to say why.
	const cueMs = (c.on || reason) && soundsOn() ? playCue(c.ctx, "ended") : 0;
	if (cueMs) setTimeout(() => void c.ctx.close(), cueMs);
	else void c.ctx.close();
	if (c.asked) void endCallMessage(c);
	if (reason) {
		statusText.dataset.status = "ended";
		setText(statusText, "Call ended");
		note.textContent = reason;
		time.textContent = "";
		partial.replaceChildren();
		for (const control of [mute, skip, sendHeld, sounds, voices, changeKey]) control.hidden = true;
		setText(end, "Dismiss");
	} else closeBar();
	transcriptCall(false);
	updateButton();
}

function toggleMute() {
	const c = call;
	if (!c?.mic) return;
	c.muted = !c.muted;
	c.mic.mute(c.muted);
	if (c.muted) c.partial = "";
	render();
}

function toggleSounds() {
	localStorage.setItem(storageKey(SOUNDS_KEY), soundsOn() ? "off" : "on");
	render();
}

function sendNow() {
	const c = call;
	if (!c) return;
	if (c.answers.sendNow()) c.stt?.commit();
	render();
}

function onChunk(c: Call, pcm: ArrayBuffer) {
	if (call !== c || c.stt?.send(pcm)) return;
	c.backlog.push(pcm);
	if (c.backlog.length > BACKLOG_CHUNKS) c.backlog.shift();
}

function onStt(c: Call, m: SttMessage) {
	if (call !== c) return;
	if (m.kind === "started") {
		c.liveSince = Date.now();
		for (const pcm of c.backlog.splice(0)) c.stt?.send(pcm);
		note.textContent = "";
		if (!c.on) begin(c);
	} else if (m.kind === "partial") {
		if (c.muted) return;
		c.partial = m.text;
		c.answers.partial(m.text);
		// Barge-in: the learner talking over the tutor silences it.
		if (c.queue.active && isRealSpeech(m.text)) c.queue.stop();
	} else if (m.kind === "committed") {
		c.partial = "";
		c.answers.committed(m.text);
	} else if (m.fatal) return hangUp(c, m.message);
	// commit_throttled: "Send now" asked for a commit too soon; the silence commits it anyway.
	else if (!["insufficient_audio_activity", "session_time_limit_exceeded", "commit_throttled"].includes(m.code)) warn(c, m.message);
	render();
}

/** The first transcription session is up: the call is on. */
function begin(c: Call) {
	const scroll = callScroll({
		pane: primaryPane,
		root: (source) => ("widgetId" in source ? widgetCard(source.widgetId) : primaryPane()?.turns.get(source.turn)?.box),
	});
	c.on = { startedAt: Date.now(), news: widgetTracker(c.sessionId), scroll };
	if (c.unsaved) warn(c, UNSAVED, { notice: true });
	c.timers.tick = setInterval(render, 1000);
	c.timers.renew = setInterval(() => void renew(c), CALL_RENEW_MS);
	readWidgets(c);
	void loadVoices(c);
}

function readWidgets(c: Call) {
	const snapshot = learn.snapshots.get(c.workspaceId);
	if (snapshot && c.on) for (const news of c.on.news(snapshot)) c.answers.tutorSays(news);
}

/** Gets a token and opens the transcription socket. */
async function transcribe(c: Call) {
	c.asked = true;
	const { token } = await ask<LearnServerMessage & { type: "learn.call" }>({ type: "learn.startCall", workspaceId: c.workspaceId, sessionId: c.sessionId });
	if (call !== c) {
		// Ended meanwhile: the server may have registered the call after it was told of the end.
		if (call?.sessionId !== c.sessionId) void endCallMessage(c);
		return;
	}
	c.stt = openStt(
		token,
		(m) => onStt(c, m),
		() => dropped(c),
	);
}

function dropped(c: Call) {
	if (call !== c) return;
	if (c.liveSince !== undefined && Date.now() - c.liveSince > STABLE_MS) c.attempts = 0;
	c.liveSince = undefined;
	c.stt = undefined;
	c.partial = "";
	c.answers.interrupted();
	retry(c);
	render();
}

function retry(c: Call, cause?: unknown) {
	// A new token needs the server: wait for it (the offline limit ends a call that waits too long).
	if (!learn.online) {
		c.waiting = true;
		return;
	}
	const delay = reconnectDelay(c.attempts++);
	if (delay === undefined) return hangUp(c, `Transcription could not be reconnected${cause ? `: ${message(cause)}` : "."}`);
	clearTimeout(c.timers.retry);
	c.timers.retry = setTimeout(() => void transcribe(c).catch((e) => call === c && retry(c, e)), delay);
}

async function renew(c: Call) {
	if (!learn.online) return;
	const ids = { workspaceId: c.workspaceId, sessionId: c.sessionId };
	try {
		await ask({ type: "learn.renewCall", ...ids });
	} catch {
		// A restarted server has forgotten the call: start it again (the token is not needed, transcription goes on).
		if (call === c && learn.online) await ask({ type: "learn.startCall", ...ids }).catch((e) => call === c && warn(c, message(e)));
	}
}

async function loadVoices(c: Call) {
	try {
		const r = await ask<LearnServerMessage & { type: "learn.voices" }>({ type: "learn.listVoices" });
		if (call !== c) return;
		showVoices(c, r.voices, r.defaultVoiceId);
	} catch {
		if (call !== c) return;
		// Without the list the server's default voice speaks: after a change of key, the old account's may not exist.
		voices.replaceChildren();
		c.voiceId = undefined;
	}
	render();
}

function showVoices(c: Call, list: VoiceInfo[], fallback: string) {
	// The default voice speaks until another is chosen, even when the account doesn't list it.
	const options = list.some((v) => v.id === fallback) ? list : [{ id: fallback, name: "Default voice" }, ...list];
	voices.replaceChildren(
		...options.map((v) => {
			const option = el("option", null, v.name);
			option.value = v.id;
			return option;
		}),
	);
	const stored = localStorage.getItem(storageKey(VOICE_KEY));
	const chosen = list.some((v) => v.id === stored) ? stored! : undefined;
	c.voiceId = chosen;
	voices.value = chosen ?? fallback;
}

async function replaceKey() {
	const c = call;
	if (!c) return;
	const status = await keyDialog({ saved: true, signal: c.abort.signal });
	if (!status || call !== c) return;
	if (!status.configured) return hangUp(c, "The API key was removed.");
	if (status.persisted === false) warn(c, UNSAVED, { notice: true });
	void loadVoices(c);
}

/** Whether a call can be started from what the page shows. */
function callable(): boolean {
	const snapshot = currentSnapshot();
	return learn.voice && !!snapshot && snapshot.workspace.id === learn.currentId && snapshot.workspace.phase !== "setup";
}

async function start() {
	const workspaceId = learn.currentId;
	const sessionId = currentSessionId();
	if (call || !workspaceId || !sessionId || !callable()) return;
	note.textContent = "";
	setText(end, "End");
	voices.replaceChildren();
	partial.replaceChildren();
	const unsupported = voiceUnsupported();
	if (unsupported) {
		statusText.dataset.status = "ended";
		setText(statusText, "Can't call");
		note.textContent = unsupported;
		setText(end, "Dismiss");
		for (const control of [mute, skip, sendHeld, sounds, voices, changeKey]) control.hidden = true;
		document.body.append(bar);
		return placeBar();
	}
	// Made and resumed in the click, or the browser keeps it silent.
	const ctx = new AudioContext();
	void ctx.resume();
	const abort = new AbortController();
	const c: Call = {
		workspaceId,
		sessionId,
		ctx,
		abort,
		managed: false,
		unsaved: false,
		asked: false,
		muted: false,
		partial: "",
		attempts: 0,
		waiting: false,
		backlog: [],
		timers: {},
		queue: speechQueue<AudioBuffer>({
			fetch: (text, signal) => fetchSpeech(ctx, { text, ...(c.voiceId && { voiceId: c.voiceId }) }, signal),
			play: (audio) => playSpeech(ctx, audio),
			onActive: (active) => {
				// Not for a call that has ended: the chat stays where it is.
				if (!active && call === c) c.on?.scroll.idle();
				render();
			},
			onError: (e) => warn(c, `Couldn't speak: ${message(e)}`),
		}),
		answers: callAnswers({
			say: (text, { replaces, widgetId }) => ask({ type: "learn.say", workspaceId, sessionId, text, ...(replaces && { replaces }), ...(widgetId !== undefined && { widgetId }) }),
			stopTurn: async () => {
				const reply = await ask<LearnServerMessage & { type: "learn.resumed" }>({ type: "learn.resumeSay", workspaceId, sessionId }, { timeoutMs: RESUME_TIMEOUT_MS });
				return reply.stopped;
			},
			speak: (text, onStart, source) => c.queue.say(text, onStart, source && c.on?.scroll.reader(source)),
			isOnline: () => learn.online,
			onError: (e) => warn(c, `Not sent: ${message(e)}`),
			onChange: () => render(),
		}),
		chat: chatText(),
		cues: callCues({ play: (cue) => void (soundsOn() && playCue(ctx, cue)) }),
	};
	call = c;
	document.body.append(bar);
	transcriptCall(true);
	placeBar();
	updateButton();
	render();
	try {
		let status: VoiceStatus = await ask<VoiceStatus>({ type: "learn.voiceStatus" });
		if (call !== c) return;
		if (!status.configured) {
			if (status.managed) return hangUp(c, "Voice calls have no ElevenLabs API key on this server.");
			const saved = await keyDialog({ saved: false, signal: abort.signal });
			if (!saved?.configured) return hangUp(c);
			status = saved;
			c.unsaved = status.persisted === false;
		}
		c.managed = !!status.managed;
		const mic = await openMic(
			ctx,
			(pcm) => onChunk(c, pcm),
			() => hangUp(c, "The microphone stopped."),
		);
		if (call !== c) return mic.close();
		c.mic = mic;
		render();
		await transcribe(c);
	} catch (e) {
		hangUp(c, message(e));
	}
}

// --- what happens around the call ---

function updateButton() {
	if (callable() && !button) {
		button = addComposerButton({ id: "voice-call", label: "Call", title: "Talk with your tutor", icon: PHONE_ICON, onClick: () => void start() });
	} else if (!callable() && button) {
		button.remove();
		button = undefined;
	}
	if (button) button.button.disabled = !!call || !learn.online;
}

function changed() {
	updateButton();
	const c = call;
	if (!c) {
		if (bar.isConnected) placeBar();
		return;
	}
	if (!learn.voice || learn.currentId !== c.workspaceId || currentSessionId() !== c.sessionId) return hangUp(c);
	readWidgets(c);
	placeBar();
	render();
}

/** A live event of the shown session: the tutor's chat text is read when its turn ends. */
function hear(e: SessionEvent) {
	const c = call;
	if (!c) return;
	const text = c.chat.event(e, primaryRole());
	// What the learner sends, said or from the screen.
	if (e.type === "user" && e.role === primaryRole() && (e.source === "chat" || e.source === "steer" || e.source === "question")) c.on?.scroll.sent();
	// A turn that ends before the call is on (the key or microphone prompt is open) is not read.
	if (e.type === "turn-end" && e.role === primaryRole()) c.answers.turnEnded(c.on ? text : undefined, e.stopReason === "cancelled", { turn: e.turn });
	render();
}

export function initCall(): void {
	buildBar();
	initTranscript(bar);
	subscribe(changed);
	onSessionEvent(hear);
	onSessionSwitch((id) => {
		if (call && id !== call.sessionId) hangUp(call);
		else if (!call) closeBar();
	});
	onConnection((online) => {
		const c = call;
		if (!c) return updateButton();
		if (!online) {
			c.chat.reset();
			c.answers.disconnected();
			// Each failed reconnection reports the drop again: the limit counts from the first.
			c.timers.offline ??= setTimeout(() => hangUp(c, "Lost the connection to metalearn."), OFFLINE_LIMIT_MS);
			return;
		}
		clearTimeout(c.timers.offline);
		c.timers.offline = undefined;
		// The call first: a restarted server refuses what is said before it knows of the call again.
		void (c.on ? renew(c) : Promise.resolve()).then(() => {
			if (call === c) void c.answers.flush();
		});
		if (c.waiting) {
			c.waiting = false;
			retry(c);
		}
	});
	// The settings page takes the chat's place.
	new MutationObserver(() => bar.isConnected && placeBar()).observe(document.body, { attributes: true, attributeFilter: ["data-view"] });
	window.addEventListener("pagehide", () => call && hangUp(call));
}
