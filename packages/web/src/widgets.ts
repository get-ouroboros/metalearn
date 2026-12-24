// Inline chat widgets: the exam, question and exercise cards the tutor shows by calling the learn MCP tools. Each card
// stands in the transcript for the tool call that showed it, and is rendered from the workspace snapshot's widget.
//
// How a card gets its place: a tool renderer (setToolRenderer in upstream's extend.ts) is registered for each widget
// tool. Upstream calls it for every call of that tool by the main agent, live and while a history is replayed, and puts
// the element it returns where the tool row would have been. The renderer returns one stable card per tool call id
// (nothing for a failed call: the tutor retries it), matches it to a widget of the snapshot (by tool call id, else by
// the marker in the tool output) and renders it. The snapshot changes without a tool event, so every store change
// re-syncs the cards kept in `entries`; a card whose call is gone (the pane was cleared or rewound, another session
// was opened) drops out of `entries` on the next sync.
//
// A widget no tool call showed (the dev `/demo` command makes one) has no card in the transcript: the latest such
// widget of the viewed chat is shown as the tutor pane's foot (setPaneFoot, `updateFoot`), as an Entry like the others.
//
// The closed-book test hides the transcript before its card with upstream's setPaneCutoff (see `applyClosedBook`).
//
// Everything the model wrote (prompts, choices, feedback) is markdown rendered by upstream's renderRich, which builds
// elements and text nodes only; the learner's own text goes in with textContent. Nothing here uses innerHTML.

import { confirmDialog, el, flash, icon, renderRich, spinner, ui } from "@get-ouroboros/ouroboros-web/ui";
import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { onConnection, storageKey } from "@get-ouroboros/ouroboros-client";
import { panes, primaryPane, setPaneCutoff, setToolRenderer, type ToolCallInfo } from "@get-ouroboros/ouroboros-web/extend";
import { callScrollBusy } from "./call-scroll.ts";
import { hideFoot, showFoot } from "./foot.ts";
import { renderHighlighted } from "./highlight.ts";
import { type Answers, DONT_KNOW, isClosedBook, MAX_TERMINAL_OUTPUT, openClosedBook, SUGGESTION_FORMATS, TERMINAL_TIMEOUT_MS, terminalEnvironment, widgetMarker, VM_SCRIPT_TIMEOUT_MS, vmNodeAddress, type ExamPurpose, type ExercisePayload, type Grade, type QuestionSpec, type TerminalEntry, type VmScriptResult, type Widget, type WidgetKind } from "@get-ouroboros/metalearn-protocol";
import {
	answerKey,
	answerProgress,
	blankMessage,
	blankParts,
	canSubmitQuestion,
	buildAnswers,
	caretOnEdge,
	choiceLetter,
	commandProblem,
	cwdLabel,
	closedBookCutoffs,
	closedBookNotice,
	decodeMatch,
	decodeMulti,
	decodeOrder,
	decodeParts,
	dragPlan,
	draftKey,
	encodeMatch,
	encodeMulti,
	encodeOrder,
	encodeParts,
	partLabel,
	partQuestion,
	entryStatus,
	historyStep,
	isSubmitChord,
	isTerminalWidget,
	footWidget,
	matchWidget,
	mergeEntries,
	parseDraft,
	progressText,
	pruneDraft,
	scoreLine,
	type Span,
	stripAnsi,
	submitShortcut,
	terminalReady,
	VERDICT_LABEL,
	widgetQuestions,
	widgetSignature,
	ask,
	currentSessionId,
	currentSnapshot,
	learn,
	onSpokenChange,
	spoken,
	spokenAnswer,
	subscribe,
} from "@get-ouroboros/metalearn-client";
import type { NodeBootProgress, Vm, VmCommandResult } from "@get-ouroboros/metalearn-vm/web";
import type { VmTerminal } from "@get-ouroboros/metalearn-vm/web/term";
import s from "./widgets.module.css";

const PURPOSE_LABEL: Record<ExamPurpose, string> = { placement: "Placement quiz", checkpoint: "Checkpoint", final: "Final exam" };
const KIND_NOUN = { exam: "exam", question: "question", exercise: "exercise" } as const;
const DASH_ICON = { d: "M4.5 8h7" };
const LOCK_ICON = { d: "M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 4 0v2" };
const HELP_ICON = { d: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM6.2 6.3a1.9 1.9 0 1 1 2.7 1.7C8.3 8.3 8 8.7 8 9.3M8 11.5v.01" };
const EXPAND_ICON = { d: "M6 2.5H2.5V6M10 2.5h3.5V6M6 13.5H2.5V10M10 13.5h3.5V10" };
const COLLAPSE_ICON = { d: "M2.5 6H6V2.5M13.5 6H10V2.5M2.5 10H6v3.5M13.5 10H10v3.5" };
const UP_ICON = { d: "M8 13V3M4 7l4-4 4 4" };
const DOWN_ICON = { d: "M8 3v10M4 9l4 4 4-4" };

/** One card in the transcript, per widget tool call. */
interface Entry {
	role: Role;
	toolId: string;
	kind: WidgetKind;
	/** The tool call's result text, as of its last event. */
	output?: string;
	root: HTMLElement;
	/** What the card was last rendered from, so an unchanged one is left alone. */
	sig?: string;
	/** Made while history was replayed (or restored): it takes no focus. */
	quiet: boolean;
	focused: boolean;
	sending: boolean;
	/** The answers were accepted; the card shows them as submitted until the snapshot says so itself. */
	sentAnswers?: Answers;
	/** The pane's foot card of a widget no tool call showed (a dev demo): not in the transcript, kept by `updateFoot`. */
	foot?: boolean;
}
const entries = new Map<string, Entry>();
let counter = 0;

// --- spoken answers ---

/** What the learner said aloud for this widget in the shown chat's voice calls. */
function saidFor(w: Widget): string[] {
	const { lines, sessionId } = spoken();
	return spokenAnswer(w, lines, sessionId);
}

/** The lines as a block of an answer sheet, each the learner's own text. */
function spokenView(label: string, lines: readonly string[]): HTMLElement {
	const box = el("div", s.answer);
	box.append(el("div", s.answerLabel, label));
	for (const line of lines) box.appendChild(el("p", s.answerText)).append(el("bdi", null, line));
	return box;
}

/** Fills an open card's "What you said" block in place: rendering the form again would lose the caret and the focus. */
function paintSaid(root: HTMLElement, w: Widget) {
	const block = root.querySelector<HTMLElement>("[data-ml-said]");
	if (!block) return;
	const lines = saidFor(w);
	const key = JSON.stringify(lines);
	if (block.dataset.mlSaid === key) return;
	block.dataset.mlSaid = key;
	block.hidden = !lines.length;
	block.replaceChildren(spokenView("What you said", lines));
}

// --- drafts ---

const storageName = (workspaceId: string, widgetId: number) => storageKey(draftKey(workspaceId, widgetId));
function loadDraft(workspaceId: string, w: Widget): Answers {
	try {
		return pruneDraft(widgetQuestions(w), parseDraft(localStorage.getItem(storageName(workspaceId, w.id))));
	} catch {
		return {};
	}
}
function saveDraft(workspaceId: string, widgetId: number, values: Answers) {
	try {
		const any = Object.values(values).some((v) => v !== "");
		if (any) localStorage.setItem(storageName(workspaceId, widgetId), JSON.stringify(values));
		else localStorage.removeItem(storageName(workspaceId, widgetId));
	} catch {
		// Storage full or blocked: the draft is only a convenience.
	}
}
function dropDraft(workspaceId: string, widgetId: number) {
	try {
		localStorage.removeItem(storageName(workspaceId, widgetId));
	} catch {
		// ignore
	}
}

// --- building blocks ---

function markdown(cls: string, text: string): HTMLElement {
	const d = el("div", cls);
	renderRich(d, text, { runnable: false });
	return d;
}

/** The question's prompt row: its number (when the widget has several) and the markdown prompt. */
function promptRow(q: QuestionSpec, index: number, numbered: boolean): HTMLElement {
	const row = el("div", s.qhead);
	if (numbered) {
		const n = row.appendChild(el("span", s.qnum, String(index + 1)));
		n.setAttribute("aria-hidden", "true");
	}
	row.append(markdown(s.prompt, q.prompt));
	return row;
}

const legendText = (index: number, numbered: boolean) => (numbered ? `Question ${index + 1}` : "Question");

/** The header: the kind badge, the title, and (right) the state. */
function header(w: Widget, status: Widget["status"], title: string | undefined, titleId: string): HTMLElement {
	const head = el("div", s.head);
	const p = w.payload;
	const label = p.kind === "exam" ? PURPOSE_LABEL[p.purpose] : p.kind === "exercise" ? "Exercise" : "Question";
	head.append(el("span", s.kind, label));
	if (status === "open" && isClosedBook(p)) {
		const tag = head.appendChild(el("span", s.closed, "Closed book"));
		tag.prepend(icon(LOCK_ICON));
		tag.title = "The earlier conversation is hidden until you submit";
	}
	const state = head.appendChild(el("span", s.state));
	if (status === "submitted") state.append(spinner(), document.createTextNode("Submitted"));
	else if (status === "superseded") state.textContent = "Replaced";
	else if (status === "graded" && w.grades?.length && p.kind === "exam") state.textContent = scoreLine(w.grades, p.questions.length);
	const wrap = el("div");
	wrap.append(head);
	if (title) {
		const h = wrap.appendChild(el("h3", s.title, title));
		h.id = titleId;
	}
	return wrap;
}

// --- open widgets: the interactive form ---

/** A radio (multiple_choice) or checkbox (multi_select) per choice, showing `value`; `onPick` gets the new one. */
function choiceInputs(q: Pick<QuestionSpec, "format" | "choices">, name: string, value: string | undefined, onPick: (value: string) => void): HTMLElement {
	const multi = q.format === "multi_select";
	const list = el("div", s.choices);
	const chosen = new Set(multi ? decodeMulti(value) : []);
	(q.choices ?? []).forEach((text, i) => {
		const label = list.appendChild(el("label", s.choice));
		const input = label.appendChild(el("input"));
		input.type = multi ? "checkbox" : "radio";
		input.name = name;
		input.value = String(i);
		input.checked = multi ? chosen.has(i) : value === String(i); // never true for the don't-know sentinel
		label.append(el("span", s.letter, `${choiceLetter(i)}.`), markdown(s.choiceText, text));
		input.addEventListener("change", () => {
			if (!multi) return onPick(String(i));
			if (input.checked) chosen.add(i);
			else chosen.delete(i);
			onPick(encodeMulti(chosen));
		});
	});
	return list;
}

function multiHint(): HTMLElement {
	const hint = el("p", s.progress, "Choose every answer that applies.");
	hint.style.margin = "0 0 8px";
	return hint;
}

/** match: each item is a row with a radio group of the categories as chips; a row's value is the chosen category. */
function matchInputs(q: QuestionSpec, name: string, values: Answers, onChange: () => void): HTMLElement {
	const key = answerKey(q);
	const items = q.items ?? [];
	const placed = decodeMatch(values[key], items.length, q.choices?.length);
	const grid = el("div", s.match);
	items.forEach((item, i) => {
		const row = grid.appendChild(el("div", s.matchRow));
		const head = row.appendChild(el("div", s.matchItem));
		head.append(el("span", s.matchNum, `${i + 1}.`));
		const text = head.appendChild(markdown(s.choiceText, item));
		text.id = `${name}-item${i}`;
		const group = row.appendChild(el("div", s.matchChips));
		group.setAttribute("role", "radiogroup");
		group.setAttribute("aria-labelledby", text.id);
		(q.choices ?? []).forEach((choice, c) => {
			const label = group.appendChild(el("label", s.opt));
			const input = label.appendChild(el("input", s.optInput));
			input.type = "radio";
			input.name = `${name}-${i}`;
			input.value = String(c);
			input.checked = placed[i] === c;
			label.append(el("span", s.letter, `${choiceLetter(c)}.`), markdown(s.choiceText, choice));
			input.addEventListener("change", () => {
				placed[i] = c;
				values[key] = encodeMatch(placed);
				onChange();
			});
		});
	});
	return grid;
}

/**
 * order: the items are cards in a vertical list; the learner drags them into order (Pointer Events, so mouse and touch
 * both work) or moves them with the arrow buttons or the handle's arrow keys. The answer stays "" until the first move,
 * so the untouched scrambled list can't be submitted by accident.
 */
function orderInputs(q: QuestionSpec, values: Answers, onChange: () => void): HTMLElement {
	const key = answerKey(q);
	const items = q.items ?? [];
	const initial = items.map((_, i) => i);
	const placed = decodeOrder(values[key], items.length);
	// Only a full sequence counts as moved; a partial one (a draft from the click-to-number widget) starts over.
	let moved = items.length > 0 && placed.length === items.length;
	if (!moved && placed.length) values[key] = "";
	let order = moved ? placed : [...initial];
	const box = el("div", s.order);
	const bar = box.appendChild(el("div", s.orderBar));
	bar.append(el("span", s.orderHint, "Drag the cards into order, first at the top. Or use the arrows."));
	const reset = bar.appendChild(el("button", s.reset, "Reset"));
	reset.type = "button";
	reset.dataset.mlOrder = "reset";
	const list = box.appendChild(el("div", s.orderList));
	list.setAttribute("role", "list");
	const live = box.appendChild(el("div", s.srOnly));
	live.setAttribute("aria-live", "polite");
	live.setAttribute("aria-atomic", "true");

	const cards = items.map((item, i) => {
		const card = el("div", s.orderCard);
		card.setAttribute("role", "listitem");
		card.dataset.item = String(i);
		const handle = card.appendChild(el("button", s.handle));
		handle.type = "button";
		handle.dataset.mlOrder = "item";
		const grip = handle.appendChild(el("span", s.grip, "⋮⋮"));
		grip.setAttribute("aria-hidden", "true");
		const badge = card.appendChild(el("span", s.badge));
		badge.setAttribute("aria-hidden", "true");
		const text = card.appendChild(markdown(s.choiceText, item));
		const plain = (text.textContent ?? "").trim() || `Item ${i + 1}`;
		handle.setAttribute("aria-label", `Reorder: ${plain}. Use the up and down arrow keys to move it.`);
		const moves = card.appendChild(el("span", s.moves));
		const up = moves.appendChild(el("button", s.move));
		const down = moves.appendChild(el("button", s.move));
		up.append(icon(UP_ICON));
		down.append(icon(DOWN_ICON));
		for (const [button, label] of [[up, "Move up"], [down, "Move down"]] as const) {
			button.type = "button";
			button.dataset.mlOrder = label === "Move up" ? "up" : "down";
			button.setAttribute("aria-label", `${label}: ${plain}`);
		}
		return { card, handle, badge, up, down, plain };
	});

	const render = () => {
		list.dataset.moved = String(moved);
		order.forEach((i, at) => {
			const c = cards[i]!;
			if (list.children[at] !== c.card) list.insertBefore(c.card, list.children[at] ?? null);
			c.badge.textContent = String(at + 1);
			// data-edge keeps the arrow at an end disabled when lock() or "I don't know" re-enable the controls.
			c.up.toggleAttribute("data-edge", at === 0);
			c.down.toggleAttribute("data-edge", at === order.length - 1);
			for (const b of [c.up, c.down]) b.disabled = c.handle.disabled || b.hasAttribute("data-edge");
		});
	};
	/** Puts item `i` at position `to`, records the answer and tells the learner (screen readers) where it went. */
	const moveTo = (i: number, to: number) => {
		const from = order.indexOf(i);
		if (to < 0 || to >= order.length || from < 0) return;
		if (to !== from) {
			order.splice(from, 1);
			order.splice(to, 0, i);
			live.textContent = `Moved ${cards[i]!.plain} to position ${to + 1} of ${order.length}`;
		}
		moved = true;
		values[key] = encodeOrder(order);
		render();
		onChange();
	};

	cards.forEach((c, i) => {
		/** Moves the item one place; focus follows to the arrow pressed, or the handle when that arrow is now disabled. */
		const step = (by: -1 | 1, from: HTMLButtonElement) => {
			// A key press during a drag would leave the drag's positions stale; the drag gives way.
			finish(false);
			const to = order.indexOf(i) + by;
			if (to < 0 || to >= order.length) return;
			moveTo(i, to);
			(from.disabled ? c.handle : from).focus();
		};
		c.up.addEventListener("click", () => step(-1, c.up));
		c.down.addEventListener("click", () => step(1, c.down));
		c.handle.addEventListener("keydown", (e) => {
			if (c.handle.disabled || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
			e.preventDefault();
			step(e.key === "ArrowUp" ? -1 : 1, c.handle);
		});
	});

	// Dragging, one card at a time per list: the card follows the pointer, the cards it passes shift out of the way, and
	// the drop reorders. A mouse drags the whole card; touch and pen only the handle, so a swipe on a card still scrolls.
	let drag: { id: number; i: number; startY: number; y: number; listTop: number; from: number; target: number; rects: Span[]; shift: number } | null = null;
	/** Lays the cards out for the pointer at `y` (viewport), the list's own movement since the drag began included. */
	const follow = (y: number) => {
		if (!drag) return;
		drag.y = y;
		const raw = y - drag.startY + (drag.listTop - list.getBoundingClientRect().top);
		const { dy, target } = dragPlan(drag.rects, drag.from, raw);
		const { i, from, shift } = drag;
		drag.target = target;
		cards[i]!.card.style.transform = `translateY(${dy}px) scale(1.02)`;
		order.forEach((o, at) => {
			if (o === i) return;
			const by = at > from && at <= target ? -shift : at < from && at >= target ? shift : 0;
			cards[o]!.card.style.transform = by ? `translateY(${by}px)` : "";
		});
	};
	// Scrolling (a wheel mid-drag) moves the list under a still pointer, and no pointermove follows: re-plan on scroll.
	// A list removed mid-drag (the card re-rendered) gets no pointerup or lostpointercapture: end the drag here instead.
	const onScroll = () => {
		if (!list.isConnected) finish(false);
		else if (drag) follow(drag.y);
	};
	/** Set by a drop that moved the card: the click that follows the pointerup is swallowed (not a link activation). */
	let dropped = false;
	const finish = (commit: boolean) => {
		if (!drag) return;
		const { id, i, from, target } = drag;
		drag = null;
		document.removeEventListener("scroll", onScroll, true);
		if (list.hasPointerCapture(id)) list.releasePointerCapture(id);
		for (const o of cards) {
			o.card.style.transform = "";
			o.card.classList.remove(s.shifting!, s.dragging!);
		}
		// Controls disabled mid-drag ("I don't know", offline, sending) drop the move.
		if (!commit || cards[i]!.handle.disabled) return;
		if (target !== from) {
			dropped = true;
			setTimeout(() => (dropped = false));
			moveTo(i, target);
		}
		// pointerdown's preventDefault kept focus off the handle; put it there so the arrow keys work next.
		cards[i]!.handle.focus({ preventScroll: true });
	};
	list.addEventListener("pointerdown", (e) => {
		if (drag || (e.pointerType === "mouse" && e.button !== 0)) return;
		const at = e.target instanceof Element ? e.target : null;
		const card = at?.closest<HTMLElement>(`.${s.orderCard}`);
		const c = card ? cards[Number(card.dataset.item)] : undefined;
		if (!c || c.handle.disabled || at?.closest(`.${s.moves}`) || (e.pointerType !== "mouse" && !at?.closest(`.${s.handle}`))) return;
		e.preventDefault();
		try {
			list.setPointerCapture(e.pointerId);
		} catch {
			return;
		}
		const i = Number(card!.dataset.item);
		const rects = order.map((o) => cards[o]!.card.getBoundingClientRect());
		const from = order.indexOf(i);
		const gap = Number.parseFloat(getComputedStyle(list).rowGap) || 0;
		drag = { id: e.pointerId, i, startY: e.clientY, y: e.clientY, listTop: list.getBoundingClientRect().top, from, target: from, rects, shift: rects[from]!.height + gap };
		document.addEventListener("scroll", onScroll, { capture: true, passive: true });
		c.card.classList.add(s.dragging!);
		for (const o of cards) if (o !== c) o.card.classList.add(s.shifting!);
	});
	list.addEventListener("pointermove", (e) => { if (drag?.id === e.pointerId) follow(e.clientY); });
	// A link or image in an item's text is natively draggable (user-select: none doesn't stop that); a native drag would
	// take over the pointer and cancel ours with pointercancel, snapping the card back.
	list.addEventListener("dragstart", (e) => e.preventDefault());
	list.addEventListener("click", (e) => {
		if (!dropped) return;
		dropped = false;
		e.preventDefault();
		e.stopPropagation();
	}, true);
	list.addEventListener("pointerup", (e) => { if (drag?.id === e.pointerId) finish(true); });
	list.addEventListener("pointercancel", (e) => { if (drag?.id === e.pointerId) finish(false); });
	list.addEventListener("lostpointercapture", (e) => { if (drag?.id === e.pointerId) finish(false); });

	reset.addEventListener("click", () => {
		finish(false);
		if (!moved) return;
		moved = false;
		order = [...initial];
		values[key] = "";
		live.textContent = "Order reset";
		render();
		onChange();
	});
	render();
	return box;
}

/** Grows a textarea to its content (up to a limit), so a long answer needs no inner scrolling. */
function autosize(area: HTMLTextAreaElement) {
	// Not laid out (detached or hidden): measuring now would collapse the box.
	if (!area.isConnected || !area.scrollHeight) return;
	area.style.height = "auto";
	area.style.height = `${Math.min(area.scrollHeight + 2, 480)}px`;
}

/** The line numbers "1\n2\n...n". */
const lineNumbers = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join("\n");

/** Fills `pre` with the highlighted code; the trailing newline keeps the last empty line's height, as in a textarea. */
function paintCode(pre: HTMLElement, text: string, language: string | undefined) {
	pre.textContent = "";
	renderHighlighted(pre, text.endsWith("\n") ? `${text} ` : text, language);
}

/**
 * A code editor: line numbers and a highlighted layer under a real textarea whose text is transparent, so the caret,
 * selection and input stay native. Returns the box and the textarea (still the one input).
 */
function codeEditor(area: HTMLTextAreaElement, language: string | undefined): HTMLElement {
	const editor = el("div", s.editor);
	const gutter = el("div", s.gutter);
	gutter.setAttribute("aria-hidden", "true");
	const nums = gutter.appendChild(el("pre", s.gutterNums));
	const body = el("div", s.editorBody);
	// The layer is clipped and moved, not scrolled: a pre without scrollbars would stop short of a textarea that has them.
	const clip = el("div", s.codeClip);
	clip.setAttribute("aria-hidden", "true");
	const layer = clip.appendChild(el("pre", `${s.codeLayer} ${s.codeText}`));
	area.wrap = "off";
	body.append(clip, area);
	editor.append(gutter, body);
	let count = 0;
	const follow = () => {
		layer.style.transform = `translate(${-area.scrollLeft}px, ${-area.scrollTop}px)`;
		nums.style.transform = `translateY(${-area.scrollTop}px)`;
	};
	const paint = () => {
		paintCode(layer, area.value, language);
		const n = area.value.split("\n").length;
		if (n !== count) {
			count = n;
			nums.textContent = lineNumbers(n);
			editor.style.setProperty("--digits", String(String(n).length));
		}
		follow();
	};
	area.addEventListener("input", paint);
	area.addEventListener("scroll", follow);
	paint();
	return editor;
}

/** The read-only code of a submitted answer: line numbers and highlighting, scrolling sideways when wide. */
function codeView(text: string, language: string | undefined): HTMLElement {
	const view = el("div", s.codeView);
	const n = text.split("\n").length;
	view.style.setProperty("--digits", String(String(n).length));
	const nums = el("pre", s.viewNums, lineNumbers(n));
	nums.setAttribute("aria-hidden", "true");
	const code = el("pre", `${s.viewCode} ${s.codeText}`);
	renderHighlighted(code, text, language);
	view.append(nums, code);
	return view;
}

/** What a text question holds when nothing is typed: the starter of code and long answers, else "". */
const emptyValue = (q: QuestionSpec) => (q.starter && !q.parts?.length && (q.format === "code" || q.format === "long_answer") ? q.starter : "");

const BULB_ICON = { d: "M6 12h4M6.5 14h3M8 2a4 4 0 0 0-2 7.5V11h4V9.5A4 4 0 0 0 8 2z" };
/** The questions ("<widget id>:<question id>") whose suggestions were revealed, kept across re-renders of the card. */
const revealedSuggestions = new Set<string>();

/** A text answer; when the tutor gave suggestions, a "Suggest options" reveal and the list sit under the box. */
function textInput(q: QuestionSpec, label: string, values: Answers, onChange: () => void, onEnter?: () => void, revealKey = ""): HTMLElement {
	const field = plainTextInput(q, label, values, onChange, onEnter);
	const options = q.suggestions;
	if (!options?.length || !SUGGESTION_FORMATS.includes(q.format)) return field;
	const key = answerKey(q);
	// short_answer and long_answer: plainTextInput returns the textarea itself.
	const box = field as HTMLTextAreaElement;
	const id = `ml-suggest-${++counter}`;
	const wrap = el("div");
	wrap.append(field);
	const reveal = el("button", s.suggestBtn);
	reveal.type = "button";
	reveal.setAttribute("data-ml-suggest", "");
	reveal.setAttribute("aria-controls", id);
	reveal.append(icon(BULB_ICON), el("span", undefined, "Suggest options"));
	const panel = el("div", s.suggestPanel);
	panel.id = id;
	panel.append(el("p", s.suggestLabel, "Pick one to start from. You can edit it."));
	const list = panel.appendChild(el("div", s.suggestList));
	const buttons = options.map((text) => {
		const b = el("button", s.suggestOpt);
		b.type = "button";
		b.setAttribute("data-ml-suggest", "");
		b.setAttribute("aria-pressed", String(box.value === text));
		// Plain text, as it fills the box and shows once submitted.
		b.append(icon("check"), el("span", s.suggestText, text));
		b.addEventListener("click", () => {
			box.value = text;
			values[key] = box.value;
			onChange();
			autosize(box);
			syncPressed();
			box.focus();
		});
		list.append(b);
		return { b, text };
	});
	const syncPressed = () => {
		for (const { b, text } of buttons) b.setAttribute("aria-pressed", String(box.value === text));
	};
	box.addEventListener("input", syncPressed);
	const setOpen = (open: boolean) => {
		panel.hidden = !open;
		reveal.hidden = open;
		reveal.setAttribute("aria-expanded", String(open));
		if (open && revealKey) revealedSuggestions.add(revealKey);
	};
	reveal.addEventListener("click", () => {
		setOpen(true);
		buttons[0]?.b.focus();
	});
	setOpen(revealedSuggestions.has(revealKey));
	wrap.append(reveal, panel);
	return wrap;
}

function plainTextInput(q: QuestionSpec, label: string, values: Answers, onChange: () => void, onEnter?: () => void): HTMLElement {
	const key = answerKey(q);
	// The "I don't know" sentinel is never shown in the box; the box keeps what it had.
	const shown = values[key] === DONT_KNOW ? emptyValue(q) : (values[key] ?? "");
	const isShort = q.format === "short_answer";
	const isCode = q.format === "code";
	// A short answer is a one-line box that grows with its text; long answers and code start taller.
	const area = el("textarea", isShort ? s.input : isCode ? s.codeInput! : s.area);
	area.setAttribute("aria-label", label);
	area.rows = isShort ? 1 : isCode ? 8 : 5;
	area.value = shown;
	area.spellcheck = !isCode;
	area.addEventListener("input", () => {
		values[key] = area.value;
		onChange();
		autosize(area);
	});
	// A restored draft or starter opens at its full height, once the card is on the page (upstream appends it as soon as the renderer returns).
	if (shown) queueMicrotask(() => autosize(area));
	if (isShort && onEnter) {
		// A single question sends on Enter, like the chat composer: Shift+Enter or Option+Enter starts a new line. In an
		// exam, Enter is a plain new line, so one keypress never sends all the answers.
		area.placeholder = "Shift+Enter for a new line";
		area.enterKeyHint = "send";
		area.addEventListener("keydown", (e) => {
			// Cmd/Ctrl+Enter is left to the form's own shortcut.
			if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.isComposing) return;
			e.preventDefault();
			if (e.altKey) {
				// Browsers don't insert a new line for Option/Alt+Enter themselves.
				area.setRangeText("\n", area.selectionStart, area.selectionEnd, "end");
				area.dispatchEvent(new Event("input", { bubbles: true }));
			} else onEnter();
		});
	}
	if (!isCode) return area;
	area.autocapitalize = "off";
	area.setAttribute("autocorrect", "off");
	// Tab types a tab in the editor; Escape first lets the next Tab move on, so the keyboard is never trapped.
	let release = false;
	area.addEventListener("keydown", (e) => {
		if (e.key === "Escape") {
			release = true;
			return;
		}
		if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
		if (release) {
			release = false;
			return;
		}
		e.preventDefault();
		area.setRangeText("\t", area.selectionStart, area.selectionEnd, "end");
		area.dispatchEvent(new Event("input", { bubbles: true }));
	});
	area.addEventListener("blur", () => (release = false));
	const wrap = el("div");
	const head = wrap.appendChild(el("div", s.codeHead));
	head.append(el("span", s.lang, q.language || "code"), el("span", s.codeHint, "Tab types a tab; Esc, then Tab, moves on"));
	wrap.append(codeEditor(area, q.language));
	return wrap;
}

/**
 * A question with `parts`: a text box or choices per part under the shared statement, each labelled (a), (b), ... The
 * answer is encodeParts of every part's entry. While "I don't know" is on the inputs are disabled and keep what they held.
 */
function partsInputs(q: QuestionSpec, name: string, legend: string, values: Answers, onChange: () => void, onEnter?: () => void): HTMLElement {
	const key = answerKey(q);
	const parts = q.parts ?? [];
	const isShort = q.format === "short_answer";
	const texts = decodeParts(values[key], parts);
	const set = (i: number, value: string) => {
		texts[i] = value;
		values[key] = encodeParts(texts);
		onChange();
	};
	const list = el("div", s.parts);
	const boxes: HTMLElement[] = [];
	parts.forEach((_, i) => {
		const sub = partQuestion(q, i);
		const part = list.appendChild(el("div", s.part));
		boxes.push(part);
		const head = part.appendChild(el("div", s.qhead));
		const tag = head.appendChild(el("span", s.partTag, partLabel(i)));
		tag.setAttribute("aria-hidden", "true");
		const prompt = head.appendChild(markdown(s.prompt, sub.prompt));
		const label = `${legend}, part ${partLabel(i)}: your answer`;
		if (sub.choices) {
			if (sub.format === "multi_select") part.appendChild(multiHint()).style.margin = "0";
			const group = part.appendChild(choiceInputs(sub, `${name}-p${i}`, texts[i], (value) => set(i, value)));
			prompt.id = `${name}-p${i}-prompt`;
			group.setAttribute("role", sub.format === "multi_select" ? "group" : "radiogroup");
			group.setAttribute("aria-label", label);
			group.setAttribute("aria-describedby", prompt.id);
			return;
		}
		const area = part.appendChild(el("textarea", isShort ? s.input : s.area));
		area.setAttribute("aria-label", label);
		area.rows = isShort ? 1 : 5;
		area.value = texts[i]!;
		area.addEventListener("input", () => {
			set(i, area.value);
			autosize(area);
		});
		if (texts[i]) queueMicrotask(() => autosize(area));
		const last = i === parts.length - 1;
		// Enter moves on to the next part; in the last part it sends a single question, and is a plain new line in an
		// exam (no onEnter), like a one-part answer.
		if (isShort && (!last || onEnter)) {
			area.enterKeyHint = last ? "send" : "next";
			area.addEventListener("keydown", (e) => {
				if (e.key !== "Enter" || e.shiftKey || e.metaKey || e.ctrlKey || e.isComposing) return;
				e.preventDefault();
				if (e.altKey) {
					area.setRangeText("\n", area.selectionStart, area.selectionEnd, "end");
					area.dispatchEvent(new Event("input", { bubbles: true }));
				} else if (!last) {
					const next = boxes[i + 1];
					(next?.querySelector<HTMLElement>("input:checked") ?? next?.querySelector<HTMLElement>("textarea, input"))?.focus();
				} else onEnter!();
			});
		}
	});
	return list;
}

/** Adds the "I don't know" checkbox under a question's inputs; checking it answers DONT_KNOW and disables the inputs. */
function addDontKnow(q: QuestionSpec, body: HTMLElement, values: Answers, onChange: () => void) {
	const key = answerKey(q);
	// The answer's own controls, taken before the checkbox joins them.
	const controls = [...body.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>("input, textarea, button[data-ml-order], button[data-ml-suggest]")];
	// What the question held before "I don't know" was checked, restored on uncheck.
	let previous = values[key] === DONT_KNOW ? emptyValue(q) : (values[key] ?? "");
	const apply = (on: boolean) => {
		for (const c of controls) {
			c.toggleAttribute("data-dk", on);
			c.disabled = on || c.hasAttribute("data-edge");
		}
	};
	const label = el("label", s.dontKnow);
	const box = label.appendChild(el("input"));
	box.type = "checkbox";
	box.checked = values[key] === DONT_KNOW;
	label.append(document.createTextNode("I don't know"));
	box.addEventListener("change", () => {
		if (box.checked) {
			if (values[key] !== DONT_KNOW) previous = values[key] ?? "";
			values[key] = DONT_KNOW;
		} else values[key] = previous;
		apply(box.checked);
		onChange();
	});
	apply(box.checked);
	body.append(label);
}

/** One question as an input: a fieldset whose legend is the prompt. */
function questionInput(q: QuestionSpec, index: number, numbered: boolean, values: Answers, uid: string, widgetId: number, onChange: () => void, onEnter?: () => void): HTMLElement {
	const set = el("fieldset", s.question);
	const legend = set.appendChild(el("legend"));
	legend.append(promptRow(q, index, numbered));
	const body = el("div", numbered ? s.indent : undefined);
	if (q.format === "multiple_choice" || q.format === "multi_select") {
		if (q.format === "multi_select") body.append(multiHint());
		body.append(
			choiceInputs(q, `${uid}-q${index}`, values[answerKey(q)], (value) => {
				values[answerKey(q)] = value;
				onChange();
			}),
		);
	} else if (q.format === "match") body.append(matchInputs(q, `${uid}-q${index}`, values, onChange));
	else if (q.format === "order") body.append(orderInputs(q, values, onChange));
	else if (q.parts?.length) body.append(partsInputs(q, `${uid}-q${index}`, legendText(index, numbered), values, onChange, onEnter));
	else body.append(textInput(q, `${legendText(index, numbered)}: your answer`, values, onChange, onEnter, `${widgetId}:${answerKey(q)}`));
	addDontKnow(q, body, values, onChange);
	set.append(body);
	return set;
}

// --- terminal exercises ---

/** What a terminal exercise keeps across re-renders of its card: the log, what is typed and the walk through the history. */
interface TermState {
	log: TerminalEntry[];
	input: string;
	/** Where the input is in the history: commands.length is the learner's own text (`draft`). */
	pos: number;
	draft: string;
	/** What the host terminal is busy with (a command, or a reset), if anything. */
	busy: false | "running" | "resetting";
	error: string;
	/** Entries up to this seq are cleared from view (Ctrl+L); the log itself stays. */
	clearedBefore: number;
	/** After a reset (host): the seq of the last entry then. The shell starts afresh, so until an entry with a higher seq arrives the prompt
	 *  is at the start ("."), and the first such entry ran there. */
	freshAfter?: number;
	/** Repaints the card's current terminal (replaced on each render). */
	paint?: () => void;
	/** The VM terminal fills the window (kept here so a re-rendered card stays expanded). */
	vmExpanded?: boolean;
}
const terminals = new Map<string, TermState>();

// --- "vm" terminal exercises ---
//
// The learner's commands run in an Alpine Linux VM in this page (packages/vm/src/web/vm.ts, loaded on first use so its 13 MB kernel is
// a chunk of its own). One VM per open widget, kept here across re-renders of the card and closed when the widget is no
// longer open or the page is left. The tutor's `setup` and `verify` scripts run in it but are never shown.

/** Where a widget's VM is: booting (`nodes` has what the panel says of each node and how far it is (0..1); `vm` once
 *  it runs and the setup is under way), failed to boot (`error`, in plain language), up but the tutor's setup failed (the
 *  exercise can't be done; the tutor has been told), or ready for commands. */
type VmState = { kind: "booting"; nodes: readonly NodeBootProgress[]; vm?: Vm } | { kind: "failed"; error: string } | { kind: "setup-failed"; vm: Vm } | { kind: "ready"; vm: Vm; terms: VmTerminal[] };

interface VmSession {
	state: VmState;
	/** Set when the VM booted afresh although the exercise had been worked on before: after a page reload, or the learner's reset. */
	restarted?: "reload" | "reset";
	/** The next logged command carries `vmRestarted`. */
	markRestart: boolean;
	/** A multi-node exercise: the tab (node index) the learner has open, kept across re-renders of the card. */
	selected: number;
	/** Entries are logged one after the other, in the order the commands finished. */
	logged: Promise<void>;
	/** Settles when booting and setup are over (never rejects). */
	ready: Promise<void>;
	closed: boolean;
}

/** The VM of a session, whatever its state (none before it runs or after it failed to boot). */
const vmOf = (v: VmSession): Vm | undefined => (v.state.kind === "failed" ? undefined : v.state.vm);
const vmSessions = new Map<string, VmSession>();

const widgetKey = (w: Pick<Widget, "workspaceId" | "id">) => `${w.workspaceId}:${w.id}`;

/** The payload of a terminal exercise that runs in the VM (undefined for host terminals and other widgets). */
const vmPayload = (w: Widget): ExercisePayload | undefined => (w.payload.kind === "exercise" && isTerminalWidget(w) && terminalEnvironment(w.payload) === "vm" ? w.payload : undefined);

/** The widget's VM session, booting the VM on first use. */
function vmSession(w: Widget, st: TermState): VmSession {
	return vmSessions.get(widgetKey(w)) ?? startVmSession(w, st, st.log.length > 0 || !!w.setupResult ? "reload" : undefined);
}

/** Boots a new VM session for the widget (the caller has closed any old one). */
function startVmSession(w: Widget, st: TermState, restarted: VmSession["restarted"]): VmSession {
	const session: VmSession = { state: { kind: "booting", nodes: (vmPayload(w)?.vmNodes ?? [""]).map((name) => ({ name, text: "Starting the Linux VM…", fraction: 0 })) }, restarted, markRestart: !!restarted, selected: 0, logged: Promise.resolve(), ready: Promise.resolve(), closed: false };
	vmSessions.set(widgetKey(w), session);
	session.ready = bootVmSession(w, st, session);
	return session;
}

/** The phases after the boot run on every node together: each shows the step's text and fraction. */
const sharedStep = (nodes: readonly { readonly name: string }[], text: string, fraction: number): NodeBootProgress[] => nodes.map((n) => ({ name: n.name, text, fraction }));

async function bootVmSession(w: Widget, st: TermState, v: VmSession): Promise<void> {
	const repaint = () => st.paint?.();
	try {
		const { bootVm } = await import("@get-ouroboros/metalearn-vm/web");
		const vm = await bootVm({
			features: vmPayload(w)?.vmFeatures,
			nodes: vmPayload(w)?.vmNodes,
			onProgress: (nodes) => {
				if (v.state.kind === "booting") v.state.nodes = nodes;
				repaint();
			},
		});
		if (v.closed) {
			vm.close();
			return;
		}
		v.state = { kind: "booting", nodes: sharedStep(vm.nodes, "Preparing the exercise…", 0.97), vm };
		// What the tutor is told: the features' provisioning output, then the setup script's.
		let result: VmScriptResult | undefined = vm.provision;
		const setup = vmPayload(w)?.setup;
		if (setup && (!result || result.ok)) {
			v.state.nodes = sharedStep(v.state.nodes, "Running the exercise's setup…", 0.97);
			repaint();
			const ran = await vm.runScript(setup, VM_SCRIPT_TIMEOUT_MS);
			result = result ? { ...ran, output: `${result.output}${ran.output}`.slice(0, MAX_TERMINAL_OUTPUT), durationMs: result.durationMs + ran.durationMs } : ran;
		}
		if (v.closed) return;
		if (result) {
			// The server keeps the first report; send ours only when it has none.
			if (!currentSnapshot()?.widgets.find((x) => x.id === w.id)?.setupResult) {
				try {
					await ask({ type: "learn.vmSetup", workspaceId: w.workspaceId, widgetId: w.id, sessionId: currentSessionId(), result });
				} catch {
					// the tutor isn't told; the learner's terminal still works when setup did
				}
			}
		}
		if (result && !result.ok) {
			v.state = { kind: "setup-failed", vm };
		} else {
			v.state.nodes = sharedStep(v.state.nodes, "Opening the terminal…", 0.97);
			repaint();
			// The xterm terminal is part of the VM chunk too.
			const { openVmTerminal } = await import("@get-ouroboros/metalearn-vm/web/term");
			// One terminal per node, all kept alive: a tab that isn't shown keeps its shell running.
			const opened = await Promise.allSettled(
				vm.nodes.map((node) =>
					openVmTerminal(node, {
						onEntry: (e) => logVmEntry(w, st, v, e, vm.nodes.length > 1 ? node.name : undefined),
						onExit: () => repaint(),
					}),
				),
			);
			const terms = opened.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
			const failed = opened.find((r): r is PromiseRejectedResult => r.status === "rejected");
			if (failed) {
				// One node's terminal failed: the others must not stay open behind the error.
				for (const term of terms) term.dispose();
				throw failed.reason;
			}
			if (v.closed) {
				for (const term of terms) term.dispose();
				return;
			}
			for (const term of terms) term.element.classList.add(s.termScreen);
			v.state = { kind: "ready", vm, terms };
		}
	} catch (e) {
		vmOf(v)?.close();
		v.state = { kind: "failed", error: e instanceof Error ? e.message : String(e) };
	}
	repaint();
}

function closeVm(key: string) {
	const v = vmSessions.get(key);
	if (!v) return;
	vmSessions.delete(key);
	v.closed = true;
	if (v.state.kind === "ready") for (const term of v.state.terms) term.dispose();
	vmOf(v)?.close();
}

/** Logs a command the learner ran in the VM's terminal (on `node`, in a multi-node exercise) for the tutor, and adds it to the card's log. */
function logVmEntry(w: Widget, st: TermState, v: VmSession, entry: VmCommandResult, node?: string) {
	v.logged = v.logged.then(async () => {
		const vmRestarted = v.markRestart;
		v.markRestart = false;
		try {
			const r = await ask<{ type: "learn.ran"; widgetId: number; entry: TerminalEntry }>({ type: "learn.log", workspaceId: w.workspaceId, widgetId: w.id, entry: { ...entry, ...(node ? { node } : {}), ...(vmRestarted ? { vmRestarted: true } : {}) } });
			st.log = mergeEntries(st.log, [r.entry]);
			st.error = "";
		} catch (e) {
			if (vmRestarted) v.markRestart = true;
			st.error = `The command ran, but it could not be logged for the tutor: ${e instanceof Error ? e.message : String(e)}`;
		}
		st.paint?.();
	});
}

/** Closes the VM of every widget that is no longer open in the snapshot. */
function reapVms(widgets: readonly Widget[]) {
	for (const key of vmSessions.keys()) {
		const w = widgets.find((x) => widgetKey(x) === key);
		if (!w || w.status !== "open") closeVm(key);
	}
}
window.addEventListener("pagehide", () => {
	for (const key of vmSessions.keys()) closeVm(key);
});

const failedScript = (output: string): VmScriptResult => ({ ok: false, output, exitCode: null, durationMs: 0 });

/** The tutor's verify script run for a submission (a failed result, with the reason, when the VM is not usable). */
async function runVerify(w: Widget, script: string): Promise<VmScriptResult> {
	const v = vmSessions.get(widgetKey(w));
	if (!v) return failedScript("The VM was not started.");
	await v.ready;
	if (v.state.kind === "failed") return failedScript(v.state.error);
	const vm = vmOf(v);
	return vm ? vm.runScript(script, VM_SCRIPT_TIMEOUT_MS) : failedScript("The VM could not start.");
}

function termState(w: Widget): TermState {
	const key = `${w.workspaceId}:${w.id}`;
	let st = terminals.get(key);
	if (!st) terminals.set(key, (st = { log: [], input: "", pos: 0, draft: "", busy: false, error: "", clearedBefore: 0 }));
	// Not walking the history (at the learner's own text): stay there as entries arrive (a restored log, another tab's).
	const atEnd = st.pos === st.log.length;
	st.log = mergeEntries(st.log, w.terminal);
	if (atEnd) st.pos = st.log.length;
	return st;
}

const commandsOf = (st: TermState) => st.log.map((e) => e.command);
const lastCwd = (log: readonly TerminalEntry[]) => log[log.length - 1]?.cwd ?? ".";
/** The directory command `e` ran in: the previous command's, or "." (the start) for the first one and after a VM restart
 *  (a fresh VM's shell starts in the home folder, whatever the old one's last directory was). */
const cwdBefore = (log: readonly TerminalEntry[], e: TerminalEntry, freshAfter?: number) => {
	// In a multi-node exercise each node's terminal has its own directory: the previous command is the node's own.
	let previous: TerminalEntry | undefined;
	for (const x of log) if (x.node === e.node && x.seq < e.seq && (!previous || x.seq > previous.seq)) previous = x;
	// A VM restart (a reload) starts every node afresh, though only the first command after it is marked.
	// A host reset closes the shell: the first command after it starts in the scratch folder.
	if (previous && freshAfter !== undefined && previous.seq <= freshAfter && e.seq > freshAfter) return ".";
	if (e.vmRestarted || previous?.shellExited || (previous && log.some((x) => x.vmRestarted && x.seq > previous.seq && x.seq < e.seq))) return ".";
	return previous?.cwd ?? ".";
};

/** One command and what it printed, as a terminal shows it; `before` is the directory it ran in. */
function termEntryView(e: TerminalEntry, before: string, home?: string): HTMLElement {
	const box = el("div", s.termEntry);
	const cmd = box.appendChild(el("div", s.termCmd));
	cmd.append(el("span", s.termPrompt, `${e.node ? `${e.node}:` : ""}${cwdLabel(before, home)} $`), el("span", s.termText, e.command));
	const output = stripAnsi(e.output).replace(/\n+$/, "");
	if (output) box.append(el("pre", s.termOut, output));
	for (const status of entryStatus(e)) {
		const line = el("div", s.termStatus, status.text);
		line.dataset.kind = status.kind;
		box.append(line);
	}
	return box;
}

/** The log pane: shows `visible()` entries (each with the directory it ran in), appending new ones and rebuilding when the view was cleared. */
function termLogPane(visible: () => TerminalEntry[], before: (e: TerminalEntry) => string, emptyText: string, home?: string): { log: HTMLElement; paint: () => void } {
	const log = el("div", s.termLog);
	log.setAttribute("role", "log");
	log.setAttribute("aria-live", "polite");
	log.setAttribute("aria-label", "Terminal output");
	log.tabIndex = 0;
	let shown: TerminalEntry[] = [];
	const hint = el("div", s.termHint, emptyText);
	const paint = () => {
		const items = visible();
		const same = shown.length <= items.length && shown.every((e, i) => items[i]!.seq === e.seq);
		if (!same) {
			log.replaceChildren();
			shown = [];
		}
		hint.remove();
		const added = items.length > shown.length || !same;
		for (let i = shown.length; i < items.length; i++) log.append(termEntryView(items[i]!, before(items[i]!), home));
		shown = items;
		if (!items.length) log.append(hint);
		if (added) log.scrollTop = log.scrollHeight;
	};
	return { log, paint };
}

/** A small round "?" button with `text` in a tooltip next to a short `label`. The tooltip shows on hover (a mouse), on keyboard focus and
 *  when the button is clicked (so touch works); Escape closes it, and it stays while the pointer is over it. */
function helpTip(label: string, text: string): HTMLElement {
	const wrap = el("span", s.help);
	const button = wrap.appendChild(el("button", s.helpBtn));
	button.type = "button";
	button.setAttribute("aria-label", "About this terminal");
	button.setAttribute("data-no-lock", "");
	button.append(icon(HELP_ICON));
	const tip = wrap.appendChild(el("div", s.helpTip, text));
	tip.id = `help-${++counter}`;
	tip.setAttribute("role", "tooltip");
	tip.hidden = true;
	button.setAttribute("aria-describedby", tip.id);
	wrap.append(el("span", s.helpLabel, label));
	/** A click keeps it open past the pointer leaving (and for touch, which has no hover). */
	let pinned = false;
	let hovered = false;
	let focused = false;
	const update = () => {
		const on = !wrap.isConnected ? false : pinned || hovered || focused;
		if (!tip.hidden === on) return;
		tip.hidden = !on;
		for (const [type, fn] of [["keydown", onKey], ["pointerdown", onDown]] as const) {
			document.removeEventListener(type, fn as EventListener);
			if (on) document.addEventListener(type, fn as EventListener);
		}
	};
	const onKey = (e: KeyboardEvent) => {
		if (!wrap.isConnected || e.key === "Escape") {
			pinned = hovered = focused = false;
			update();
		}
	};
	const onDown = (e: PointerEvent) => {
		if (wrap.isConnected && e.target instanceof Node && wrap.contains(e.target)) return;
		pinned = hovered = focused = false;
		update();
	};
	// The popover is inside the wrapper, so the pointer moving onto it does not leave the wrapper.
	wrap.addEventListener("pointerenter", (e) => {
		if (e.pointerType !== "mouse") return;
		hovered = true;
		update();
	});
	wrap.addEventListener("pointerleave", (e) => {
		if (e.pointerType !== "mouse") return;
		hovered = false;
		update();
	});
	button.addEventListener("focus", () => {
		focused = button.matches(":focus-visible");
		update();
	});
	button.addEventListener("blur", () => {
		focused = false;
		update();
	});
	button.addEventListener("click", () => {
		pinned = !pinned;
		// Closing by click closes it even while the pointer is still over it.
		if (!pinned) hovered = focused = false;
		update();
	});
	return wrap;
}

/** The row above a terminal: the help tip on the left, `extra` buttons and the reset button on the right. */
function termToolbar(label: string, description: string, extra: HTMLElement[] = []): { bar: HTMLElement; reset: HTMLButtonElement } {
	const bar = el("div", s.termBar);
	const reset = el("button", s.reset, "Reset");
	reset.type = "button";
	const actions = el("div", s.termActions);
	actions.append(...extra, reset);
	bar.append(helpTip(label, description), actions);
	return { bar, reset };
}

/** The VM's state above the terminal: why it can't run, or what the learner should know once it does. */
function paintVm(note: HTMLElement, v: VmSession) {
	const { state } = v;
	const text =
		state.kind === "booting"
			? ""
			: state.kind === "failed"
				? `${state.error} You can still submit with a note for the tutor.`
				: state.kind === "setup-failed"
					? "The exercise could not be set up in the VM. The tutor has been told and will fix it; you can't run commands until then."
					: v.restarted === "reset"
						? "You reset the Linux VM: the exercise's setup ran again and your earlier changes are gone."
						: v.restarted
						? "The Linux VM restarted (the page was reloaded): the exercise's setup ran again, and the changes you made in it earlier are gone."
						: "";
	note.hidden = !text;
	note.setAttribute("role", state.kind === "failed" || state.kind === "setup-failed" ? "alert" : "status");
	note.textContent = text;
}

/** The VM's terminal for an open vm exercise: the xterm terminal on the VM's shell, with the notices and the restart
 *  button around it. A multi-node exercise has a tab per node, each with a terminal of its own that stays alive when another
 *  tab is shown. The terminals themselves are kept in the VM session; this only places them. Entries reach the tutor as the
 *  commands finish (logVmEntry), and appear in `st.log` when the server has them. */
function vmTerminalPanel(entry: Entry, w: Widget, st: TermState, onChange: () => void): HTMLElement {
	const root = el("div", s.termWrap);
	let v = vmSession(w, st);
	const names = vmPayload(w)?.vmNodes ?? [];
	const multi = names.length > 1;
	const description =
		multi
			? `Each tab is a real terminal on one of ${names.length} Alpine Linux VMs (${names.join(", ")}) in your browser, on a private network where they reach each other by name. In each you are the user “user” (sudo works) in its home folder, and editors, pagers and full-screen programs such as vi, less and top work. Nothing in them touches your computer's files, and they can install packages with apk but reach nothing else on the internet. Each command you run is logged for your tutor, with the node it ran on. Click a terminal to type in it; Shift+Tab leaves it.`
			: "This is a real terminal on an Alpine Linux VM in your browser: you are the user “user” (sudo works) in its home folder, and editors, pagers and full-screen programs such as vi, less and top work. Nothing in it touches your computer's files, and it can install packages with apk but reaches nothing else on the internet. Each command you run is logged for your tutor. Click the terminal to type in it; Shift+Tab leaves it.";
	// View-only, so it stays usable while the card is locked.
	const expand = el("button", `${s.helpBtn} ${s.expandBtn}`);
	expand.type = "button";
	expand.setAttribute("data-no-lock", "");
	const { bar: toolbar, reset } = termToolbar("Linux VM terminal", description, [expand]);
	root.append(toolbar);
	const vmNote = root.appendChild(el("p", s.note));
	vmNote.setAttribute("role", "status");
	vmNote.hidden = true;
	const idBase = `vm-${widgetKey(w).replace(/\W/g, "-")}`;
	const tabs = multi ? root.appendChild(el("div", s.vmTabs)) : undefined;
	if (tabs) {
		tabs.setAttribute("role", "tablist");
		tabs.setAttribute("aria-label", "Nodes");
	}
	const tabButtons: HTMLButtonElement[] = [];
	const tabPanels: HTMLElement[] = [];
	const panel = root.appendChild(el("div", `${s.term} ${s.termVm}`));
	// An empty placeholder keeps the panel's size while the VM boots; the overlay on it shows the progress.
	const hint = el("div", s.termScreen);
	const overlay = el("div", s.vmBoot);
	// Each row's text is a live region (its steps are announced); each bar, outside it, is a progressbar, named and with a text value.
	const bootRows = names.length > 1 ? names : [""];
	const bootParts = bootRows.map((name) => {
		const text = el("span");
		const fill = el("span", s.vmBootFill);
		const status = el("span", s.vmBootRow);
		status.setAttribute("role", "status");
		const bar = el("span", s.vmBootBar);
		bar.setAttribute("role", "progressbar");
		bar.setAttribute("aria-label", name ? `Starting ${name}` : "Starting the Linux VM");
		bar.setAttribute("aria-valuemin", "0");
		bar.setAttribute("aria-valuemax", "100");
		bar.append(fill);
		if (!multi) {
			status.append(spinner(), text);
			overlay.append(status, bar);
		} else {
			const item = el("div", s.vmBootNode);
			status.append(el("strong", null, name), text);
			item.append(status, bar);
			overlay.append(item);
		}
		return { text, fill, bar };
	});
	if (multi) overlay.classList.add(s.vmBootMulti!);
	const exited = root.appendChild(el("div", s.termExited));
	exited.hidden = true;
	const exitedText = exited.appendChild(el("span", null, "The shell exited."));
	const restart = exited.appendChild(el("button", s.reset, "Start a new shell"));
	restart.type = "button";
	/** Terminals whose restart is under way: their button stays disabled until it settles. */
	const restarting = new Set<VmTerminal>();
	const error = root.appendChild(el("p", s.termError));
	error.setAttribute("role", "alert");

	/** Shows tab `i`. `focus`: from the keyboard, so the tab keeps the focus (the terminal does not take it). */
	const select = (i: number, focus = false) => {
		v.selected = i;
		paint();
		if (focus) tabButtons[i]?.focus();
		else if (v.state.kind === "ready") v.state.terms[i]?.focus();
	};
	if (tabs) {
		names.forEach((name, i) => {
			const b = tabs.appendChild(el("button", s.vmTab));
			b.type = "button";
			b.id = `${idBase}-tab-${i}`;
			b.setAttribute("role", "tab");
			b.setAttribute("aria-controls", `${idBase}-panel-${i}`);
			b.append(el("span", null, name), el("span", s.vmTabAddr, vmNodeAddress(i)));
			b.addEventListener("click", () => select(i));
			b.addEventListener("keydown", (e) => {
				const last = names.length - 1;
				const next = e.key === "ArrowRight" ? (i + 1) % names.length : e.key === "ArrowLeft" ? (i + last) % names.length : e.key === "Home" ? 0 : e.key === "End" ? last : undefined;
				if (next === undefined) return;
				e.preventDefault();
				select(next, true);
			});
			tabButtons.push(b);
			const p = el("div", s.vmTabPanel);
			p.id = `${idBase}-panel-${i}`;
			p.setAttribute("role", "tabpanel");
			p.setAttribute("aria-labelledby", b.id);
			tabPanels.push(p);
		});
	}

	/** Shows or hides the expanded layout. Expanded, the card goes in the browser's top layer (a popover), so no ancestor's transform or
	 *  overflow can clip it or turn `position: fixed` into something else; without popover support the fixed layout alone does it. */
	const applyExpanded = (tries = 0) => {
		const on = !!st.vmExpanded;
		root.classList.toggle(s.termExpanded!, on);
		expand.setAttribute("aria-pressed", String(on));
		const name = on ? "Collapse terminal" : "Expand terminal";
		expand.setAttribute("aria-label", name);
		expand.title = name;
		expand.replaceChildren(icon(on ? COLLAPSE_ICON : EXPAND_ICON));
		if (typeof root.showPopover !== "function") return;
		if (on) {
			if (!root.isConnected) {
				// The card is built before it is in the page; show it once it is.
				if (tries < 20 && st.paint === paint) requestAnimationFrame(() => applyExpanded(tries + 1));
				return;
			}
			if (!root.matches(":popover-open")) {
				root.popover = "manual";
				try {
					root.showPopover();
				} catch {
					root.removeAttribute("popover");
				}
			}
		} else if (root.hasAttribute("popover")) {
			if (root.matches(":popover-open")) root.hidePopover();
			root.removeAttribute("popover");
		}
	};
	expand.addEventListener("click", (e) => {
		const byKeyboard = e.detail === 0;
		st.vmExpanded = !st.vmExpanded;
		applyExpanded();
		if (byKeyboard) expand.focus();
		else if (v.state.kind === "ready") v.state.terms[Math.min(v.selected, Math.max(0, names.length - 1))]?.focus();
		// The terminal's box has a new size once the layout has settled.
		requestAnimationFrame(() => {
			if (v.state.kind === "ready") v.state.terms[Math.min(v.selected, Math.max(0, names.length - 1))]?.fit();
		});
	});

	const paint = () => {
		applyExpanded();
		// A reset replaces the session in the map; the live card follows it.
		v = vmSessions.get(widgetKey(w)) ?? v;
		paintVm(vmNote, v);
		const booting = v.state.kind === "booting" ? v.state : undefined;
		const terms = v.state.kind === "ready" ? v.state.terms : undefined;
		const selected = Math.min(v.selected, Math.max(0, names.length - 1));
		if (multi) {
			tabButtons.forEach((b, i) => {
				b.setAttribute("aria-selected", String(i === selected));
				b.tabIndex = i === selected ? 0 : -1;
				b.dataset.exited = String(!!terms?.[i]?.exited);
			});
			if (terms) {
				tabPanels.forEach((p, i) => {
					p.hidden = i !== selected;
					const term = terms[i];
					if (term && term.element.parentElement !== p) p.replaceChildren(term.element);
				});
				if (panel.firstChild !== tabPanels[0]) panel.replaceChildren(...tabPanels);
				// Fit the terminal that is shown, now that its panel has a size.
				terms[selected]?.fit();
			} else if (hint.parentElement !== panel) {
				panel.replaceChildren(hint);
			}
		} else {
			const term = terms?.[0];
			if (term) {
				if (term.element.parentElement !== panel) panel.replaceChildren(term.element);
				term.fit();
			} else if (hint.parentElement !== panel) {
				panel.replaceChildren(hint);
			}
		}
		// The overlay stays in place across repaints, so the bar's width animates.
		if (booting) {
			bootParts.forEach((part, i) => {
				const node = booting.nodes[i];
				if (!node) return;
				const percent = Math.round(Math.max(0, Math.min(1, node.fraction)) * 100);
				part.text.textContent = node.text;
				part.fill.style.width = `${percent}%`;
				part.bar.setAttribute("aria-valuenow", String(percent));
				part.bar.setAttribute("aria-valuetext", `${percent}%: ${node.text}`);
			});
			if (overlay.parentElement !== panel) panel.append(overlay);
		} else overlay.remove();
		const shown = terms?.[multi ? selected : 0];
		exited.hidden = !shown?.exited;
		exitedText.textContent = multi ? `The shell on ${names[selected]} exited.` : "The shell exited.";
		// data-busy only for the VM's own state: lock() handles offline and sending, and would keep a stale mark.
		reset.disabled = !!booting || !learn.online || entry.sending;
		reset.toggleAttribute("data-busy", !!booting);
		restart.disabled = !learn.online || (shown ? restarting.has(shown) : false);
		error.textContent = st.error;
		onChange();
	};
	st.paint = paint;
	restart.addEventListener("click", () => {
		if (v.state.kind !== "ready") return;
		const term = v.state.terms[multi ? v.selected : 0];
		if (!term || restarting.has(term)) return;
		restarting.add(term);
		paint();
		void term.restart().then(
			() => {
				// Only if its tab is still the one shown: the learner may have switched meanwhile.
				if (v.state.kind === "ready" && v.state.terms[multi ? v.selected : 0] === term) term.focus();
			},
			(e: unknown) => {
				st.error = `The shell could not be restarted: ${e instanceof Error ? e.message : String(e)}`;
			},
		).finally(() => {
			restarting.delete(term);
			paint();
		});
	});
	reset.addEventListener("click", () => {
		void (async () => {
			if (reset.disabled) return;
			const ok = await confirmDialog({
				title: "Reset the Linux VM?",
				body: "The VM restarts from scratch and the exercise's setup runs again, so the changes you made in it are lost. Your tutor still sees the commands you already ran.",
				confirmLabel: "Reset",
			});
			// The card may have been re-rendered, the widget closed or a send started while the dialog was open.
			if (!ok || !root.isConnected || entry.sending || !learn.online || vmSessions.get(widgetKey(w)) !== v || st.paint !== paint) return;
			closeVm(widgetKey(w));
			v = startVmSession(w, st, "reset");
			st.error = "";
			paint();
		})();
	});
	paint();
	return root;
}

/** The terminal of an open host exercise: the log, the command line, and the notice and errors around them. */
function terminalPanel(entry: Entry, w: Widget, st: TermState, onChange: () => void): HTMLElement {
	const root = el("div", s.termWrap);
	const limits = `No interactive programs (editors, pagers, prompts). Each command stops after ${Math.round(TERMINAL_TIMEOUT_MS / 1000)} s.`;
	const { bar: toolbar, reset } = termToolbar("Terminal on this computer", `Commands run for real on this computer, in this workspace's scratch folder, with your permissions. ${limits}`);
	root.append(toolbar);
	const panel = root.appendChild(el("div", s.term));
	const { log, paint: paintLog } = termLogPane(
		() => st.log.filter((e) => e.seq > st.clearedBefore),
		(e) => cwdBefore(st.log, e, st.freshAfter),
		"Type a command and press Enter.",
	);
	panel.append(log);
	const row = panel.appendChild(el("div", s.termRow));
	const prompt = row.appendChild(el("span", s.termPrompt));
	prompt.setAttribute("aria-hidden", "true");
	const area = row.appendChild(el("textarea", s.termInput));
	area.rows = 1;
	area.setAttribute("aria-label", "Command");
	area.setAttribute("data-ml-term", "");
	area.spellcheck = false;
	area.autocapitalize = "off";
	area.setAttribute("autocorrect", "off");
	area.setAttribute("autocomplete", "off");
	const running = row.appendChild(el("span", s.termRunning));
	running.setAttribute("role", "status");
	const error = root.appendChild(el("p", s.termError));
	error.setAttribute("role", "alert");

	const paint = () => {
		paintLog();
		const fresh = st.freshAfter !== undefined && !st.log.some((e) => e.seq > st.freshAfter!);
		prompt.textContent = `${cwdLabel(fresh ? "." : lastCwd(st.log))} $`;
		reset.disabled = !!st.busy || !learn.online || entry.sending;
		reset.toggleAttribute("data-busy", !!st.busy);
		if (area.value !== st.input) area.value = st.input;
		area.toggleAttribute("data-busy", !!st.busy);
		area.disabled = !!st.busy || !learn.online || entry.sending;
		running.replaceChildren(...(st.busy ? [spinner(), document.createTextNode(st.busy === "resetting" ? "resetting…" : "running…")] : []));
		error.textContent = st.error;
		autosize(area);
		onChange();
	};
	st.paint = paint;

	const run = async () => {
		const command = st.input;
		if (st.busy || !command.trim()) return;
		const problem = commandProblem(command);
		if (problem) {
			st.error = problem;
			paint();
			return;
		}
		const hadFocus = document.activeElement === area;
		st.busy = "running";
		st.error = "";
		paint();
		try {
			const r = await ask<{ type: "learn.ran"; widgetId: number; entry: TerminalEntry }>({ type: "learn.run", workspaceId: w.workspaceId, widgetId: w.id, command }, { timeoutMs: TERMINAL_TIMEOUT_MS + 20_000 });
			st.log = mergeEntries(st.log, [r.entry]);
			st.input = "";
			st.draft = "";
			st.pos = st.log.length;
		} catch (e) {
			st.error = e instanceof Error ? e.message : String(e);
		}
		st.busy = false;
		st.paint?.();
		if (hadFocus) terminalInput(entry.root)?.focus({ preventScroll: true });
	};

	reset.addEventListener("click", () => {
		void (async () => {
			if (st.busy) return;
			const ok = await confirmDialog({
				title: "Reset the terminal?",
				body: "The shell restarts in the scratch folder: its directory and variables are reset and the screen is cleared. Files you changed stay as they are, and your tutor still sees the commands you already ran.",
				confirmLabel: "Reset",
			});
			if (!ok || !root.isConnected || entry.sending || !learn.online || st.busy) return;
			st.busy = "resetting";
			st.error = "";
			paint();
			try {
				await ask({ type: "learn.resetTerminal", workspaceId: w.workspaceId, widgetId: w.id });
				const last = st.log[st.log.length - 1]?.seq ?? 0;
				st.clearedBefore = last;
				st.freshAfter = last;
				st.input = "";
				st.draft = "";
				st.pos = st.log.length;
			} catch (e) {
				st.error = e instanceof Error ? e.message : String(e);
			}
			st.busy = false;
			st.paint?.();
		})();
	});
	area.addEventListener("input", () => {
		st.input = area.value;
		st.pos = st.log.length;
		st.draft = area.value;
		if (st.error) {
			st.error = "";
			error.textContent = "";
		}
		autosize(area);
	});
	area.addEventListener("keydown", (e) => {
		if (e.isComposing) return;
		if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
			e.preventDefault();
			void run();
		} else if (e.key === "Enter" && e.altKey) {
			e.preventDefault();
			area.setRangeText("\n", area.selectionStart, area.selectionEnd, "end");
			area.dispatchEvent(new Event("input", { bubbles: true }));
		} else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
			const dir = e.key === "ArrowUp" ? -1 : 1;
			if (!caretOnEdge(area.value, area.selectionStart, area.selectionEnd, dir)) return;
			const commands = commandsOf(st);
			const step = historyStep(commands, st.pos, dir, st.draft);
			if (!step) return;
			e.preventDefault();
			if (st.pos === commands.length) st.draft = area.value;
			st.pos = step.pos;
			st.input = area.value = step.value;
			area.setSelectionRange(area.value.length, area.value.length);
			autosize(area);
		} else if (e.key.toLowerCase() === "l" && e.ctrlKey && !e.metaKey && !e.altKey) {
			e.preventDefault();
			st.clearedBefore = st.log[st.log.length - 1]?.seq ?? 0;
			paint();
		}
	});
	panel.addEventListener("click", (e) => {
		if (e.target === area || area.disabled) return;
		// Selecting output to copy it must not steal the focus.
		if (window.getSelection()?.toString()) return;
		area.focus({ preventScroll: true });
	});
	paint();
	queueMicrotask(() => {
		log.scrollTop = log.scrollHeight;
		autosize(area);
	});
	return root;
}

const terminalInput = (root: HTMLElement) => root.querySelector<HTMLTextAreaElement>("textarea[data-ml-term]");

/** A terminal exercise's whole log, read-only. */
function terminalReadOnly(log: readonly TerminalEntry[], home?: string): HTMLElement {
	const wrap = el("div", s.termWrap);
	const panel = wrap.appendChild(el("div", s.term));
	const pane = termLogPane(
		() => [...log],
		(e) => cwdBefore(log, e),
		"No commands were run.",
		home,
	);
	panel.append(pane.log);
	pane.paint();
	return wrap;
}

function renderOpen(entry: Entry, w: Widget): HTMLElement {
	const p = w.payload;
	const questions = widgetQuestions(w);
	const numbered = p.kind === "exam";
	const uid = `mlw${++counter}`;
	const titleId = `${uid}-title`;
	const term = isTerminalWidget(w) ? termState(w) : undefined;
	const values: Answers = {};
	for (const q of questions) {
		const init = emptyValue(q);
		if (init) values[answerKey(q)] = init;
	}
	Object.assign(values, loadDraft(w.workspaceId, w));

	const form = el("form");
	form.noValidate = true;
	const title = p.kind === "exam" ? p.title : p.kind === "exercise" ? p.title : undefined;
	form.append(header(w, "open", title, titleId));
	if (p.kind === "exam") {
		if (p.instructions) form.append(markdown(s.instructions, p.instructions));
		if (p.purpose === "placement") form.append(el("p", s.note, "It's fine to choose “I don't know” or leave a question blank. This only shows the tutor where to start."));
	}
	if ((p.kind === "question" || p.kind === "exercise") && p.intro) form.append(markdown(s.instructions, p.intro));
	if (p.kind === "exercise") {
		form.append(markdown(s.instructions, p.task));
		if (p.hint) {
			const d = el("details", s.hint);
			d.append(el("summary", null, "Show a hint"));
			d.append(markdown(s.hintBody, p.hint));
			form.append(d);
		}
	}

	const label = p.kind === "exam" ? "Submit answers" : "Submit";
	const submit = el("button", `${s.submit} ${ui.primary}`, label);
	submit.type = "submit";
	submit.dataset.primary = "";
	submit.dataset.label = label;
	submit.title = `${label} (${SHORTCUT.hint})`;
	submit.setAttribute("aria-keyshortcuts", SHORTCUT.aria);
	const progress = el("span", s.progress);
	const error = el("span", s.error);
	error.setAttribute("role", "alert");
	const refresh = () => {
		const answered = answerProgress(questions, values).answered;
		const total = questions.length;
		if (term) {
			const ready = terminalReady(term.log.length, answered === total);
			progress.textContent = ready ? `${term.log.length} ${term.log.length === 1 ? "command" : "commands"} run` : "Run a command or write a note to submit.";
			submit.disabled = !ready || !!term.busy || !learn.online || entry.sending;
			return;
		}
		progress.textContent = progressText(p.kind, questions, values);
		submit.dataset.blank = answered < total ? "1" : "";
		if (p.kind !== "exam") submit.disabled = !canSubmitQuestion(questions[0]!, values[answerKey(questions[0]!)]) || !learn.online || entry.sending;
	};
	const changed = () => {
		saveDraft(w.workspaceId, w.id, values);
		error.textContent = "";
		refresh();
	};

	if (p.kind === "exercise") {
		// The exercise's task is shown above; its answer box carries the task's own label.
		const q = questions[0]!;
		const box = el("div", s.questions);
		if (term) form.append(vmPayload(w) ? vmTerminalPanel(entry, w, term, refresh) : terminalPanel(entry, w, term, refresh));
		const set = el("fieldset", `${s.question} ${s.single}`);
		// A terminal exercise's work is its log: the box is an optional note, one line that grows.
		if (term) set.append(el("legend", s.noteLegend, "Note for the tutor (optional)"));
		else set.append(el("legend", s.srOnly, "Your answer"));
		set.append(textInput(term ? { ...q, format: "short_answer" } : q, term ? "Note for the tutor (optional)" : "Your answer", values, changed));
		addDontKnow(q, set, values, changed);
		box.append(set);
		form.append(box);
	} else {
		const list = el("div", `${s.questions}${p.kind === "question" ? ` ${s.single}` : ""}`);
		questions.forEach((q, i) => list.append(questionInput(q, i, numbered, values, uid, w.id, changed, p.kind === "question" ? () => form.requestSubmit() : undefined)));
		form.append(list);
	}

	const said = form.appendChild(el("div", `${s.response} ${s.said}`));
	said.dataset.mlSaid = "";
	said.hidden = true;
	paintSaid(form, w);

	const actions = el("div", s.actions);
	actions.append(progress, submit, error);
	form.append(actions);
	if (title) form.setAttribute("aria-labelledby", titleId);
	else form.setAttribute("aria-label", "Question from your tutor");

	form.addEventListener("submit", (e) => {
		e.preventDefault();
		void send(entry, w, questions, values, error);
	});
	refresh();
	// The refresh closure is re-run when the connection changes (see lock).
	(form as HTMLFormElement & { refresh?: () => void }).refresh = refresh;
	return form;
}

async function send(entry: Entry, w: Widget, questions: QuestionSpec[], values: Answers, error: HTMLElement) {
	if (entry.sending) return;
	const { blank } = answerProgress(questions, values);
	const term = isTerminalWidget(w) ? termState(w) : undefined;
	if (term) {
		if (term.busy) return;
		if (!terminalReady(term.log.length, blank.length === 0)) {
			error.textContent = "Run a command or write a note first.";
			return;
		}
	} else if (blank.length && w.payload.kind !== "exam" && !canSubmitQuestion(blank[0]!, values[answerKey(blank[0]!)])) {
		error.textContent = blankMessage(blank[0]!);
		return;
	}
	if (blank.length && !term) {
		const n = blank.length;
		// A single question gets here only with some of its parts written: name the others.
		const left = w.payload.kind === "exam" ? [] : blankParts(blank[0]!, values[answerKey(blank[0]!)]);
		const what = left.length ? `${left.length === 1 ? "Part" : "Parts"} ${left.join(", ")} ${left.length === 1 ? "is" : "are"} still blank.` : `${n} ${n === 1 ? "question is" : "questions are"} still blank or unfinished.`;
		const ok = await confirmDialog({
			title: "Submit with unfinished answers?",
			body: `${what} You can't change your answers after submitting.`,
			confirmLabel: "Submit anyway",
		});
		if (!ok) return;
	}
	const sessionId = currentSessionId();
	if (!sessionId) {
		error.textContent = "No session to send the answers to yet.";
		return;
	}
	const answers = buildAnswers(questions, values);
	entry.sending = true;
	error.textContent = "";
	lock(entry);
	try {
		const verifyScript = vmPayload(w)?.verify;
		let verify: VmScriptResult | undefined;
		if (verifyScript) {
			const button = entry.root.querySelector<HTMLButtonElement>("button[data-primary]");
			if (button) button.textContent = "Checking\u2026";
			verify = await runVerify(w, verifyScript);
			lock(entry);
		}
		// The last commands' learn.log may still be on its way: the server refuses them once the exercise is submitted.
		if (vmPayload(w)) await vmSessions.get(widgetKey(w))?.logged;
		await ask({ type: "learn.submit", workspaceId: w.workspaceId, widgetId: w.id, sessionId, answers, ...(verify ? { verify } : {}) }, { timeoutMs: 60_000 });
		dropDraft(w.workspaceId, w.id);
		entry.sending = false;
		entry.sentAnswers = answers;
		// Show the answers as submitted now; the snapshot that follows replaces this with the server's own.
		entry.sig = undefined;
		sync(entry, "live", currentSnapshot()?.widgets.find((x) => x.id === w.id) ?? w);
	} catch (e) {
		entry.sending = false;
		const message = e instanceof Error ? e.message : String(e);
		error.textContent = message;
		flash(message);
		lock(entry);
	}
}

/** Disables the inputs while offline or sending, and enables them again after. */
function lock(entry: Entry) {
	const locked = !learn.online || entry.sending;
	for (const c of entry.root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>("input, textarea, button")) if (!c.hasAttribute("data-no-lock")) c.disabled = locked || c.hasAttribute("data-dk") || c.hasAttribute("data-busy") || c.hasAttribute("data-edge");
	(entry.root.querySelector("form") as (HTMLFormElement & { refresh?: () => void }) | null)?.refresh?.();
	const submit = entry.root.querySelector<HTMLButtonElement>("button[data-primary]");
	if (submit) submit.textContent = entry.sending ? "Sending\u2026" : (submit.dataset.label ?? "Submit");
	entry.root.toggleAttribute("aria-busy", entry.sending);
}

// --- read-only widgets: submitted, graded, superseded ---

/** The choices at `indexes`, each as its letter and text. */
function pickedList(choices: readonly string[], indexes: Iterable<number>): HTMLElement {
	const list = el("ul", s.picked);
	for (const i of indexes) {
		const li = list.appendChild(el("li"));
		li.append(el("span", s.letter, `${choiceLetter(i)}.`), markdown(s.choiceText, choices[i] ?? `Choice ${i + 1}`));
	}
	return list;
}

/** A question's parts as a read-only list, (a), (b), ..., each with the learner's text or picks under it when `texts` is
 *  given ("Left blank" for an empty one), else with its choices, if it has any. */
function partsView(q: QuestionSpec, texts?: readonly string[]): HTMLElement {
	const list = el("div", s.parts);
	(q.parts ?? []).forEach((_, i) => {
		const { prompt, choices } = partQuestion(q, i);
		const part = list.appendChild(el("div", s.part));
		const head = part.appendChild(el("div", s.qhead));
		head.append(el("span", s.partTag, partLabel(i)), markdown(s.prompt, prompt));
		if (!texts) {
			if (choices) part.append(pickedList(choices, choices.keys()));
			return;
		}
		const value = texts[i] ?? "";
		if (!value.trim()) part.append(el("p", `${s.answerText} ${s.blank}`, "Left blank"));
		else part.append(choices ? pickedList(choices, decodeMulti(value)) : el("pre", s.answerText, value));
	});
	return list;
}

function answerView(q: QuestionSpec, value: string | undefined, note = false, said: readonly string[] = []): HTMLElement {
	// Answered aloud: what was said stands for the blank answer, under the parts when there are any.
	if (said.length) {
		const spokenBox = spokenView("Your spoken answer", said);
		if (q.parts?.length) spokenBox.firstElementChild!.after(partsView(q));
		return spokenBox;
	}
	const box = el("div", s.answer);
	box.append(el("div", s.answerLabel, note ? "Your note to the tutor" : "Your answer"));
	if (q.parts?.length) {
		// The parts are the questions, so they show whatever the answer: each with its text, or all above "I don't know".
		if (value === DONT_KNOW) box.append(partsView(q), el("p", `${s.answerText} ${s.blank}`, "I don't know"));
		else box.append(partsView(q, decodeParts(value, q.parts)));
		return box;
	}
	if (value === DONT_KNOW) {
		box.append(el("p", `${s.answerText} ${s.blank}`, "I don't know"));
		return box;
	}
	const empty = value === undefined || value.trim() === "";
	if (empty) {
		box.append(el("p", `${s.answerText} ${s.blank}`, note ? "No note" : "Left blank"));
		return box;
	}
	if (q.format === "multiple_choice" || q.format === "multi_select") {
		box.append(pickedList(q.choices ?? [], decodeMulti(value)));
		return box;
	}
	if (q.format === "match") {
		const items = q.items ?? [];
		const placed = decodeMatch(value, items.length, q.choices?.length);
		const list = box.appendChild(el("ul", `${s.picked} ${s.matchList}`));
		items.forEach((item, i) => {
			const li = list.appendChild(el("li"));
			const c = placed[i];
			li.append(el("span", s.matchNum, `${i + 1}.`), markdown(s.choiceText, item));
			// The category gets its own column beside the item (below it in a narrow answer box), so every row lines up.
			const answer = li.appendChild(el("span", s.matchAnswer));
			answer.append(el("span", s.arrow, "\u2192"));
			if (c === undefined) answer.append(el("span", s.blank, "Not placed"));
			else answer.append(el("span", s.letter, `${choiceLetter(c)}.`), markdown(s.choiceText, q.choices?.[c] ?? `Choice ${c + 1}`));
		});
		return box;
	}
	if (q.format === "order") {
		const items = q.items ?? [];
		const sequence = decodeOrder(value, items.length);
		const list = box.appendChild(el("ol", s.picked));
		sequence.forEach((i, at) => {
			const li = list.appendChild(el("li", s.ordered));
			li.append(el("span", s.badge, String(at + 1)), markdown(s.choiceText, items[i] ?? `Item ${i + 1}`));
		});
		const rest = items.map((item, i) => ({ item, i })).filter(({ i }) => !sequence.includes(i));
		if (rest.length) {
			const more = box.appendChild(el("ul", `${s.picked} ${s.unplaced}`));
			for (const { item } of rest) {
				const li = more.appendChild(el("li", s.ordered));
				li.append(el("span", s.blank, "Not placed:"), markdown(`${s.choiceText} ${s.blank}`, item));
			}
		}
		return box;
	}
	if (q.format === "code") box.append(codeView(value, q.language));
	else box.append(el("pre", s.answerText, value));
	return box;
}

/** The tutor's mark under the answer: the verdict as an icon and a word (never colour alone), then the feedback. */
function gradeView(grade: Grade): HTMLElement {
	const g = el("div", s.grade);
	const stamp = g.appendChild(el("span", s.mark));
	stamp.append(icon(grade.verdict === "correct" ? "check" : grade.verdict === "incorrect" ? "cross" : DASH_ICON));
	const body = g.appendChild(el("div", s.gradeBody));
	body.append(el("div", s.verdict, VERDICT_LABEL[grade.verdict]));
	if (grade.feedback) body.append(markdown(s.feedback, grade.feedback));
	return g;
}

/** One sheet per question: the learner's answer (`answer`), and once graded the tutor's mark below it. */
function responseView(answer: HTMLElement | undefined, grade: Grade | undefined): HTMLElement {
	const sheet = el("div", s.response);
	if (grade) sheet.dataset.verdict = grade.verdict;
	if (answer) sheet.append(answer);
	if (grade) sheet.append(gradeView(grade));
	return sheet;
}

/** `said`: what was said aloud for a graded widget with no answers on screen; an exam shows it once, for all its questions. */
function renderReadOnly(w: Widget, status: Widget["status"], said: readonly string[]): HTMLElement {
	const p = w.payload;
	const questions = widgetQuestions(w);
	const numbered = p.kind === "exam";
	const uid = `mlw${++counter}`;
	const titleId = `${uid}-title`;
	const title = p.kind === "exam" || p.kind === "exercise" ? p.title : undefined;
	const root = el("div");
	root.append(header(w, status, title, titleId));
	if (p.kind === "exam" && p.instructions) root.append(markdown(s.instructions, p.instructions));
	if ((p.kind === "question" || p.kind === "exercise") && p.intro) root.append(markdown(s.instructions, p.intro));
	if (p.kind === "exercise") root.append(markdown(s.instructions, p.task));
	const terminal = isTerminalWidget(w);
	if (terminal) root.append(terminalReadOnly(mergeEntries(terminals.get(`${w.workspaceId}:${w.id}`)?.log ?? [], w.terminal), vmPayload(w) ? "~" : undefined));
	const list = root.appendChild(el("div", `${s.questions}${p.kind === "exam" ? "" : ` ${s.single}`}`));
	questions.forEach((q, i) => {
		const set = list.appendChild(el("div", s.question));
		set.setAttribute("role", "group");
		set.setAttribute("aria-label", p.kind === "exercise" ? "Your answer" : legendText(i, numbered));
		if (p.kind !== "exercise") set.append(promptRow(q, i, numbered));
		const body = set.appendChild(el("div", numbered ? s.indent : undefined));
		const grade = status === "graded" ? w.grades?.find((g) => g.questionId === answerKey(q)) : undefined;
		if (status === "superseded") {
			if (q.parts?.length) body.append(partsView(q));
		} else if (p.kind === "exam" && said.length) {
			// No blank answer per question, but its parts are questions of their own and stay.
			if (q.parts?.length) body.append(partsView(q));
			if (grade) body.append(responseView(undefined, grade));
		} else body.append(responseView(answerView(q, w.answers?.[answerKey(q)], terminal, said), grade));
	});
	if (status === "submitted") {
		const wait = root.appendChild(el("div", s.waiting));
		wait.setAttribute("role", "status");
		wait.append(spinner(), document.createTextNode("Waiting for the tutor…"));
	}
	if (p.kind === "exam" && said.length) root.appendChild(el("div", `${s.response} ${s.said}`)).append(spokenView("Your spoken answer", said));
	if (status === "graded" && (w.summary || (p.kind === "exam" && w.grades?.length))) {
		const sum = root.appendChild(el("div", s.summary));
		if (p.kind === "exam" && w.grades?.length) sum.append(el("div", s.score, scoreLine(w.grades, p.questions.length)));
		if (w.summary) sum.append(markdown(s.feedback, w.summary));
	}
	if (status === "superseded") root.append(el("p", s.note, `Replaced by a newer ${KIND_NOUN[p.kind]}.`));
	return root;
}

// --- cards: loading, missing, and the dispatch ---

function placeholder(kind: string, missing: boolean): HTMLElement {
	const d = el("div", s.loading);
	d.setAttribute("role", "status");
	if (missing) d.append(document.createTextNode(`This ${kind} is no longer available.`));
	else d.append(spinner(), document.createTextNode(`Preparing the ${kind}…`));
	return d;
}

function focusFirst(entry: Entry) {
	const active = document.activeElement;
	// Don't take focus from something the learner is typing into.
	if (active instanceof HTMLTextAreaElement || (active instanceof HTMLInputElement && active.value)) return;
	entry.root.querySelector<HTMLElement>("input:not([disabled]), textarea:not([disabled]), button[data-ml-order='item']:not([disabled])")?.focus({ preventScroll: true });
}

/** Plays the stamp on each grade mark once; the class goes when it ends, so re-placing the card can't replay it. */
function stampMarks(root: HTMLElement) {
	for (const stamp of root.querySelectorAll<HTMLElement>(`.${s.mark}`)) {
		stamp.classList.add(s.stamped!);
		stamp.addEventListener("animationend", () => stamp.classList.remove(s.stamped!), { once: true });
	}
}

/** Renders the entry's card from the snapshot's widget (undefined: not arrived or gone). */
function sync(entry: Entry, cause: "state" | "live", widget?: Widget, missing = false) {
	const kind = entry.kind;
	let view = widget;
	if (view && entry.sentAnswers && view.status === "open") view = { ...view, status: "submitted", answers: entry.sentAnswers };
	// A terminal exercise's log arrives with every snapshot: merge it into the open card in place.
	if (view && isTerminalWidget(view)) {
		const st = termState(view);
		if (view.status === "open") st.paint?.();
	}
	// What was said changes without the widget: an open card takes it in place, a graded one is rendered with it.
	if (view?.status === "open") paintSaid(entry.root, view);
	const said = view?.status === "graded" ? saidFor(view) : [];
	const sig = view ? `${widgetSignature(view)}${JSON.stringify(said)}` : `none:${missing}`;
	if (sig === entry.sig) return;
	const wasInteractive = entry.root.querySelector("form") !== null;
	entry.sig = sig;
	const root = entry.root;
	if (!view) {
		root.dataset.state = missing ? "missing" : "loading";
		delete root.dataset.status;
		root.replaceChildren(placeholder(KIND_NOUN[kind], missing));
		root.removeAttribute("aria-label");
		return;
	}
	delete root.dataset.state;
	const prevStatus = root.dataset.status;
	root.dataset.status = view.status;
	if (view.status === "open") {
		root.replaceChildren(renderOpen(entry, view));
		lock(entry);
		if (!entry.quiet && !entry.focused && cause === "live") {
			entry.focused = true;
			focusFirst(entry);
		}
	} else {
		if (wasInteractive && root.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
		root.replaceChildren(renderReadOnly(view, view.status, said));
		// A grade arriving live on a card already on screen stamps its marks; graded cards from history stay still.
		if (cause === "live" && view.status === "graded" && prevStatus !== undefined && prevStatus !== "graded") stampMarks(root);
	}
	if (!entry.quiet) {
		root.classList.add(s.fresh!);
		root.addEventListener("animationend", () => root.classList.remove(s.fresh!), { once: true });
		// In a voice call the chat may be following what is read, or be held where the learner put it.
		if (!callScrollBusy()) root.scrollIntoView({ block: "nearest" });
	}
	entry.quiet = true;
}

// --- closed book ---

/** The cutoffs set now by role, with their keys (call, kind and text), so an unchanged one is not set again (setting rebuilds the placeholder). */
const cutoffs = new Map<Role, string>();

function closedPlaceholder(kind: Widget["payload"]["kind"], here: boolean): HTMLElement {
	const notice = el("div", s.closedNotice);
	notice.setAttribute("role", "status");
	notice.append(icon(LOCK_ICON), el("span", undefined, closedBookNotice(kind, here)));
	return notice;
}

/**
 * While a closed-book test is open, hides the transcript with upstream's setPaneCutoff (reapplied after every replay,
 * rewind and session switch) and a notice where it was. A role has one cutoff: when the test's card is in a role's
 * transcript, that role hides what is before the card (`before`, the card's tool call); otherwise (another chat's test,
 * this chat's after a rewind or clear, or not placed yet) every pane hides its whole transcript (`all`, fails closed).
 * Cleared when no test is open.
 */
function applyClosedBook(open: Widget | undefined, snapshot: ReturnType<typeof currentSnapshot>) {
	const hit = open ? [...entries.values()].find((e) => !e.foot && widgetOf(e, snapshot).widget?.id === open.id) : undefined;
	const roles = Object.values(panes).flatMap((pane) => (pane?.log ? [pane.role] : []));
	const want = closedBookCutoffs(open && { kind: open.payload.kind, sessionId: open.sessionId }, hit, roles, currentSessionId());
	for (const role of cutoffs.keys()) {
		if (want.has(role)) continue;
		setPaneCutoff(role, undefined);
		cutoffs.delete(role);
	}
	for (const [role, c] of want) {
		if (cutoffs.get(role) === c.key) continue;
		cutoffs.set(role, c.key);
		const notice = () => closedPlaceholder(c.kind, c.here);
		setPaneCutoff(role, "before" in c ? { before: c.before, placeholder: notice } : { all: true, placeholder: notice });
	}
}

let scanning = false;
/** Re-syncs the cards with the snapshot, drops those whose call is gone and applies the closed book; cheap when nothing changed. */
export function scan() {
	if (scanning) return;
	scanning = true;
	try {
		scanNow();
	} finally {
		scanning = false;
	}
}

/** The widget a card shows, and whether the snapshot has none for a call that finished (it is gone). */
function widgetOf(entry: Entry, snapshot: ReturnType<typeof currentSnapshot>): { widget?: Widget; missing: boolean } {
	const widget = snapshot ? matchWidget(snapshot.widgets, entry.toolId, entry.output) : undefined;
	return { widget, missing: !widget && !!snapshot && entry.output !== undefined };
}

/** The card on the page that shows the widget, if there is one. */
export function widgetCard(widgetId: number): HTMLElement | undefined {
	const snapshot = currentSnapshot();
	return [...entries.values()].find((e) => e.root.isConnected && widgetOf(e, snapshot).widget?.id === widgetId)?.root;
}

const FOOT_KEY = "foot";
/** The foot card; the foot slot is shared with the plan card (foot.ts), so each clears only its own element. */
let footEntry: Entry | undefined;

function clearFoot() {
	if (footEntry) {
		hideFoot(footEntry.role, footEntry.root);
		footEntry.root.remove();
	}
	footEntry = undefined;
	entries.delete(FOOT_KEY);
}

/** Keeps the pane's foot card for the viewed chat's tool-less widget (see `footWidget`), or removes it. */
function updateFoot(snapshot: ReturnType<typeof currentSnapshot>) {
	const pane = primaryPane();
	const shown = new Set<number>();
	for (const e of entries.values()) {
		const id = e.foot ? undefined : widgetOf(e, snapshot).widget?.id;
		if (id !== undefined) shown.add(id);
	}
	const w = snapshot && pane ? footWidget(snapshot.widgets, currentSessionId(), shown) : undefined;
	if (!w || !pane) {
		if (footEntry) clearFoot();
		return;
	}
	const toolId = `demo:${w.id}`;
	if (footEntry?.toolId === toolId && footEntry.role === pane.role) return;
	clearFoot();
	const root = el("section", s.card);
	root.dataset.metalearnWidgetCard = "";
	footEntry = { kind: w.payload.kind, role: pane.role, toolId, output: widgetMarker(w.id), root, quiet: false, focused: false, sending: false, foot: true };
	entries.set(FOOT_KEY, footEntry);
	showFoot(pane.role, root);
}

function scanNow() {
	const snapshot = currentSnapshot();
	const closed = learn.currentId && snapshot ? openClosedBook(snapshot.widgets) : undefined;
	// A card whose call is gone (the pane was cleared, rewound or switched to another session) goes first, so it does not
	// count as showing its widget when the foot is chosen.
	for (const [key, entry] of entries) if (!entry.foot && !entry.root.isConnected) entries.delete(key);
	updateFoot(snapshot);
	for (const entry of entries.values()) {
		const { widget, missing } = widgetOf(entry, snapshot);
		sync(entry, "live", widget, missing);
	}
	applyClosedBook(closed, snapshot);
	if (snapshot) reapVms(snapshot.widgets);
	updateBadge(snapshot?.widgets.filter((w) => w.status === "open").length ?? 0);
}

/** The tool renderer of the widget tools: the call's card (the same element on every event), nothing for a failed call. */
function renderCall(kind: WidgetKind, call: ToolCallInfo): HTMLElement | undefined {
	const key = `${call.role}:${call.id}`;
	let entry = entries.get(key);
	// The tutor retries a failed call, so it has no card.
	if (call.status === "failed") {
		entries.delete(key);
		return undefined;
	}
	if (!entry) {
		const root = el("section", s.card);
		root.dataset.metalearnWidgetCard = "";
		entry = { kind, role: call.role, toolId: call.id, root, quiet: call.replay, focused: false, sending: false };
		entries.set(key, entry);
	}
	entry.output = call.output;
	const { widget, missing } = widgetOf(entry, currentSnapshot());
	sync(entry, call.replay ? "state" : "live", widget, missing);
	// A replay shows the card without a snapshot change: the closed book must follow it.
	const snap = currentSnapshot();
	applyClosedBook(learn.currentId && snap ? openClosedBook(snap.widgets) : undefined, snap);
	return entry.root;
}

/** A widget call's card left the log. A rewind or clear: forget it and reapply the closed book at once, so a test whose
 *  card went switches its pane to the whole-transcript cutoff before the cutoff (anchored on the gone card) shows the
 *  transcript again. A replay renders the call again, with the same card. */
function callRemoved(call: ToolCallInfo) {
	if (call.replay) return;
	entries.delete(`${call.role}:${call.id}`);
	const snap = currentSnapshot();
	applyClosedBook(learn.currentId && snap ? openClosedBook(snap.widgets) : undefined, snap);
}

let badge: (n: number) => void = () => {};
/** Lets the Workspace panel show how many widgets are open. */
export function onOpenCount(fn: (n: number) => void) {
	badge = fn;
}
let lastOpen = -1;
function updateBadge(n: number) {
	if (n === lastOpen) return;
	lastOpen = n;
	badge(n);
}

const SHORTCUT = submitShortcut(navigator.platform);

/**
 * The open card a submit shortcut is for: the one holding focus or, when nothing has focus (Safari doesn't focus a
 * clicked radio or checkbox; a restored card takes no focus), the only open card on screen.
 */
function shortcutForm(): HTMLFormElement | undefined {
	const forms = [...entries.values()].map((e) => e.root.querySelector("form")).filter((f) => f !== null);
	const active = document.activeElement;
	const holder = forms.find((f) => f.contains(active));
	if (holder) return holder;
	if (active && active !== document.body && active !== document.documentElement) return undefined;
	const shown = forms.filter((f) => f.offsetParent !== null);
	return shown.length === 1 ? shown[0] : undefined;
}

/** Cmd+Enter (Ctrl+Enter elsewhere) submits an open card, as long as its Submit button would. */
function onSubmitShortcut(e: KeyboardEvent) {
	if (e.defaultPrevented || !isSubmitChord(e) || document.querySelector("dialog[open]")) return;
	const form = shortcutForm();
	if (!form) return;
	// A held chord is swallowed, so it neither re-sends after a quick failure nor types new lines.
	e.preventDefault();
	const submit = form.querySelector<HTMLButtonElement>("button[data-primary]");
	if (!e.repeat && submit && !submit.disabled) form.requestSubmit();
}

/** New speech: the cards on show take it. Unlike `scan` this drops no card: during a replay they may not be placed yet. */
function syncSpoken() {
	const snapshot = currentSnapshot();
	for (const entry of entries.values()) {
		const { widget, missing } = widgetOf(entry, snapshot);
		if (widget) sync(entry, "state", widget, missing);
	}
}

/** Registers the observers; call once at startup (after initState). */
export function initWidgets() {
	for (const kind of ["exam", "question", "exercise"] as const) setToolRenderer(`mcp__learn__show_${kind}`, (call) => renderCall(kind, call), { removed: callRemoved });
	document.addEventListener("keydown", onSubmitShortcut);
	subscribe(() => {
		scan();
		for (const entry of entries.values()) lock(entry);
	});
	onConnection(() => {
		for (const entry of entries.values()) lock(entry);
	});
	onSpokenChange(syncSpoken);
}
