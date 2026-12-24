// During a voice call the chat follows what is being read aloud: the part of the question, feedback or reply being spoken
// is brought into view, and with nothing being read the chat stays at its newest content. A learner who scrolls or types
// keeps their place until the tutor starts reading something else or they send an answer. The words are matched by
// metalearn-client (speech-match.ts). At most one at a time, as there is one call.

import { CODE_NOTE, type SpeechSource, speechTracker, TABLE_NOTE, textWords } from "@get-ouroboros/metalearn-client";
import type { primaryPane } from "@get-ouroboros/ouroboros-web/extend";

type Pane = NonNullable<ReturnType<typeof primaryPane>>;

/** Math is said in words of its own; fields hold what the learner writes. A code block in markdown is a `pre` without a
 *  class: those with one are the cards' own (submitted answers, line numbers, terminal output), which are not read. */
const SKIP = "math, pre[class], input, textarea, select, script, style";
/** A turn's box also holds the widget cards (read as their own), tool rows and footnotes. */
const SKIP_TURN = `${SKIP}, [data-metalearn-widget-card], details, button, time`;
/** Keys that scroll. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
/** How far below the log's top what is read is put, at most. */
const MARGIN_PX = 64;

/** A word of the page: in a text node, or standing for a whole code block or table. */
type PageWord = { word: string } & ({ node: Text; start: number; end: number } | { el: Element });

const shown = (el: Element) => el.checkVisibility?.({ visibilityProperty: true }) !== false || getComputedStyle(el).display === "contents";

function pageWords(root: HTMLElement, skip: string): PageWord[] {
	const out: PageWord[] = [];
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
		if (node instanceof Text) return NodeFilter.FILTER_ACCEPT;
		const el = node as Element;
		if (el.matches(skip) || !shown(el)) return NodeFilter.FILTER_REJECT;
		// What the voice says instead of reading it out (voice.ts).
		const note = el.tagName === "PRE" ? CODE_NOTE : el.tagName === "TABLE" ? TABLE_NOTE : undefined;
		if (!note) return NodeFilter.FILTER_SKIP;
		for (const { word } of textWords(note)) out.push({ word, el });
		return NodeFilter.FILTER_REJECT;
	});
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		for (const w of textWords((node as Text).data)) out.push({ ...w, node: node as Text });
	}
	return out;
}

function rangeOf(first: PageWord, last: PageWord): Range {
	const range = document.createRange();
	if ("el" in first) range.setStartBefore(first.el);
	else range.setStart(first.node, first.start);
	if ("el" in last) range.setEndAfter(last.el);
	else range.setEnd(last.node, last.end);
	return range;
}

const behavior = (): ScrollBehavior => (matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");

/** Brings `rect` into view, a little below the log's top, unless it is comfortably in view already. */
function show(log: HTMLElement, rect: DOMRect) {
	const height = log.clientHeight;
	const margin = Math.min(MARGIN_PX, height * 0.15);
	const logTop = log.getBoundingClientRect().top;
	const top = rect.top - logTop;
	// In view from its start: all of it, or, being too long for that, from near the top.
	if (top >= 0 && (rect.bottom - logTop <= height - margin || top <= margin + 1)) return;
	log.scrollTo({ top: log.scrollTop + top - margin, behavior: behavior() });
}

/** What the chat does: stays at its newest content (`landing`: a smooth scroll there is under way), follows what is read,
 *  or is held where the learner put it (`reading`: something is being read meanwhile). */
type Mode = { kind: "bottom"; landing: boolean } | { kind: "reading" } | { kind: "held"; reading: boolean };

/** Whether an event is on upstream's jump-to-latest button. */
const isJump = (e: Event) => (e.target as Element).closest("[data-q='toBottom']") !== null;

let current: { busy(): boolean } | undefined;

/** Whether a call is reading something or the learner holds the chat's place: nothing else should scroll it then. */
export const callScrollBusy = () => current?.busy() ?? false;

export function callScroll(opts: {
	pane: () => Pane | undefined;
	/** The element what is read is in, as the page has it now. */
	root: (source: SpeechSource) => HTMLElement | undefined;
}) {
	let mode: Mode = { kind: "bottom", landing: false };
	const place = speechTracker();
	const listeners = new AbortController();

	/** The pane, unless its log is off screen or shows a subagent's transcript. */
	const usable = () => {
		const pane = opts.pane();
		return pane && pane.log.clientHeight && !pane.viewing ? pane : undefined;
	};

	const isReading = () => mode.kind === "reading" || (mode.kind === "held" && mode.reading);

	function toBottom() {
		const pane = usable();
		mode = { kind: "bottom", landing: !!pane };
		if (!pane) return;
		pane.stick = true;
		pane.log.scrollTo({ top: pane.log.scrollHeight, behavior: behavior() });
	}

	function follow(source: SpeechSource, chunk: string, fresh: boolean) {
		const pane = usable();
		const root = opts.root(source);
		if (!pane || !root?.isConnected || !shown(root)) return;
		const words = pageWords(root, "turn" in source ? SKIP_TURN : SKIP);
		// Also while held, so the place is right once the chat follows again.
		const match = place.next(words.map((w) => w.word), chunk);
		if (mode.kind === "held") return;
		// Before scrolling: a pinned log would snap back down as its content grows.
		pane.stick = false;
		if (match) show(pane.log, rangeOf(words[match.first]!, words[match.last]!).getBoundingClientRect());
		else if (fresh) show(pane.log, root.getBoundingClientRect());
	}

	function hold() {
		mode = { kind: "held", reading: isReading() };
		const pane = opts.pane();
		if (pane) pane.stick = false;
	}

	/** Listens for the learner's own scrolling. By input, not scroll events: the page scrolls by itself too. */
	function listen(log: HTMLElement) {
		// The message rail and the jump-to-latest button are beside the log.
		const wrap = log.parentElement ?? log;
		const passive = { passive: true, signal: listeners.signal };
		wrap.addEventListener("wheel", (e) => e.deltaY && hold(), passive);
		wrap.addEventListener("touchmove", hold, passive);
		// On the log itself: its scrollbar.
		wrap.addEventListener("pointerdown", (e) => !isJump(e) && (e.target === log || !log.contains(e.target as Node)) && hold(), passive);
		wrap.addEventListener(
			"click",
			(e) => {
				if (log.contains(e.target as Node)) return;
				if (!isJump(e)) return hold();
				// Upstream scrolls down and pins the log. While something is read, the next chunk must not pull the learner back.
				if (isReading()) mode = { kind: "held", reading: true };
				else toBottom();
			},
			passive,
		);
		// An answer being written is not scrolled away from.
		wrap.addEventListener("input", (e) => log.contains(e.target as Node) && hold(), passive);
		document.addEventListener("keydown", (e) => SCROLL_KEYS.has(e.key) && (e.target === document.body || wrap.contains(e.target as Node)) && hold(), passive);
		// Content that arrived during a smooth scroll to the bottom leaves it short.
		log.addEventListener(
			"scrollend",
			() => {
				const pane = usable();
				if (mode.kind !== "bottom" || !mode.landing || !pane) return;
				mode.landing = false;
				pane.stick = true;
				pane.log.scrollTop = pane.log.scrollHeight;
			},
			passive,
		);
	}

	const self = { busy: () => mode.kind !== "bottom" };
	current = self;
	const pane = opts.pane();
	if (pane) listen(pane.log);
	toBottom();

	return {
		/** For a text about to be queued: called with each of its chunks as it starts playing. */
		reader(source: SpeechSource) {
			let started = false;
			return (chunk: string) => {
				const fresh = !started;
				started = true;
				if (fresh) place.reset();
				mode = mode.kind === "held" && !fresh ? { kind: "held", reading: true } : { kind: "reading" };
				follow(source, chunk, fresh);
			};
		},
		/** Nothing is being read any more. */
		idle() {
			if (mode.kind === "held") mode = { kind: "held", reading: false };
			else toBottom();
		},
		/** The learner sent an answer. */
		sent() {
			if (isReading()) mode = { kind: "reading" };
			else toBottom();
		},
		/** The call ends: the chat stays where it is. */
		dispose() {
			listeners.abort();
			if (current === self) current = undefined;
		},
	};
}
