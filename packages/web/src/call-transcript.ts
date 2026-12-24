// The voice call transcript: what the learner said in the shown chat's calls, above the call bar (the composer when there
// is none). learn.say sends speech as hidden messages, so the chat has no bubbles for it; this lists them (the lines are
// kept by metalearn-client's state.ts). It stays after a call and returns after a reload. During a call it follows the
// newest line.

import { onSessionSwitch } from "@get-ouroboros/ouroboros-client";
import { el } from "@get-ouroboros/ouroboros-web/ui";
import { primaryPane } from "@get-ouroboros/ouroboros-web/extend";
import { currentSnapshot, onSpokenChange, spoken, type SpokenLine, spokenShown, subscribe } from "@get-ouroboros/metalearn-client";
import { openClosedBook } from "@get-ouroboros/metalearn-protocol";
import s from "./call.module.css";

/** Scrolled this close to the end still counts as at the end. */
const END_SLACK_PX = 8;

let bar: HTMLElement;
let block: HTMLDetailsElement;
let title: HTMLElement;
let list: HTMLOListElement;
/** The lines in the list. */
let shown: SpokenLine[] = [];
/** Keep the newest line in view: until the learner scrolls up (in a call, until the next line). */
let follow = true;
let scrolled = 0;
let inCall = false;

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
	const said = spoken();
	// Without a fresh snapshot a closed-book test can't be ruled out.
	const lines = form && snapshot && said.fresh ? spokenShown(said.lines, openClosedBook(snapshot.widgets), said.sessionId) : [];
	if (!form || !lines.length) return block.remove();
	const next = bar.parentElement === form.parentElement ? bar : form;
	const moved = block.nextElementSibling !== next;
	if (moved) next.before(block);
	// Lines already listed stay as they are, so a screen reader keeps its place.
	const kept = shown.every((line, i) => lines[i]?.ts === line.ts && lines[i]?.text === line.text) ? shown.length : 0;
	const changed = kept !== shown.length || lines.length !== shown.length;
	// The last line, not a longer list: a replaced answer takes its line's place.
	const last = lines.at(-1)!;
	if (inCall && (last.ts !== shown.at(-1)?.ts || last.text !== shown.at(-1)?.text)) follow = true;
	if (!kept) list.replaceChildren();
	list.append(...lines.slice(kept).map(row));
	shown = lines;
	const heading = `Voice call transcript (${lines.length})`;
	if (title.textContent !== heading) title.textContent = heading;
	if (moved || changed) keepScroll();
}

/** A call started (the block opens) or ended (it collapses); the learner can toggle it at any time. */
export function transcriptCall(on: boolean) {
	inCall = on;
	block.open = on;
	if (!on) return;
	follow = true;
	// A block that was open already doesn't toggle.
	keepScroll();
}

/** `callBar`: the block goes above it while it is above the composer. */
export function initTranscript(callBar: HTMLElement) {
	bar = callBar;
	build();
	onSpokenChange(placeTranscript);
	onSessionSwitch(() => {
		block.open = false;
		follow = true;
	});
	subscribe(placeTranscript);
	new MutationObserver(placeTranscript).observe(document.body, { attributes: true, attributeFilter: ["data-view"] });
}
