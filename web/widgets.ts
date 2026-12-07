// Inline chat widgets: the exam, question and exercise cards the tutor shows by calling the learn MCP tools. Each card
// is rendered into the transcript right after the tool row that showed it, from the workspace snapshot's widget.
//
// How a card finds its place (this leans on upstream internals, see the notes in the report): upstream's transcript
// keeps every tool row in `panes[role].tools` (tool call id -> ToolData: the row's <details>, the call's name, output),
// and puts the rows into its turn boxes, folding consecutive calls of one tool into a "toolGroup" details and some
// runs into a "toolSummary" details. After every session state (history is replayed before it, without notifying
// observers), every live agent tool event and every snapshot, `scan` walks those tools, picks the widget ones, matches
// each to a widget of the snapshot (by tool call id, else by the marker in the tool output), and puts one element per
// tool call after the row's top-level container in its turn box, re-placing it when upstream regroups the rows.
//
// Everything the model wrote (prompts, choices, feedback) is markdown rendered by upstream's renderRich, which builds
// elements and text nodes only; the learner's own text goes in with textContent. Nothing here uses innerHTML.

import { confirmDialog } from "@get-ouroboros/ouroboros-web/src/confirm.ts";
import { flash } from "@get-ouroboros/ouroboros-web/src/connection.ts";
import { el, icon, spinner, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { onConnection, onState } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import { renderRich } from "@get-ouroboros/ouroboros-web/src/markdown.ts";
import { panes } from "@get-ouroboros/ouroboros-web/src/panes.ts";
import { storageKey } from "@get-ouroboros/ouroboros-web/src/store.ts";
import type { ToolData } from "@get-ouroboros/ouroboros-web/src/transcript.ts";
import { type Answers, DONT_KNOW, isClosedBook, isHarnessMessage, openClosedBook, SUGGESTION_FORMATS, type ExamPurpose, type Grade, type QuestionSpec, type Widget } from "../src/types.ts";
import {
	answerKey,
	answerProgress,
	blankMessage,
	buildAnswers,
	choiceLetter,
	closedBookHideCount,
	closedBookNotice,
	decodeMatch,
	decodeMulti,
	decodeOrder,
	draftKey,
	encodeMatch,
	encodeMulti,
	encodeOrder,
	matchWidget,
	parseDraft,
	planPlacement,
	progressText,
	pruneDraft,
	scoreLine,
	topLevelOf,
	VERDICT_LABEL,
	widgetQuestions,
	widgetSignature,
	widgetToolKind,
} from "./learn.ts";
import { ask, currentSessionId, currentSnapshot, learn, subscribe } from "./state.ts";
import s from "./widgets.module.css";

const PURPOSE_LABEL: Record<ExamPurpose, string> = { placement: "Placement quiz", checkpoint: "Checkpoint", final: "Final exam" };
const KIND_NOUN = { exam: "exam", question: "question", exercise: "exercise" } as const;
const DASH_ICON = { d: "M4.5 8h7" };
const LOCK_ICON = { d: "M4.5 7.5h7v6h-7zM6 7.5V5.5a2 2 0 0 1 4 0v2" };

/** One card in the transcript, per widget tool call. */
interface Entry {
	key: string;
	role: string;
	toolId: string;
	/** The tool's data when the card was made: a different one under the same id means the pane was cleared and refilled. */
	data: ToolData;
	root: HTMLElement;
	/** What the card was last rendered from, so an unchanged one is left alone. */
	sig?: string;
	/** Made while history was replayed (or restored): it takes no focus. */
	quiet: boolean;
	focused: boolean;
	sending: boolean;
	/** The answers were accepted; the card shows them as submitted until the snapshot says so itself. */
	sentAnswers?: Answers;
}
const entries = new Map<string, Entry>();
let counter = 0;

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

function choiceInputs(q: QuestionSpec, name: string, values: Answers, onChange: () => void): HTMLElement {
	const multi = q.format === "multi_select";
	const list = el("div", s.choices);
	const chosen = new Set(multi ? decodeMulti(values[answerKey(q)]) : []);
	(q.choices ?? []).forEach((text, i) => {
		const label = list.appendChild(el("label", s.choice));
		const input = label.appendChild(el("input"));
		input.type = multi ? "checkbox" : "radio";
		input.name = name;
		input.value = String(i);
		input.checked = multi ? chosen.has(i) : values[answerKey(q)] === String(i); // never true for the don't-know sentinel
		label.append(el("span", s.letter, `${choiceLetter(i)}.`), markdown(s.choiceText, text));
		input.addEventListener("change", () => {
			if (multi) {
				const next = new Set(chosen);
				if (input.checked) next.add(i);
				else next.delete(i);
				chosen.clear();
				for (const n of next) chosen.add(n);
				values[answerKey(q)] = encodeMulti(chosen);
			} else values[answerKey(q)] = String(i);
			onChange();
		});
	});
	return list;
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

/** order: each item is a toggle button; clicking an unplaced one gives it the next step, clicking a placed one takes it out. */
function orderInputs(q: QuestionSpec, values: Answers, onChange: () => void): HTMLElement {
	const key = answerKey(q);
	const items = q.items ?? [];
	const sequence = decodeOrder(values[key], items.length);
	const box = el("div", s.order);
	const bar = box.appendChild(el("div", s.orderBar));
	bar.append(el("span", s.orderHint, "Click the items in order, first to last. Click a placed item to take it out."));
	const reset = bar.appendChild(el("button", s.reset, "Reset"));
	reset.type = "button";
	reset.dataset.mlOrder = "reset";
	const list = box.appendChild(el("div", s.orderList));
	const buttons = items.map((item, i) => {
		const button = list.appendChild(el("button", s.step));
		button.type = "button";
		button.dataset.mlOrder = "item";
		const badge = button.appendChild(el("span", s.badge));
		badge.setAttribute("aria-hidden", "true");
		const text = button.appendChild(markdown(s.choiceText, item));
		// A button's name is its text; the markdown is rendered once and read back as plain text.
		const plain = (text.textContent ?? "").trim() || `Item ${i + 1}`;
		button.addEventListener("click", () => {
			const at = sequence.indexOf(i);
			if (at < 0) sequence.push(i);
			else sequence.splice(at, 1);
			values[key] = encodeOrder(sequence);
			update();
			onChange();
		});
		return { button, badge, plain };
	});
	const update = () => {
		buttons.forEach(({ button, badge, plain }, i) => {
			const at = sequence.indexOf(i);
			button.setAttribute("aria-pressed", String(at >= 0));
			button.setAttribute("aria-label", at >= 0 ? `Step ${at + 1}: ${plain}` : `Not placed: ${plain}`);
			badge.textContent = at >= 0 ? String(at + 1) : "";
		});
	};
	reset.addEventListener("click", () => {
		if (!sequence.length) return;
		sequence.length = 0;
		values[key] = "";
		update();
		onChange();
	});
	update();
	return box;
}

/** Grows a textarea to its content (up to a limit), so a long answer needs no inner scrolling. */
function autosize(area: HTMLTextAreaElement) {
	area.style.height = "auto";
	area.style.height = `${Math.min(area.scrollHeight + 2, 480)}px`;
}

/** What a text question holds when nothing is typed: the starter of code and long answers, else "". */
const emptyValue = (q: QuestionSpec) => (q.starter && (q.format === "code" || q.format === "long_answer") ? q.starter : "");

const BULB_ICON = { d: "M6 12h4M6.5 14h3M8 2a4 4 0 0 0-2 7.5V11h4V9.5A4 4 0 0 0 8 2z" };
/** The questions ("<widget id>:<question id>") whose suggestions were revealed, kept across re-renders of the card. */
const revealedSuggestions = new Set<string>();

/** A text answer; when the tutor gave suggestions, a "Suggest options" reveal and the list sit under the box. */
function textInput(q: QuestionSpec, label: string, values: Answers, onChange: () => void, onEnter?: () => void, revealKey = ""): HTMLElement {
	const field = plainTextInput(q, label, values, onChange, onEnter);
	const options = q.suggestions;
	if (!options?.length || !SUGGESTION_FORMATS.includes(q.format)) return field;
	const key = answerKey(q);
	// short_answer and long_answer: plainTextInput returns the input or textarea itself.
	const box = field as HTMLInputElement | HTMLTextAreaElement;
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
			if (box instanceof HTMLTextAreaElement) autosize(box);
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
	if (q.format === "short_answer") {
		const input = el("input", s.input);
		input.type = "text";
		input.autocomplete = "off";
		input.setAttribute("aria-label", label);
		input.value = shown;
		input.addEventListener("input", () => {
			values[key] = input.value;
			onChange();
		});
		input.addEventListener("keydown", (e) => {
			// An exam has several answers: Enter in one must not send them all; a single question sends.
			if (e.key !== "Enter" || e.isComposing) return;
			e.preventDefault();
			onEnter?.();
		});
		return input;
	}
	const isCode = q.format === "code";
	const area = el("textarea", `${s.area}${isCode ? ` ${s.code}` : ""}`);
	area.setAttribute("aria-label", label);
	area.rows = isCode ? 8 : 5;
	area.value = shown;
	area.spellcheck = !isCode;
	if (isCode) {
		area.autocapitalize = "off";
		area.setAttribute("autocorrect", "off");
	}
	area.addEventListener("input", () => {
		values[key] = area.value;
		onChange();
		autosize(area);
	});
	if (!isCode) return area;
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
	wrap.append(area);
	return wrap;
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
			c.disabled = on;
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
		body.append(choiceInputs(q, `${uid}-q${index}`, values, onChange));
		if (q.format === "multi_select") {
			const hint = el("p", s.progress, "Choose every answer that applies.");
			hint.style.margin = "0 0 8px";
			body.prepend(hint);
		}
	} else if (q.format === "match") body.append(matchInputs(q, `${uid}-q${index}`, values, onChange));
	else if (q.format === "order") body.append(orderInputs(q, values, onChange));
	else body.append(textInput(q, `${legendText(index, numbered)}: your answer`, values, onChange, onEnter, `${widgetId}:${answerKey(q)}`));
	addDontKnow(q, body, values, onChange);
	set.append(body);
	return set;
}

function renderOpen(entry: Entry, w: Widget): HTMLElement {
	const p = w.payload;
	const questions = widgetQuestions(w);
	const numbered = p.kind === "exam";
	const uid = `mlw${++counter}`;
	const titleId = `${uid}-title`;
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
	const progress = el("span", s.progress);
	const error = el("span", s.error);
	error.setAttribute("role", "alert");
	const refresh = () => {
		const answered = answerProgress(questions, values).answered;
		const total = questions.length;
		progress.textContent = progressText(p.kind, questions, values);
		submit.dataset.blank = answered < total ? "1" : "";
		if (p.kind !== "exam") submit.disabled = answered < total || !learn.online || entry.sending;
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
		const set = el("fieldset", `${s.question} ${s.single}`);
		set.append(el("legend", s.srOnly, "Your answer"));
		set.append(textInput(q, "Your answer", values, changed));
		addDontKnow(q, set, values, changed);
		box.append(set);
		form.append(box);
	} else {
		const list = el("div", `${s.questions}${p.kind === "question" ? ` ${s.single}` : ""}`);
		questions.forEach((q, i) => list.append(questionInput(q, i, numbered, values, uid, w.id, changed, p.kind === "question" ? () => form.requestSubmit() : undefined)));
		form.append(list);
	}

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
	if (blank.length && w.payload.kind !== "exam") {
		error.textContent = blankMessage(blank[0]!);
		return;
	}
	if (blank.length) {
		const n = blank.length;
		const ok = await confirmDialog({
			title: "Submit with unfinished answers?",
			body: `${n} ${n === 1 ? "question is" : "questions are"} still blank or unfinished. You can't change your answers after submitting.`,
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
		await ask({ type: "learn.submit", workspaceId: w.workspaceId, widgetId: w.id, sessionId, answers }, { timeoutMs: 60_000 });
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
	for (const c of entry.root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>("input, textarea, button")) c.disabled = locked || c.hasAttribute("data-dk");
	(entry.root.querySelector("form") as (HTMLFormElement & { refresh?: () => void }) | null)?.refresh?.();
	const submit = entry.root.querySelector<HTMLButtonElement>("button[data-primary]");
	if (submit) submit.textContent = entry.sending ? "Sending\u2026" : (submit.dataset.label ?? "Submit");
	entry.root.toggleAttribute("aria-busy", entry.sending);
}

// --- read-only widgets: submitted, graded, superseded ---

function answerView(q: QuestionSpec, value: string | undefined): HTMLElement {
	const box = el("div", s.answer);
	box.append(el("div", s.answerLabel, "Your answer"));
	if (value === DONT_KNOW) {
		box.append(el("p", `${s.answerText} ${s.blank}`, "I don't know"));
		return box;
	}
	const empty = value === undefined || value.trim() === "";
	if (empty) {
		box.append(el("p", `${s.answerText} ${s.blank}`, "Left blank"));
		return box;
	}
	if (q.format === "multiple_choice" || q.format === "multi_select") {
		const list = box.appendChild(el("ul", s.picked));
		for (const i of decodeMulti(value)) {
			const li = list.appendChild(el("li"));
			li.append(el("span", s.letter, `${choiceLetter(i)}.`), markdown(s.choiceText, q.choices?.[i] ?? `Choice ${i + 1}`));
		}
		return box;
	}
	if (q.format === "match") {
		const items = q.items ?? [];
		const placed = decodeMatch(value, items.length, q.choices?.length);
		const list = box.appendChild(el("ul", s.picked));
		items.forEach((item, i) => {
			const li = list.appendChild(el("li", s.matched));
			const c = placed[i];
			li.append(el("span", s.matchNum, `${i + 1}.`), markdown(s.choiceText, item));
			// The category stays in one piece: on a narrow card it wraps below the item as a whole.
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
			const li = list.appendChild(el("li", s.matched));
			li.append(el("span", s.badge, String(at + 1)), markdown(s.choiceText, items[i] ?? `Item ${i + 1}`));
		});
		const rest = items.map((item, i) => ({ item, i })).filter(({ i }) => !sequence.includes(i));
		if (rest.length) {
			const more = box.appendChild(el("ul", `${s.picked} ${s.unplaced}`));
			for (const { item } of rest) {
				const li = more.appendChild(el("li", s.matched));
				li.append(el("span", s.blank, "Not placed:"), markdown(`${s.choiceText} ${s.blank}`, item));
			}
		}
		return box;
	}
	box.append(el("pre", `${s.answerText}${q.format === "code" ? ` ${s.mono}` : ""}`, value));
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

/** One sheet per question: the learner's answer, and once graded the tutor's mark below it. */
function responseView(q: QuestionSpec, value: string | undefined, grade: Grade | undefined): HTMLElement {
	const sheet = el("div", s.response);
	if (grade) sheet.dataset.verdict = grade.verdict;
	sheet.append(answerView(q, value));
	if (grade) sheet.append(gradeView(grade));
	return sheet;
}

function renderReadOnly(w: Widget, status: Widget["status"]): HTMLElement {
	const p = w.payload;
	const questions = widgetQuestions(w);
	const numbered = p.kind === "exam";
	const uid = `mlw${++counter}`;
	const titleId = `${uid}-title`;
	const title = p.kind === "exam" || p.kind === "exercise" ? p.title : undefined;
	const root = el("div");
	root.append(header(w, status, title, titleId));
	if (p.kind === "exam" && p.instructions) root.append(markdown(s.instructions, p.instructions));
	if (p.kind === "exercise") root.append(markdown(s.instructions, p.task));
	const list = root.appendChild(el("div", `${s.questions}${p.kind === "exam" ? "" : ` ${s.single}`}`));
	questions.forEach((q, i) => {
		const set = list.appendChild(el("div", s.question));
		set.setAttribute("role", "group");
		set.setAttribute("aria-label", p.kind === "exercise" ? "Your answer" : legendText(i, numbered));
		if (p.kind !== "exercise") set.append(promptRow(q, i, numbered));
		const body = set.appendChild(el("div", numbered ? s.indent : undefined));
		const grade = status === "graded" ? w.grades?.find((g) => g.questionId === answerKey(q)) : undefined;
		if (status !== "superseded") body.append(responseView(q, w.answers?.[answerKey(q)], grade));
	});
	if (status === "submitted") {
		const wait = root.appendChild(el("div", s.waiting));
		wait.setAttribute("role", "status");
		wait.append(spinner(), document.createTextNode("Waiting for the tutor…"));
	}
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
	const kind = widgetToolKind(entry.data.name) ?? "exam";
	let view = widget;
	if (view && entry.sentAnswers && view.status === "open") view = { ...view, status: "submitted", answers: entry.sentAnswers };
	const sig = view ? widgetSignature(view) : `none:${missing}`;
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
		root.replaceChildren(renderReadOnly(view, view.status));
		// A grade arriving live on a card already on screen stamps its marks; graded cards from history stay still.
		if (cause === "live" && view.status === "graded" && prevStatus !== undefined && prevStatus !== "graded") stampMarks(root);
	}
	if (!entry.quiet) {
		root.classList.add(s.fresh!);
		root.addEventListener("animationend", () => root.classList.remove(s.fresh!), { once: true });
		root.scrollIntoView({ block: "nearest" });
	}
	entry.quiet = true;
}

// --- scanning the transcript ---

/** Whether every tool row inside the container is a widget tool's, so the container itself can be hidden. */
function onlyWidgetRows(container: HTMLElement, rows: ToolData[]): boolean {
	const inside = rows.filter((d) => container.contains(d.row));
	return inside.length > 0 && inside.every((d) => widgetToolKind(d.name) !== undefined);
}

// --- closed book ---

const HIDDEN = "data-metalearn-closed-book-hidden";
const NOTICE = "data-metalearn-closed-book-notice";
const notices = new WeakMap<HTMLElement, HTMLElement>();

/**
 * While a closed-book test is open, hides the log's children before the one holding the test's card (all of them when
 * the card is not in this log), and shows one notice where they were. Attribute-based, so it undoes cleanly; run on
 * every scan, since a replayed history re-renders the log. `anchor` is the child holding the card, if it is in `log`.
 */
function applyClosedBook(log: HTMLElement, open: Widget | undefined, anchor: HTMLElement | undefined) {
	const kids = [...log.children].filter((c): c is HTMLElement => c instanceof HTMLElement && !c.hasAttribute(NOTICE));
	const hidden = open ? closedBookHideCount(kids.length, anchor ? kids.indexOf(anchor) : undefined) : 0;
	kids.forEach((k, i) => k.toggleAttribute(HIDDEN, i < hidden));
	let notice = notices.get(log);
	if (!open) {
		notice?.remove();
		notices.delete(log);
		return;
	}
	if (!notice) {
		notice = el("div", s.closedNotice);
		notice.setAttribute(NOTICE, "");
		notice.setAttribute("role", "status");
		notice.append(icon(LOCK_ICON), el("span"));
		notices.set(log, notice);
	}
	// This chat is the test's when its card is here, or (before the card's tool row arrives) when the widget was shown here.
	const here = !!anchor || (open.sessionId !== undefined && open.sessionId === currentSessionId());
	const text = closedBookNotice(open.payload.kind, here);
	const span = notice.lastElementChild as HTMLElement;
	if (span.textContent !== text) span.textContent = text;
	// Right before the first visible child, else at the end.
	const first = kids[hidden];
	if (first ? notice.nextElementSibling !== first : log.lastElementChild !== notice) log.insertBefore(notice, first ?? null);
}

// --- harness messages ---

const HARNESS = "data-metalearn-harness-message";

function mark(node: Element) {
	const hide = isHarnessMessage(node.textContent ?? "");
	if (node.hasAttribute(HARNESS) !== hide) node.toggleAttribute(HARNESS, hide);
}

/**
 * Hides the chat bubbles for the messages the harness sends the tutor for the learner (the placement request, a widget's
 * submission): the cards already show them. Workaround until upstream can send a message to the agent without showing it
 * in the transcript (see HANDOFF.md). Candidates are the log's own children that are not a turn, a card or the notice,
 * and queued steers (placed inside their turn). Attribute-based and idempotent; run on every scan, since a replayed
 * history re-renders the log.
 */
function hideHarnessMessages({ log, turns }: { log: HTMLElement; turns: Map<unknown, { box: HTMLElement }> }) {
	const boxes = new Set<HTMLElement>([...turns.values()].map((t) => t.box));
	for (const child of log.children) {
		if (boxes.has(child as HTMLElement) || child.hasAttribute("data-metalearn-widget-card") || child.hasAttribute(NOTICE)) continue;
		mark(child);
	}
	for (const steer of log.querySelectorAll('[id^="steer-"]')) mark(steer);
}

let scanning = false;
/** Mounts, updates, re-places and removes the cards; idempotent, cheap when nothing changed. */
export function scan(cause: "state" | "live" = "live") {
	if (scanning) return;
	scanning = true;
	try {
		scanNow(cause);
	} finally {
		scanning = false;
	}
}

/** Pane logs already watched. */
const watched = new WeakSet<HTMLElement>();
let queued = false;
/**
 * Live tool events are not observable through extend.ts (upstream's `agent` events take the page's default path, and a
 * handler registered for that type would replace the transcript's rendering). So each pane log is watched for DOM
 * changes instead (a tool row appearing, finishing, being grouped), and a scan runs once per frame after them.
 */
function watch(log: HTMLElement) {
	if (watched.has(log)) return;
	watched.add(log);
	new MutationObserver((records) => {
		// Outside a workspace with no cards to tidy (the lobby), a scan has nothing to do: the harness sends no messages there.
		if (!learn.currentId && entries.size === 0) return;
		// Our own cards moving or changing are not events.
		if (scanning || queued || records.every((r) => [...r.addedNodes, ...r.removedNodes].every((n) => n instanceof HTMLElement && (n.hasAttribute("data-metalearn-widget-card") || n.hasAttribute(NOTICE))))) return;
		queued = true;
		requestAnimationFrame(() => {
			queued = false;
			scan("live");
		});
	}).observe(log, { childList: true, subtree: true });
}

function scanNow(cause: "state" | "live") {
	for (const pane of Object.values(panes)) if (pane?.log) watch(pane.log);
	const snapshot = currentSnapshot();
	const wid = learn.currentId;
	const seen = new Set<string>();
	const closed = wid && snapshot ? openClosedBook(snapshot.widgets) : undefined;
	const anchors = new Map<HTMLElement, HTMLElement>();
	const items: { key: string; container: HTMLElement; entry: Entry }[] = [];
	if (wid) {
		for (const [role, pane] of Object.entries(panes)) {
			if (!pane) continue;
			const rows = [...pane.tools.values()];
			for (const [toolId, data] of pane.tools) {
				if (!widgetToolKind(data.name)) continue;
				const key = `${role}:${toolId}`;
				let top: HTMLElement | undefined;
				let turnBox: HTMLElement | undefined;
				for (const turn of pane.turns.values()) {
					if (!turn.box.contains(data.row)) continue;
					turnBox = turn.box;
					top = topLevelOf<HTMLElement>(data.row, turn.box);
					break;
				}
				// The learner never sees the tutor's widget calls, only their cards; a failed call has no card (the tutor
				// retries it).
				data.row.dataset.metalearnWidget = "";
				if (top && top !== data.row) {
					if (onlyWidgetRows(top, rows)) top.dataset.metalearnWidget = "";
					else delete top.dataset.metalearnWidget;
				}
				if (data.failed || !top) continue;
				let entry = entries.get(key);
				if (entry && (entry.data !== data || !entry.root.isConnected)) {
					entry.root.remove();
					entries.delete(key);
					entry = undefined;
				}
				if (!entry) {
					const root = el("section", s.card);
					root.dataset.metalearnWidgetCard = "";
					entry = { key, role, toolId, data, root, quiet: cause === "state", focused: false, sending: false };
					entries.set(key, entry);
				}
				seen.add(key);
				const widget = snapshot ? matchWidget(snapshot.widgets, toolId, data.output) : undefined;
				sync(entry, cause, widget, !widget && !!snapshot && data.output !== undefined);
				if (closed && widget?.id === closed.id && pane.log && turnBox) {
					const child = topLevelOf<HTMLElement>(turnBox, pane.log);
					if (child) anchors.set(pane.log, child);
				}
				items.push({ key, container: top, entry });
			}
		}
	}
	// Cards whose tool call is gone (the pane was cleared) or failed.
	for (const [key, entry] of entries) {
		if (seen.has(key)) continue;
		entry.root.remove();
		entries.delete(key);
	}
	// Place each card after its container (and the earlier cards of the same container).
	for (const { key, container, after } of planPlacement(items.map((i) => ({ key: i.key, container: i.container })))) {
		const root = entries.get(key)!.root;
		const anchor = after ? entries.get(after)!.root : container;
		if (anchor.nextElementSibling !== root) anchor.after(root);
	}
	for (const pane of Object.values(panes)) {
		if (!pane?.log) continue;
		hideHarnessMessages(pane);
		applyClosedBook(pane.log, closed, anchors.get(pane.log));
	}
	updateBadge(snapshot?.widgets.filter((w) => w.status === "open").length ?? 0);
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

/** Registers the observers; call once at startup (after initState). */
export function initWidgets() {
	subscribe(() => {
		scan("live");
		for (const entry of entries.values()) lock(entry);
	});
	onState(() => scan("state"));
	onConnection(() => {
		for (const entry of entries.values()) lock(entry);
	});
}
