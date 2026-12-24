// What the tutor says in a voice call: markdown as speakable text, cut into chunks for speech synthesis, what to read of
// a widget, and two sources of news (the workspace's widgets and the tutor's chat text). DOM-free.

import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { choiceLetter, partLabel, partQuestion, type QuestionSpec, type Widget, type WorkspaceSnapshot } from "@get-ouroboros/metalearn-protocol";
import { scoreLine, widgetQuestions } from "./learn.ts";

/** Said instead of a code block or a table (also what the page looks for to follow the voice there). */
export const CODE_NOTE = "There is code on the screen.";
export const TABLE_NOTE = "There is a table on the screen.";
const FORMULA_NOTE = "the formula on the screen";
/** A formula longer than this (as written) is left to the screen. */
const MAX_SPOKEN_TEX = 60;

const TEX_WORDS: Record<string, string> = {
	times: "times", cdot: "times", div: "divided by", pm: "plus or minus", le: "is at most", leq: "is at most",
	ge: "is at least", geq: "is at least", ne: "is not equal to", neq: "is not equal to", approx: "is about",
	to: "to", rightarrow: "to", infty: "infinity", in: "in", sum: "the sum of", int: "the integral of",
	log: "log", ln: "natural log", sin: "sine", cos: "cosine", tan: "tangent", circ: "degrees",
	alpha: "alpha", beta: "beta", gamma: "gamma", delta: "delta", Delta: "delta", epsilon: "epsilon", theta: "theta",
	lambda: "lambda", mu: "mu", pi: "pi", sigma: "sigma", Sigma: "sigma", phi: "phi", omega: "omega", nabla: "nabla",
};

/** A simple formula in words, or "the formula on the screen"; never raw LaTeX. */
export function speakMath(tex: string): string {
	const source = tex.trim();
	if (!source || source.length > MAX_SPOKEN_TEX) return FORMULA_NOTE;
	let t = source
		.replace(/\\(?:left|right)\b/g, "")
		.replace(/\\[,;:! ]/g, " ")
		.replace(/\\(?:text|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g, "$1")
		.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, " $1 over $2 ")
		.replace(/\\sqrt\{([^{}]*)\}/g, " the square root of $1 ")
		.replace(/\^\{?\\circ\}?/g, " degrees ")
		.replace(/\^(?:2|\{2\})/g, " squared ")
		.replace(/\^(?:3|\{3\})/g, " cubed ")
		.replace(/\^\{([^{}]*)\}|\^([A-Za-z0-9])/g, (_m, a, b) => ` to the power ${a ?? b} `)
		.replace(/_\{([^{}]*)\}|_([A-Za-z0-9])/g, (_m, a, b) => ` sub ${a ?? b} `);
	let unknown = false;
	t = t.replace(/\\([A-Za-z]+)/g, (_m, name: string) => {
		if (Object.hasOwn(TEX_WORDS, name)) return ` ${TEX_WORDS[name]} `;
		unknown = true;
		return "";
	});
	if (unknown || /[\\{}&^_|#]/.test(t)) return FORMULA_NOTE;
	return t
		.replace(/=/g, " equals ")
		.replace(/\+/g, " plus ")
		.replace(/(^|[\s(])-(?=\s*[A-Za-z0-9(])/g, "$1 minus ")
		.replace(/([A-Za-z0-9)])\s*-\s*(?=[A-Za-z0-9(])/g, "$1 minus ")
		.replace(/\*/g, " times ")
		.replace(/</g, " is less than ")
		.replace(/>/g, " is greater than ")
		.replace(/\s+/g, " ")
		.trim();
}

/** `s` ending in punctuation, so the voice pauses after it. */
export function sentence(s: string): string {
	const t = s.trim();
	if (!t) return "";
	return /[.!?…:;,]["')\]]*$/.test(t) ? t : `${t}.`;
}

/** The text with every fenced code block (also an unclosed one) replaced by a note. */
function dropFences(markdown: string): string {
	const out: string[] = [];
	let fence: string | undefined;
	for (const line of markdown.split("\n")) {
		const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		if (fence) {
			if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = undefined;
		} else if (mark) {
			fence = mark;
			out.push("", CODE_NOTE, "");
		} else out.push(line);
	}
	return out.join("\n");
}

/** A table's |---| row. */
const isRule = (l = "") => l.includes("|") && l.includes("-") && /^\s*\|?[\s:|-]+\|?\s*$/.test(l);

/** The text with every table (a header row, a |---| row and its rows) replaced by a note. */
function dropTables(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.includes("|") && isRule(lines[i + 1])) {
			while (i + 1 < lines.length && lines[i + 1]!.includes("|")) i++;
			out.push("", TABLE_NOTE, "");
		} else out.push(lines[i]!);
	}
	return out.join("\n");
}

/** Markdown (with $math$) as plain text to read aloud, a line per block: a newline means "pause here". */
export function speechText(markdown: string): string {
	let text = dropTables(dropFences(markdown.replace(/\r\n?/g, "\n")));
	// Inline code and formulas are set aside so the emphasis rules below leave their underscores and stars alone.
	const kept: string[] = [];
	const keep = (s: string) => `\uE000${kept.push(s) - 1}\uE000`;
	text = text
		.replace(/(`+)([^`\n]+?)\1/g, (_m, _t, code: string) => keep(code.trim()))
		.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (_m, a, b) => keep(speakMath(a ?? b)))
		.replace(/\\\(([\s\S]+?)\\\)/g, (_m, a) => keep(speakMath(a)))
		// Pandoc's rule, so "$5 and $10" stays money.
		.replace(/(?<![\\$])\$(?![\s$])((?:\\.|[^$\n])+?)(?<![\s\\])\$(?!\d)/g, (_m, a) => keep(speakMath(a)))
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<\/?[A-Za-z][^<>\n]*>/g, " ")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt.trim() || "an image on the screen")
		.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, "$1")
		.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
		.replace(/<?https?:\/\/[^\s<>)]*[^\s<>).,;:!?]>?/g, "a link");
	const blocks: string[] = [];
	let block: string[] = [];
	let paragraph: string[] = [];
	const endSentence = () => {
		if (paragraph.length) block.push(sentence(paragraph.join(" ")));
		paragraph = [];
	};
	const flush = () => {
		endSentence();
		if (block.length) blocks.push(block.join(" "));
		block = [];
		listed = false;
	};
	// The items of a list share a block: a pause after each short one is choppy.
	let listed = false;
	let quoted = false;
	for (let line of text.split("\n")) {
		line = line.trim();
		// A quote is a block of its own.
		if (line.startsWith(">") !== quoted) flush();
		quoted = line.startsWith(">");
		line = line.replace(/^(>\s*)+/, "");
		if (!line || /^([-*_])(\s*\1){2,}$/.test(line) || /^=+$/.test(line)) {
			flush();
			continue;
		}
		const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line);
		const item = /^(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
		if (heading) {
			flush();
			paragraph.push(heading[1]!);
			flush();
		} else if (item) {
			if (listed) endSentence();
			else flush();
			listed = true;
			paragraph.push(item[1]!);
		} else paragraph.push(line);
	}
	flush();
	return blocks
		.join("\n")
		.replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
		.replace(/(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, "$1")
		.replace(/(?<!\w)_(?=[^\s_])(.+?)(?<=[^\s_])_(?!\w)/g, "$1")
		.replace(/\\([\\`*_{}[\]()#+\-.!|>~$])/g, "$1")
		.replace(/\uE000(\d+)\uE000/g, (_m, i) => kept[Number(i)] ?? "")
		.replace(/[^\S\n]+/g, " ")
		.replace(/ ?\n[ \n]*/g, "\n")
		.trim();
}

/** Where to cut a text longer than `max`: after clause punctuation, else at a space, else in the word. */
function cutAt(text: string, max: number): number {
	const head = text.slice(0, max + 1);
	for (const re of [/[,;:)—]\s+(?=[^,;:)—]*$)/, /\s+(?=\S*$)/]) {
		const m = re.exec(head);
		if (m && m.index > max / 4) return m.index + m[0].length;
	}
	return max;
}

function split(text: string, max: number): string[] {
	const out: string[] = [];
	let rest = text;
	while (rest.length > max) {
		const at = cutAt(rest, max);
		out.push(rest.slice(0, at).trim());
		rest = rest.slice(at).trim();
	}
	if (rest) out.push(rest);
	return out;
}

export interface SpeechChunk {
	text: string;
	/** It ends a block: a short silence follows before whatever is said next. */
	pause: boolean;
}

/** Cuts speakable text at newlines and sentence ends into chunks of at most `max` characters, none across a newline, the
 *  first one short (`first`) so the voice starts soon. */
export function speechChunks(text: string, { first = 120, max = 300 }: { first?: number; max?: number } = {}): SpeechChunk[] {
	return text.trim().split(/\s*\n\s*/).filter(Boolean).flatMap((block, i) => {
		const sentences = block.split(/(?<=[.!?…]["')\]]?)\s+/).filter(Boolean);
		const chunks: string[] = [];
		if (i === 0) {
			let head = sentences.shift()!;
			if (head.length > first) {
				const at = cutAt(head, first);
				sentences.unshift(head.slice(at).trim());
				head = head.slice(0, at).trim();
			}
			chunks.push(head);
		}
		let current = "";
		for (const part of sentences.flatMap((s) => split(s, max))) {
			if (current && current.length + 1 + part.length > max) {
				chunks.push(current);
				current = part;
			} else current = current ? `${current} ${part}` : part;
		}
		if (current) chunks.push(current);
		return chunks.map((c, j) => ({ text: c, pause: j === chunks.length - 1 }));
	});
}

const say = (markdown: string | undefined) => (markdown ? sentence(speechText(markdown)) : "");
/** `markdown` as speakable text on one line, to go inside a block. */
const inline = (markdown: string) => speechText(markdown).replace(/\n/g, " ");
const lettered = (choices: readonly string[]) => choices.map((c, i) => sentence(`${choiceLetter(i)}: ${inline(c)}`));
/** The choices as one block, saying first that several may be picked. */
const choiceBlock = (choices: readonly string[], multi: boolean) => [...(multi ? ["Choose all that apply."] : []), ...lettered(choices)].join(" ");

/** The blocks of a question: its prompt, then what there is to pick from. */
function questionSpeech(q: QuestionSpec): string[] {
	const out = [say(q.prompt)];
	if (q.parts) {
		q.parts.forEach((_, i) => {
			const part = partQuestion(q, i);
			out.push(sentence(`Part ${partLabel(i).replace(/[()]/g, "")}: ${inline(part.prompt)}`));
			if (part.choices) out.push(choiceBlock(part.choices, part.format === "multi_select"));
		});
		return out;
	}
	if (q.format === "match") out.push(["The categories:", ...lettered(q.choices ?? [])].join(" "), ["The items to match:", ...(q.items ?? []).map((item) => sentence(inline(item)))].join(" "));
	else if (q.format === "order") out.push(["Put these in order:", ...(q.items ?? []).map((item, i) => sentence(`${i + 1}: ${inline(item)}`))].join(" "));
	else if (q.choices) out.push(choiceBlock(q.choices, q.format === "multi_select"));
	return out;
}

/** What to say when a widget is shown. */
export function widgetShownSpeech(w: Pick<Widget, "payload">): string {
	const p = w.payload;
	let out: string[];
	if (p.kind === "exam") out = [`There is an exam of ${p.questions.length} ${p.questions.length === 1 ? "question" : "questions"} on the screen.`, say(p.instructions)];
	else if (p.kind === "question") out = [say(p.intro), ...questionSpeech(p.question)];
	else out = [say(p.intro), say(p.task), p.format === "code" || p.format === "terminal" ? "Do this one on the screen." : ""];
	return out.filter(Boolean).join("\n");
}

/** What to say when a widget is graded: the feedback; of an exam only its summary. */
export function widgetGradedSpeech(w: Pick<Widget, "payload" | "grades" | "summary">): string {
	const grades = w.grades ?? [];
	if (w.payload.kind === "exam") return say(w.summary) || (grades.length ? sentence(`Your exam is graded. ${scoreLine(grades, widgetQuestions(w).length)}`) : "");
	const verdict = { correct: "That's correct.", partial: "That's partly right.", incorrect: "That's not right yet." };
	return grades.map((g) => [verdict[g.verdict], say(g.feedback)].filter(Boolean).join(" ")).join("\n");
}

/** Where on the page something read aloud is: a widget's card, or the chat text of a turn of the tutor. */
export type SpeechSource = { widgetId: number } | { turn: number };

/** Something of a widget to read aloud: feedback on its grade, or the widget itself, newly shown or (`atStart`) open when
 *  the call began. */
export type WidgetNews = { kind: "feedback"; text: string; widgetId: number } | { kind: "shown"; text: string; widgetId: number; atStart?: true };

/** A widget's status, with the time of its grade: a new one means new feedback. */
const statusKey = (w: Widget) => (w.status === "graded" ? `graded ${w.gradedAt}` : w.status);
const shownNews = (w: Widget) => ({ kind: "shown" as const, text: widgetShownSpeech(w), widgetId: w.id });

/**
 * Turns consecutive snapshots of the call's workspace into what is news since the call began, for the widgets of the
 * call's session: feedback on newly graded ones (and again when a grade is revised), then newly shown ones, each once.
 * The first snapshot is where the call starts from: only its open widget is read.
 */
export function widgetTracker(sessionId: string): (snapshot: Pick<WorkspaceSnapshot, "widgets">) => WidgetNews[] {
	let seen: Map<number, string> | undefined;
	return (snapshot) => {
		const mine = snapshot.widgets.filter((w) => w.sessionId === sessionId);
		if (!seen) {
			seen = new Map(mine.map((w) => [w.id, statusKey(w)]));
			const open = mine.filter((w) => w.status === "open").at(-1);
			return open ? [{ ...shownNews(open), atStart: true }] : [];
		}
		const known = seen;
		const graded = mine.filter((w) => w.status === "graded" && known.get(w.id) !== statusKey(w)).toSorted((a, b) => (a.gradedAt ?? "").localeCompare(b.gradedAt ?? ""));
		const shown = mine.filter((w) => w.status === "open" && !known.has(w.id));
		for (const w of mine) known.set(w.id, statusKey(w));
		return [...graded.map((w) => ({ kind: "feedback" as const, text: widgetGradedSpeech(w), widgetId: w.id })), ...shown.map(shownNews)].filter((n) => n.text);
	};
}

/**
 * The tutor's chat text from the live session events: collected over a turn of the primary role (subagents' left out)
 * and returned, as text to read aloud, when the turn ends. Only live events may be fed to it, never a replayed history.
 */
export function chatText() {
	let text = "";
	return {
		event(e: SessionEvent, primary: string | undefined): string | undefined {
			if (!("role" in e) || e.role !== primary) return;
			if (e.type === "turn-start") text = "";
			else if (e.type === "agent" && e.event.type === "text" && !e.event.parentId) text += e.event.text;
			else if (e.type === "turn-end") {
				const done = speechText(text);
				text = "";
				return done || undefined;
			}
		},
		/** Forgets the turn so far (the connection dropped: its end may never arrive). */
		reset() {
			text = "";
		},
	};
}
