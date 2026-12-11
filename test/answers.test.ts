import { expect, test } from "bun:test";
import { decodeParts, encodeParts, isPartsAnswer } from "../src/answers.ts";
import { DONT_KNOW } from "../src/types.ts";

test("encodeParts writes a JSON array, and nothing at all as an empty answer", () => {
	expect(encodeParts(["1", "yes"])).toBe('["1","yes"]');
	expect(encodeParts(["", "yes"])).toBe('["","yes"]');
	expect(encodeParts(["", "  "])).toBe("");
});

test("decodeParts is lenient: missing, junk and non-string entries are blank", () => {
	expect(decodeParts('["a","b"]', 2)).toEqual(["a", "b"]);
	expect(decodeParts('["a"]', 3)).toEqual(["a", "", ""]);
	expect(decodeParts('["a","b","c"]', 2)).toEqual(["a", "b"]);
	expect(decodeParts('["a",2,null]', 3)).toEqual(["a", "", ""]);
	for (const junk of [undefined, "", DONT_KNOW, "not json", '{"0":"a"}']) expect(decodeParts(junk, 2)).toEqual(["", ""]);
	expect(decodeParts(encodeParts(["x\ny", "z"]), 2)).toEqual(["x\ny", "z"]);
});

test("isPartsAnswer wants exactly the right number of strings", () => {
	expect(isPartsAnswer('["a",""]', 2)).toBe(true);
	expect(isPartsAnswer('["a"]', 2)).toBe(false);
	expect(isPartsAnswer('["a",1]', 2)).toBe(false);
	expect(isPartsAnswer("nope", 2)).toBe(false);
	expect(isPartsAnswer('{"length":2}', 2)).toBe(false);
});
