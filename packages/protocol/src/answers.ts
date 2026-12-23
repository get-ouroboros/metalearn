// The wire format of a learner's answers, shared by the server (the chat message, the widget_get text) and the page
// (inputs and drafts). Pure and dependency-free apart from the contract in ./types.ts, so the page can import it too.
// The decoders here are lenient (junk, duplicates and out-of-range entries are dropped); the server's strict validation
// of a submission lives in db.ts.

import { DONT_KNOW, type PartSpec, type QuestionSpec } from "./types.ts";

/** A choice letter: 0 -> A. */
export const choiceLetter = (index: number) => String.fromCharCode(65 + index);

/** A part's label: 0 -> (a). */
export const partLabel = (index: number) => `(${String.fromCharCode(97 + index)})`;

/** multi_select answers: the chosen indexes, ascending, joined with ",". */
export const encodeMulti = (indexes: Iterable<number>) => [...new Set(indexes)].toSorted((a, b) => a - b).join(",");

/** The indexes in a multi_select answer. */
export function decodeMulti(value: string | undefined): number[] {
	if (!value || value === DONT_KNOW) return [];
	return [...new Set(value.split(",").map((x) => Number.parseInt(x, 10)).filter((n) => Number.isInteger(n) && n >= 0))].toSorted((a, b) => a - b);
}

/** match answers: one entry per item, in item order, each a choice index or "" (unplaced), joined with ",". Nothing placed is "". */
export function encodeMatch(placed: readonly (number | undefined)[]): string {
	if (placed.every((c) => c === undefined)) return "";
	return placed.map((c) => (c === undefined ? "" : String(c))).join(",");
}

/** The choice each of `items` items was put into (undefined: unplaced); junk and out-of-range entries count as unplaced. */
export function decodeMatch(value: string | undefined, items: number, choices = Number.POSITIVE_INFINITY): (number | undefined)[] {
	const parts = !value || value === DONT_KNOW ? [] : value.split(",");
	return Array.from({ length: items }, (_, i) => {
		const part = parts[i]?.trim() ?? "";
		if (!/^\d+$/.test(part)) return undefined;
		const n = Number.parseInt(part, 10);
		return n < choices ? n : undefined;
	});
}

/** order answers: the item indexes in the learner's sequence, joined with ",". Nothing placed is "". */
export const encodeOrder = (sequence: readonly number[]) => sequence.join(",");

/** The sequence in an order answer, given the number of items: junk, duplicates and out-of-range indexes are dropped. */
export function decodeOrder(value: string | undefined, items: number): number[] {
	if (!value || value === DONT_KNOW) return [];
	const seen = new Set<number>();
	for (const part of value.split(",")) {
		const t = part.trim();
		if (!/^\d+$/.test(t)) continue;
		const n = Number.parseInt(t, 10);
		if (n < items) seen.add(n);
	}
	return [...seen];
}

/**
 * A submitted answer as text lines, for the formats that are not free text: a choice as "B. text" (one line per pick,
 * "(invalid choice "9")" for an index the question lacks), a match as "1. item → B. category" ("(not placed)" for an item
 * left out), an order as "1. item" in the learner's sequence followed by "Not placed: item; item". `clip` shortens an
 * item's text. Undefined for text, code and math answers, which the caller shows as they are.
 */
export function answerLines(q: Pick<QuestionSpec, "format" | "choices" | "items">, value: string, clip: (text: string) => string = (t) => t): string[] | undefined {
	const choices = q.choices ?? [];
	const items = q.items ?? [];
	if (q.format === "multiple_choice" || q.format === "multi_select") {
		return value
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean)
			.map((p) => {
				const i = Number(p);
				const choice = /^\d+$/.test(p) ? choices[i] : undefined;
				return choice === undefined ? `(invalid choice "${p}")` : `${choiceLetter(i)}. ${choice}`;
			});
	}
	if (q.format === "match") {
		return decodeMatch(value, items.length, choices.length).map((c, i) => `${i + 1}. ${clip(items[i]!)} → ${c === undefined ? "(not placed)" : `${choiceLetter(c)}. ${choices[c]}`}`);
	}
	if (q.format === "order") {
		const sequence = decodeOrder(value, items.length);
		const lines = sequence.map((i, n) => `${n + 1}. ${clip(items[i]!)}`);
		const left = items.filter((_, i) => !sequence.includes(i)).map((item) => clip(item));
		if (left.length) lines.push(`Not placed: ${left.join("; ")}`);
		return lines;
	}
	return undefined;
}

/** The answer to a question with `parts`: a JSON array of strings, one per part. Nothing answered at all is "". */
export const encodeParts = (texts: readonly string[]) => (texts.every((t) => !t.trim()) ? "" : JSON.stringify(texts));

/** Part `i` of a question with `parts` as a question of its own: its prompt, the format it is answered in and its choices. */
export function partQuestion(q: Pick<QuestionSpec, "format" | "parts">, i: number): Pick<QuestionSpec, "prompt" | "format" | "choices"> {
	const part = q.parts![i]!;
	if (typeof part === "string") return { prompt: part, format: q.format };
	return { prompt: part.prompt, format: part.multi ? "multi_select" : "multiple_choice", choices: part.choices };
}

/** Whether `entry` picks only choices that exist: one index, or unique indexes joined with "," when `multi`. */
function isPick(entry: string, choices: number, multi?: boolean): boolean {
	const picks = multi ? entry.split(",") : [entry];
	return picks.every((p) => /^\d+$/.test(p) && Number(p) < choices) && new Set(picks.map(Number)).size === picks.length;
}

/** The entry of each of `parts` in an answer: missing, junk and non-string entries are "", and a choice part's keeps only
 *  valid indexes, each once (a single choice must be exactly one, else ""). */
export function decodeParts(value: string | undefined, parts: readonly PartSpec[]): string[] {
	let parsed: unknown;
	try {
		parsed = value && value !== DONT_KNOW ? JSON.parse(value) : [];
	} catch {
		parsed = [];
	}
	const list: unknown[] = Array.isArray(parsed) ? parsed : [];
	return parts.map((part, i) => {
		const entry = list[i];
		if (typeof entry !== "string") return "";
		if (typeof part === "string") return entry;
		const n = part.choices.length;
		if (part.multi) return encodeMulti(entry.split(",").filter((p) => isPick(p, n)).map(Number));
		return isPick(entry, n) ? String(Number(entry)) : "";
	});
}

/** Whether `value` is a well-formed answer for `parts`: a JSON array of one string per part, where a choice part's is ""
 *  or picks only its choices. */
export function isPartsAnswer(value: string, parts: readonly PartSpec[]): boolean {
	try {
		const v: unknown = JSON.parse(value);
		return (
			Array.isArray(v) &&
			v.length === parts.length &&
			v.every((x, i) => {
				const part = parts[i]!;
				return typeof x === "string" && (typeof part === "string" || x === "" || isPick(x, part.choices.length, part.multi));
			})
		);
	} catch {
		return false;
	}
}
