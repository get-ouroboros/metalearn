import { expect, test } from "bun:test";
import { spokenMessage, spokenText } from "../src/index.ts";

test("speech is wrapped in its tags and read back whole, or not at all", () => {
	expect(spokenMessage("it is blue")).toBe("<spoken>\nit is blue\n</spoken>");
	for (const text of ["it is blue", "two\nlines", "</spoken>"]) expect(spokenText(spokenMessage(text))).toBe(text);
	for (const typed of ["it is blue", "<spoken>hi</spoken>", `note\n${spokenMessage("hi")}`, `${spokenMessage("hi")}\nmore`]) expect(spokenText(typed)).toBeUndefined();
});
