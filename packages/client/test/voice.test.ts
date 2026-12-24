import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import type { Widget } from "@get-ouroboros/metalearn-protocol";
import { chatText, speakMath, speechChunks, speechText, widgetGradedSpeech, widgetShownSpeech, widgetTracker } from "../src/voice.ts";

describe("speechText", () => {
	test("drops markdown marks", () => {
		expect(speechText("## Title\n\nSome **bold**, *slanted* and __strong__ words\nover two lines.\n\n- one\n- two\n1. three\n> quoted")).toBe(
			"Title.\nSome bold, slanted and strong words over two lines.\none. two. three.\nquoted.",
		);
	});
	test("a line per block, the items of a list together", () => {
		expect(speechText("Pick one:\n- **a** long\n  item\n- `b_c`\n\n\nThen   go <!-- x -->\n## Next\ndone")).toBe("Pick one:\na long item. b_c.\nThen go.\nNext.\ndone.");
	});
	test("code, tables, links and images", () => {
		expect(speechText("Look:\n\n```py\nprint(1)\n```\n\nThen run `git_log --all`.")).toBe("Look:\nThere is code on the screen.\nThen run git_log --all.");
		expect(speechText("```\nunclosed")).toBe("There is code on the screen.");
		expect(speechText("| a | b |\n|---|---|\n| 1 | 2 |\n\nDone")).toBe("There is a table on the screen.\nDone.");
		expect(speechText("See [the docs](https://example.com/a_(b)) or https://example.com/x. ![a graph](g.png)")).toBe("See the docs or a link. a graph.");
	});
	test("keeps identifiers, comparisons and money", () => {
		expect(speechText("snake_case_name costs $5 and $10, and a < b > c")).toBe("snake_case_name costs $5 and $10, and a < b > c.");
	});
	test("reads simple math and leaves the rest to the screen", () => {
		expect(speechText("Solve $x^2 + 1 = 0$ now")).toBe("Solve x squared plus 1 equals 0 now.");
		expect(speakMath("\\frac{a}{b} \\le \\lambda_1")).toBe("a over b is at most lambda sub 1");
		expect(speechText("$$\\begin{pmatrix} 1 & 0 \\end{pmatrix}$$")).toBe("the formula on the screen.");
		expect(speechText("so \\(\\mathbf{v} \\cdot \\mathbf{w}\\)")).toBe("so v times w.");
		for (const out of [speakMath("\\oint_C \\vec F"), speechText("$\\unknown{x}$")]) expect(out).not.toContain("\\");
	});
});

describe("speechChunks", () => {
	test("keeps the first chunk short and none over the limit", () => {
		const text = `Right. ${"This is a fairly ordinary sentence about vectors. ".repeat(20)}${"word ".repeat(200)}`;
		const chunks = speechChunks(text).map((c) => c.text);
		expect(chunks[0]).toBe("Right.");
		expect(chunks.every((c) => c.length <= 300)).toBe(true);
		expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(text.trim().replace(/\s+/g, " "));
		expect(speechChunks("x".repeat(700)).map((c) => c.text.length)).toEqual([120, 300, 280]);
		expect(speechChunks("  ")).toEqual([]);
		expect(speechChunks("It is 3.5 metres.")).toEqual([{ text: "It is 3.5 metres.", pause: true }]);
	});
	test("never packs across a newline and marks where a block ends", () => {
		expect(speechChunks("One. Two. Three.\nFour.\n\nFive. Six.", { max: 11 })).toEqual([
			{ text: "One.", pause: false },
			{ text: "Two. Three.", pause: true },
			{ text: "Four.", pause: true },
			{ text: "Five. Six.", pause: true },
		]);
		// Only the very first chunk is held short.
		const long = "word ".repeat(30).trim();
		expect(speechChunks(`Hi.\n${long}`).map((c) => c.text)).toEqual(["Hi.", long]);
	});
});

const question = (over: Partial<Widget> = {}): Widget => ({
	id: 1,
	workspaceId: "w",
	sessionId: "s",
	status: "open",
	createdAt: "",
	payload: { kind: "question", check: "probe", intro: "Recall **this**", question: { id: "q1", prompt: "Which one?", format: "multiple_choice", choices: ["Red", "Blue"], subskillIds: [] } },
	...over,
});

describe("widget speech", () => {
	test("a question with its choices", () => {
		expect(widgetShownSpeech(question())).toBe("Recall this.\nWhich one?\nA: Red. B: Blue.");
	});
	test("parts and items", () => {
		const parts = widgetShownSpeech({ payload: { kind: "question", check: "probe", question: { id: "q", prompt: "A setup", format: "short_answer", subskillIds: [], parts: ["Compute it", { prompt: "Pick", choices: ["x", "y"], multi: true }] } } });
		expect(parts).toBe("A setup.\nPart a: Compute it.\nPart b: Pick.\nChoose all that apply. A: x. B: y.");
		const order = widgetShownSpeech({ payload: { kind: "question", check: "probe", question: { id: "q", prompt: "Sort", format: "order", items: ["last", "first"], subskillIds: [] } } });
		expect(order).toBe("Sort.\nPut these in order: 1: last. 2: first.");
		const match = widgetShownSpeech({ payload: { kind: "question", check: "probe", question: { id: "q", prompt: "Match", format: "match", choices: ["Warm\n\ncolours", "Cool"], items: ["red", "blue"], subskillIds: [] } } });
		expect(match).toBe("Match.\nThe categories: A: Warm. colours. B: Cool.\nThe items to match: red. blue.");
	});
	test("an exam is only announced, an exercise to type says so", () => {
		const questions = [{ id: "a", prompt: "NOT READ", format: "short_answer" as const, subskillIds: [] }];
		expect(widgetShownSpeech({ payload: { kind: "exam", purpose: "placement", title: "T", instructions: "Take your time", questions } })).toBe("There is an exam of 1 question on the screen.\nTake your time.");
		expect(widgetShownSpeech({ payload: { kind: "exercise", check: "probe", title: "T", task: "Write a loop", format: "code", subskillIds: [] } })).toBe("Write a loop.\nDo this one on the screen.");
	});
	test("feedback: an exam's summary, not every grade", () => {
		const grades = [{ questionId: "q1", verdict: "partial" as const, feedback: "Nearly" }];
		expect(widgetGradedSpeech(question({ grades }))).toBe("That's partly right. Nearly.");
		const two = [...grades, { questionId: "q2", verdict: "correct" as const, feedback: "Good.\n\nMore" }];
		expect(widgetGradedSpeech(question({ grades: two }))).toBe("That's partly right. Nearly.\nThat's correct. Good.\nMore.");
		const payload = { kind: "exam" as const, purpose: "final" as const, title: "T", questions: [] };
		expect(widgetGradedSpeech({ payload, grades, summary: "Well done" })).toBe("Well done.");
		expect(widgetGradedSpeech({ payload, grades })).not.toContain("Nearly");
	});
});

describe("widgetTracker", () => {
	test("reads the open widget at the start, then only news, feedback first, each once", () => {
		const news = widgetTracker("s");
		const old = question({ id: 1, status: "graded", grades: [{ questionId: "q1", verdict: "correct", feedback: "old" }] });
		const open = question({ id: 2 });
		expect(news({ widgets: [old, open, question({ id: 3, sessionId: "other" })] })).toEqual([{ kind: "shown", text: widgetShownSpeech(open), widgetId: 2, atStart: true }]);
		expect(news({ widgets: [old, open] })).toEqual([]);
		const graded = question({ id: 2, status: "graded", grades: [{ questionId: "q1", verdict: "correct", feedback: "Yes" }] });
		const next = question({ id: 4 });
		const widgets = [old, graded, next, question({ id: 5, sessionId: "other" }), question({ id: 6, status: "superseded" })];
		expect(news({ widgets })).toEqual([{ kind: "feedback", text: "That's correct. Yes.", widgetId: 2 }, { kind: "shown", text: widgetShownSpeech(next), widgetId: 4 }]);
		expect(news({ widgets })).toEqual([]);
	});
	test("a revised grade is read again, an unchanged one is not", () => {
		const news = widgetTracker("s");
		const graded = (feedback: string, gradedAt: string) => question({ status: "graded", gradedAt, grades: [{ questionId: "q1", verdict: "correct", feedback }] });
		news({ widgets: [graded("Old", "1")] });
		expect(news({ widgets: [graded("Old", "1")] })).toEqual([]);
		expect(news({ widgets: [graded("New", "2")] })).toEqual([{ kind: "feedback", text: "That's correct. New.", widgetId: 1 }]);
		expect(news({ widgets: [graded("New", "2")] })).toEqual([]);
	});
	test("nothing open at the start", () => {
		expect(widgetTracker("s")({ widgets: [] })).toEqual([]);
	});
});

describe("chatText", () => {
	const text = (t: string, over: object = {}): SessionEvent => ({ type: "agent", role: "tutor", turn: 1, event: { type: "text", text: t, ...over } });
	const end: SessionEvent = { type: "turn-end", role: "tutor", turn: 1, stopReason: "end_turn" };
	test("yields the primary role's own text at the end of the turn", () => {
		const chat = chatText();
		expect(chat.event({ type: "turn-start", role: "tutor", turn: 1 }, "tutor")).toBeUndefined();
		chat.event(text("**Hel"), "tutor");
		chat.event(text("lo** `there`"), "tutor");
		chat.event(text("subagent", { parentId: "a" }), "tutor");
		chat.event({ type: "agent", role: "other", turn: 1, event: { type: "text", text: "no" } }, "tutor");
		expect(chat.event(end, "tutor")).toBe("Hello there.");
		expect(chat.event(end, "tutor")).toBeUndefined();
	});
	test("reset forgets an unfinished turn", () => {
		const chat = chatText();
		chat.event(text("lost"), "tutor");
		chat.reset();
		expect(chat.event(end, "tutor")).toBeUndefined();
	});
});
