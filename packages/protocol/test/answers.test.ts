import { expect, test } from "bun:test";
import { decodeParts, encodeParts, isPartsAnswer, partQuestion, DONT_KNOW, type PartSpec } from "../src/index.ts";

test("encodeParts writes a JSON array, and nothing at all as an empty answer", () => {
	expect(encodeParts(["1", "yes"])).toBe('["1","yes"]');
	expect(encodeParts(["", "yes"])).toBe('["","yes"]');
	expect(encodeParts(["", "  "])).toBe("");
});

test("decodeParts is lenient: missing, junk and non-string entries are blank", () => {
	expect(decodeParts('["a","b"]', ["x", "y"])).toEqual(["a", "b"]);
	expect(decodeParts('["a"]', ["x", "y", "z"])).toEqual(["a", "", ""]);
	expect(decodeParts('["a","b","c"]', ["x", "y"])).toEqual(["a", "b"]);
	expect(decodeParts('["a",2,null]', ["x", "y", "z"])).toEqual(["a", "", ""]);
	for (const junk of [undefined, "", DONT_KNOW, "not json", '{"0":"a"}']) expect(decodeParts(junk, ["x", "y"])).toEqual(["", ""]);
	expect(decodeParts(encodeParts(["x\ny", "z"]), ["x", "y"])).toEqual(["x\ny", "z"]);
});

test("isPartsAnswer wants exactly the right number of strings", () => {
	expect(isPartsAnswer('["a",""]', ["x", "y"])).toBe(true);
	expect(isPartsAnswer('["a"]', ["x", "y"])).toBe(false);
	expect(isPartsAnswer('["a",1]', ["x", "y"])).toBe(false);
	expect(isPartsAnswer("nope", ["x", "y"])).toBe(false);
	expect(isPartsAnswer('{"length":2}', ["x", "y"])).toBe(false);
});

const mixed: PartSpec[] = ["why?", { prompt: "which?", choices: ["a", "b", "c"] }, { prompt: "which ones?", choices: ["a", "b", "c"], multi: true }];

test("decodeParts keeps text and drops junk choice entries", () => {
	expect(decodeParts(JSON.stringify(["1,9", "2", "2,0"]), mixed)).toEqual(["1,9", "2", "0,2"]);
	for (const junk of ["3", "-1", "a", "0,1", " "]) expect(decodeParts(JSON.stringify(["", junk, ""]), mixed)[1]).toBe("");
	expect(decodeParts(JSON.stringify(["", "", "2,2,7,x,0"]), mixed)[2]).toBe("0,2");
	expect(decodeParts(DONT_KNOW, mixed)).toEqual(["", "", ""]);
});

test("isPartsAnswer checks a choice part's indexes", () => {
	const check = (one: string, several: string) => isPartsAnswer(JSON.stringify(["t", one, several]), mixed);
	expect(check("", "")).toBe(true);
	expect(check("2", "2,0")).toBe(true);
	for (const one of ["3", "0,1", "b"]) expect(check(one, "")).toBe(false);
	for (const several of ["3", "0,0", "0,", "a"]) expect(check("", several)).toBe(false);
});

test("partQuestion reads a part as a question of its own", () => {
	const q = { format: "long_answer" as const, parts: mixed };
	expect(partQuestion(q, 0)).toEqual({ prompt: "why?", format: "long_answer" });
	expect(partQuestion(q, 1)).toEqual({ prompt: "which?", format: "multiple_choice", choices: ["a", "b", "c"] });
	expect(partQuestion(q, 2).format).toBe("multi_select");
});
