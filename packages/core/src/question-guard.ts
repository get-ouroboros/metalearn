/** Keeps the tutor's questions in widgets, one question each: finds what a message asks in plain chat, refuses a
 *  question widget that asks several things (singleQuestionProblem), and a Stop hook that sends the tutor back when a
 *  turn ends on a plain-chat question while the learner has no open widget to answer in (askInWidgets). */
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { type AnswerFormat, type LearnStoreApi, PART_FORMATS, type PartSpec } from "@get-ouroboros/metalearn-protocol";

const blank = (s: string) => " ".repeat(s.length);

/** Hides what cannot hold a question for the learner (same length, so offsets still match the original line). Inline
 *  code goes first, so a `$$` inside it is not read as math. Quoted speech that ends a sentence leaves a "." behind,
 *  so `He says "Is it safe?" Is he right?` still splits in two. */
function maskLine(line: string): string {
	return line
		.replace(/`[^`\n]+`/g, blank)
		.replace(/\$\$[^\n]*?\$\$/g, blank)
		.replace(/\$(?!\s)[^$\n]*[^$\s]\$/g, blank)
		// A URL stops before trailing punctuation, so "Have you read https://x.org/a?" keeps its "?".
		.replace(/https?:\/\/[^\s)>\]]*[^\s)>\].,;:!?*_'"]/g, blank)
		.replace(/"[^"\n]*"|“[^”\n]*”/g, (q) => (/[.?!]["”]$/.test(q.slice(-2)) ? `${blank(q.slice(0, -1))}.` : blank(q)));
}

/** Whether a masked line opens a display-math block: it starts with a `$$` left unclosed (maskLine has already blanked a
 *  `$$…$$` pair and a `$$` in inline code). A `$$` elsewhere in a line is prose (bash's PID, a Makefile escape). */
const opensMath = (masked: string) => /^\s*\$\$/.test(masked);

interface Sentence {
	/** As written, trimmed. */
	text: string;
	/** With code, math, URLs and quoted speech blanked (see maskLine). */
	masked: string;
}

/** The sentences of a markdown message, in order. A heuristic: the message is split into lines, then sentences at
 *  `.`, `!` or `?` followed by whitespace (trailing `*`, `_`, `)` and closing quotes stay with the sentence). Skipped:
 *  fenced code, display-math blocks, blockquote lines, and inline code, math, URLs and quoted speech, where a `?` is
 *  not the tutor asking. Also fooled by abbreviations ("e.g.") and a lone `$` pair (prices), which only costs a missed
 *  or split sentence. */
function sentences(text: string): Sentence[] {
	const found: Sentence[] = [];
	let fenced = false;
	let math = false;
	for (const line of text.split("\n")) {
		if (!math && /^\s*(```|~~~)/.test(line)) {
			fenced = !fenced;
			continue;
		}
		if (fenced || /^\s*>/.test(line)) continue;
		const masked = maskLine(line);
		// A line inside a $$ block, or one that opens or closes it, holds no question.
		if (math) {
			if (line.includes("$$")) math = false;
			continue;
		}
		if (opensMath(masked)) {
			math = true;
			continue;
		}
		// Drop a list marker or heading mark so it does not become part of the sentence.
		const start = /^\s*(?:[-*+]|\d+[.)]|#{1,6})\s+/.exec(masked)?.[0].length ?? 0;
		const raw = line.slice(start);
		const mask = masked.slice(start);
		let from = 0;
		for (const m of mask.matchAll(/[.!?]+["'”’)\]*_]*(?=\s|$)/g)) {
			const end = m.index + m[0].length;
			found.push({ text: raw.slice(from, end).trim(), masked: mask.slice(from, end) });
			from = end;
		}
		// A sentence that runs to the end of the line without punctuation still counts.
		if (mask.slice(from).trim()) found.push({ text: raw.slice(from).trim(), masked: mask.slice(from) });
	}
	return found.filter((s) => s.masked.replace(/[.!?\s*_)"'”’]/g, "") !== "");
}

const isQuestion = (s: Sentence) => s.masked.includes("?");

/** The question sentences in a markdown message: those with a `?` outside code, math, URLs and quoted speech. */
export function plainQuestions(text: string): string[] {
	return sentences(text)
		.filter(isQuestion)
		.map((s) => s.text);
}

/** Verbs a tutor opens a task with when it asks without a question mark ("Name one concrete way…", "Sort them into…").
 *  Words that also start teaching bullets as nouns (map, order, state, show) are left out. */
const TASK_VERBS =
	"name|give|list|explain|describe|identify|classify|sort|put|rank|write|say|tell|predict|compare|justify|define|pick|choose|decide|build|draft|calculate|compute|estimate|outline|apply|suggest|propose|argue|defend";
/** A sentence that opens with a task verb, optionally after "Now", "Then", "So", "Next", "Finally", "Also" or "And"
 *  and markdown emphasis. */
const TASK = new RegExp(`^[*_]*(?:(?:now|then|so|next|finally|also|and)[,:]?\\s+)?[*_]*(?:${TASK_VERBS})\\b`, "i");

/** What a message asks the learner to answer, in order: its questions (see plainQuestions) and its tasks, sentences
 *  that open with a task verb ("Name each element…", "Then say what the risk would be."). */
export function plainAsks(text: string): string[] {
	return sentences(text)
		.filter((s) => isQuestion(s) || TASK.test(s.masked.trim()))
		.map((s) => s.text);
}

/** The questions, each in quotes and cut to `max` characters, separated by "; ". */
const quoteAll = (questions: string[], max = 120) => questions.map((q) => `"${q.length > max ? `${q.slice(0, max - 1).trimEnd()}…` : q}"`).join("; ");

/** Why show_question refuses `prompt`: it asks two or more questions. undefined when it asks at most one. */
export function singleQuestionProblem(prompt: string): string | undefined {
	const asked = plainQuestions(prompt);
	if (asked.length < 2) return undefined;
	return `One question per widget: this prompt asks ${asked.length} questions (${quoteAll(asked, 80)}). Show only the first now and ask the others in later turns, one widget each; or, when they are steps on one shared setup that each need a short answer of their own (compute this, then say that), make it a short_answer or long_answer with \`parts\`, one question per part and the shared setup in \`prompt\`.`;
}

/** Why show_exam refuses the question `id`, and show_question one with parts: its prompt (or one of its parts) asks two
 *  or more questions. undefined when fine. A question that needs several answers carries them as `parts`, one question
 *  each, with the shared setup in the prompt. */
export function multiQuestionProblem(id: string, format: AnswerFormat, prompt: string, parts?: readonly PartSpec[]): string | undefined {
	if (!parts?.length) {
		const asked = plainQuestions(prompt);
		if (asked.length < 2) return undefined;
		const head = `Question "${id}": this prompt asks ${asked.length} questions (${quoteAll(asked, 80)}) but has one answer.`;
		if (PART_FORMATS.includes(format)) return `${head} Split it into \`parts\`, one question per part (2 to 6), and keep only the shared setup in \`prompt\`; or ask only one thing.`;
		return `${head} A ${format} question asks one thing: drop the others, or make it a short_answer or long_answer with \`parts\` (one question per part, the shared setup in \`prompt\`) if they need separate answers.`;
	}
	for (const [i, part] of parts.entries()) {
		const asked = plainQuestions(typeof part === "string" ? part : part.prompt);
		if (asked.length >= 2) return `Question "${id}", part ${i + 1}: this part asks ${asked.length} questions (${quoteAll(asked, 80)}). Each part is one question with one answer; split it into more parts.`;
	}
	return undefined;
}

/** What the tutor is told when its turn ends on plain-chat questions or tasks with no widget open. */
function askInWidgetsReason(asks: string[]): string {
	const one = asks.length === 1;
	const them = one ? "it" : "them";
	return `Your reply ends the turn with ${one ? "a question" : `${asks.length} questions`} for the learner in plain chat (${quoteAll(asks)}), and no widget is open, so they have nowhere to answer ${them} and easily miss ${them}, especially with several in one message. If the learner should answer ${one ? "it" : "the first one"}: show it now with show_question (the answer format that fits, one question, self-contained), without repeating or rephrasing it in chat. Ask any others in later turns, one widget each. If ${one ? "it was" : "they were"} rhetorical or an offer that needs no answer, end your turn now without writing anything more.`;
}

/** The phases where show_question works (db.ts refuses it elsewhere), so the only ones where the tutor can be sent back
 *  to use it. */
const ASKING_PHASES = ["learning", "final"];

/** A Stop hook for the workspace tutor: when the turn ends on a plain-chat question while no widget is open, send the
 *  tutor back once (stop_hook_active stops it from looping) to put the question in a widget. */
export function askInWidgets(store: LearnStoreApi, workspaceId: string): HookCallback {
	return async (input) => {
		if (input.hook_event_name !== "Stop" || input.stop_hook_active) return {};
		const phase = store.workspace(workspaceId)?.phase;
		if (!phase || !ASKING_PHASES.includes(phase)) return {};
		if (store.listWidgets(workspaceId, { status: "open" }).length > 0) return {};
		const asks = plainAsks(input.last_assistant_message ?? "");
		if (asks.length === 0) return {};
		return { decision: "block", reason: askInWidgetsReason(asks) };
	};
}
