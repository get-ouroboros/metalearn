// The voice call transcript: what the learner said in the shown chat's calls, above the call bar (the composer when there
// is none). learn.say sends speech as hidden messages, so the chat has no bubbles for it; this lists them, from the
// replayed history and the live events. It stays after a call and returns after a reload.

import { onServerMessage, onSessionEvent, onSessionSwitch } from "@get-ouroboros/ouroboros-client";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { el } from "@get-ouroboros/ouroboros-web/ui";
import { primaryPane } from "@get-ouroboros/ouroboros-web/extend";
import { currentSnapshot, learn, type SpokenLine, spokenShown, spokenTracker, subscribe } from "@get-ouroboros/metalearn-client";
import { openClosedBook, TUTOR, type WorkspaceSnapshot } from "@get-ouroboros/metalearn-protocol";
import s from "./call.module.css";

/** Scrolled this close to the end still counts as at the end. */
const END_SLACK_PX = 8;

const tracker = spokenTracker(TUTOR);
/** The chat the tracker's lines are of. */
let sessionId: string | undefined;
/** The snapshots held when the history arrived: they may miss a closed-book test opened since, so none of them counts
 *  (the server sends a fresh one after the history). */
let stale = new WeakSet<WorkspaceSnapshot>();

let bar: HTMLElement;
let block: HTMLDetailsElement;
let title: HTMLElement;
let list: HTMLOListElement;
/** The lines in the list. */
let shown: SpokenLine[] = [];
/** Keep the newest line in view: until the learner scrolls up. */
let follow = true;
let scrolled = 0;

function build() {
	block = el("details", s.transcript);
	const summary = block.appendChild(el("summary"));
	title = summary.appendChild(el("span"));
	list = block.appendChild(el("ol", s.lines));
	// Focusable, so the keyboard can scroll it.
	list.tabIndex = 0;
	list.setAttribute("aria-label", "What you said");
	list.addEventListener("scroll", () => {
		// Closing the block or taking it off the page is not the learner scrolling.
		if (!list.clientHeight) return;
		scrolled = list.scrollTop;
		follow = list.scrollHeight - list.scrollTop - list.clientHeight < END_SLACK_PX;
	});
	block.addEventListener("toggle", keepScroll);
}

/** Back to where the list was: moving or reopening it loses the position. */
function keepScroll() {
	list.scrollTop = follow ? list.scrollHeight : scrolled;
}

function row(line: SpokenLine): HTMLLIElement {
	const item = el("li");
	if (line.ts !== undefined) {
		const at = new Date(line.ts);
		const time = item.appendChild(el("time", s.time, at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })));
		time.dateTime = at.toISOString();
	}
	item.appendChild(el("bdi", null, line.text));
	return item;
}

/** Renders the lines and keeps the block right above the call bar, or the composer; absent with nothing to show. */
export function placeTranscript() {
	const form = document.body.dataset.view === "settings" ? undefined : primaryPane()?.send.closest("form");
	const snapshot = currentSnapshot();
	// Without a current snapshot a closed-book test can't be ruled out.
	const lines = form && snapshot && !stale.has(snapshot) ? spokenShown(tracker.lines, openClosedBook(snapshot.widgets), sessionId) : [];
	if (!form || !lines.length) return block.remove();
	const next = bar.parentElement === form.parentElement ? bar : form;
	const moved = block.nextElementSibling !== next;
	if (moved) next.before(block);
	// Lines already listed stay as they are, so a screen reader keeps its place.
	const kept = shown.every((line, i) => lines[i]?.ts === line.ts && lines[i]?.text === line.text) ? shown.length : 0;
	const changed = kept !== shown.length || lines.length !== shown.length;
	if (!kept) list.replaceChildren();
	list.append(...lines.slice(kept).map(row));
	shown = lines;
	const heading = `Voice call transcript (${lines.length})`;
	if (title.textContent !== heading) title.textContent = heading;
	if (moved || changed) keepScroll();
}

/** A call started (the block opens) or ended (it collapses); the learner can toggle it at any time. */
export function transcriptCall(on: boolean) {
	block.open = on;
}

/** `callBar`: the block goes above it while it is above the composer. */
export function initTranscript(callBar: HTMLElement) {
	bar = callBar;
	build();
	onServerMessage<{ type: "replay"; events: SessionEvent[]; sessionId: string }>("replay", (m) => {
		sessionId = m.sessionId;
		stale = new WeakSet(learn.snapshots.values());
		tracker.reset(m.events);
		placeTranscript();
	});
	onSessionEvent((e) => {
		if (tracker.event(e)) placeTranscript();
	});
	// The previous chat's lines go at once.
	onSessionSwitch(() => {
		sessionId = undefined;
		tracker.reset();
		block.open = false;
		follow = true;
		placeTranscript();
	});
	subscribe(placeTranscript);
	new MutationObserver(placeTranscript).observe(document.body, { attributes: true, attributeFilter: ["data-view"] });
}
