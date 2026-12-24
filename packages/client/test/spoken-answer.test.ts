// The transcript a widget card shows for an answer given aloud (packages/client/src/spoken-answer.ts).
import { expect, test } from "bun:test";
import type { Widget } from "@get-ouroboros/metalearn-protocol";
import { spokenAnswer } from "../src/spoken-answer.ts";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const ms = (s: number) => Date.parse(at(s));
const lines = [{ text: "before", ts: ms(5) }, { text: "first", ts: ms(11) }, { text: "no time" }, { text: "second", ts: ms(20) }, { text: "after", ts: ms(25) }];
const widget = (over: Partial<Widget> = {}) => ({ id: 1, sessionId: "a", status: "open" as const, createdAt: at(10), ...over });

test("an open widget takes what was said in its chat since it was shown", () => {
	expect(spokenAnswer(widget(), lines, "a")).toEqual(["first", "second", "after"]);
	expect(spokenAnswer(widget({ createdAt: at(11) }), lines, "a")).toEqual(["second", "after"]);
});

test("a graded widget stops at the grade", () => {
	expect(spokenAnswer(widget({ status: "graded", gradedAt: at(20) }), lines, "a")).toEqual(["first", "second"]);
});

test("nothing from another chat or an unknown one", () => {
	expect(spokenAnswer(widget(), lines, "b")).toEqual([]);
	expect(spokenAnswer(widget(), lines, undefined)).toEqual([]);
	expect(spokenAnswer(widget({ sessionId: undefined }), lines, undefined)).toEqual([]);
});

test("nothing for a widget that was submitted, replaced or answered on screen", () => {
	expect(spokenAnswer(widget({ status: "submitted" }), lines, "a")).toEqual([]);
	expect(spokenAnswer(widget({ status: "superseded" }), lines, "a")).toEqual([]);
	expect(spokenAnswer(widget({ status: "graded", gradedAt: at(30), answers: { q: "0" } }), lines, "a")).toEqual([]);
});

test("nothing when the times can't be told", () => {
	expect(spokenAnswer(widget(), [{ text: "no time" }], "a")).toEqual([]);
	expect(spokenAnswer(widget({ createdAt: "soon" }), lines, "a")).toEqual([]);
	expect(spokenAnswer(widget({ status: "graded" }), lines, "a")).toEqual([]);
	expect(spokenAnswer(widget({ status: "graded", gradedAt: "soon" }), lines, "a")).toEqual([]);
});

test("a line that says its widget belongs to that one only, whenever it was said", () => {
	const said = [{ text: "late", ts: ms(25), widgetId: 1 }, { text: "other", ts: ms(12), widgetId: 2 }, { text: "timed", ts: ms(13) }];
	const graded = { status: "graded" as const, gradedAt: at(20) };
	expect(spokenAnswer(widget(graded), said, "a")).toEqual(["late", "timed"]);
	expect(spokenAnswer(widget({ id: 2, createdAt: at(30) }), said, "a")).toEqual(["other"]);
	expect(spokenAnswer(widget(), said, "b")).toEqual([]);
	expect(spokenAnswer(widget({ status: "superseded" }), said, "a")).toEqual([]);
});
