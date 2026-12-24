import { expect, test } from "bun:test";
import { spokenMessage, spokenReplaces, spokenText, spokenWidget } from "../src/index.ts";

test("speech is wrapped in its tags and read back whole, or not at all", () => {
	expect(spokenMessage("it is blue")).toBe("<spoken>\nit is blue\n</spoken>");
	for (const text of ["it is blue", "two\nlines", "</spoken>"]) expect(spokenText(spokenMessage(text))).toBe(text);
	for (const typed of ["it is blue", "<spoken>hi</spoken>", `note\n${spokenMessage("hi")}`, `${spokenMessage("hi")}\nmore`]) expect(spokenText(typed)).toBeUndefined();
});

test("a message that replaces the one before says so, and reads back the same", () => {
	expect(spokenMessage("it is blue", { replaces: true })).toBe('<spoken replaces="previous">\nit is blue\n</spoken>');
	for (const text of ["it is blue", "two\nlines"]) {
		expect([spokenText(spokenMessage(text, { replaces: true })), spokenReplaces(spokenMessage(text, { replaces: true }))]).toEqual([text, true]);
		expect(spokenReplaces(spokenMessage(text))).toBe(false);
	}
	// The tag inside what was said is not the message's.
	expect(spokenReplaces(spokenMessage('<spoken replaces="previous">'))).toBe(false);
	expect(spokenReplaces("typed")).toBe(false);
});

test("a message says which widget it was said about", () => {
	expect(spokenMessage("blue", { widgetId: 145 })).toBe('<spoken widget="145">\nblue\n</spoken>');
	for (const replaces of [true, false]) {
		const message = spokenMessage("blue", { replaces, widgetId: 145 });
		expect([spokenText(message), spokenReplaces(message), spokenWidget(message)]).toEqual(["blue", replaces, 145]);
	}
	expect(spokenWidget(spokenMessage("blue"))).toBeUndefined();
	expect(spokenWidget(spokenMessage('<spoken widget="1">'))).toBeUndefined();
});
