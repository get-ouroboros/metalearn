import { describe, expect, test } from "bun:test";
import { matchSpeech, speechTracker, textWords } from "../src/speech-match.ts";
import { CODE_NOTE, speechChunks, speechText } from "../src/voice.ts";

const words = (text: string) => textWords(text).map((w) => w.word);
/** The page's words the match covers, as one line. */
const found = (page: string, chunk: string, from = 0) => {
	const list = words(page);
	const m = matchSpeech(list, chunk, from);
	return m && list.slice(m.first, m.last + 1).join(" ");
};

test("words carry their place in the text", () => {
	expect(textWords("Ünï-code, 42!")).toEqual([
		{ word: "ünï", start: 0, end: 3 },
		{ word: "code", start: 4, end: 8 },
		{ word: "42", start: 10, end: 12 },
	]);
});

describe("matchSpeech", () => {
	test("finds a chunk in the page's text, whatever its punctuation and case", () => {
		expect(found("Intro here. What is a stack, really? A queue.", "what is a STACK really?")).toBe("what is a stack really");
	});

	test("repeated text is found in order", () => {
		const page = words("Is it true or false? Is it true or false? Done.");
		const first = matchSpeech(page, "Is it true or false?")!;
		expect(first).toEqual({ first: 0, last: 4 });
		expect(matchSpeech(page, "Is it true or false?", first.last + 1)).toEqual({ first: 5, last: 9 });
	});

	test("choices: the words the speech adds are passed over", () => {
		const page = "Which is the capital? A. Paris B. London C. Rome";
		expect(found(page, "Choose all that apply. A: Paris. B: London. C: Rome.")).toBe("a paris b london c rome");
		expect(found(page, "Part a: Which is the capital?")).toBe("which is the capital");
		expect(found("Sort them. first second third", "Put these in order: 1: first. 2: second. 3: third.")).toBeUndefined();
		expect(found("alpha beta gamma delta", "Put these in order: alpha beta gamma delta.")).toBe("alpha beta gamma delta");
	});

	test("no match, and nothing after the cursor: undefined rather than a jump back", () => {
		expect(found("Something else entirely.", "What is a stack?")).toBeUndefined();
		expect(found("What is a stack? The end.", "What is a stack?", 4)).toBeUndefined();
		expect(found("anything", "...")).toBeUndefined();
	});

	test("a phrase shared with earlier text doesn't win over the text itself", () => {
		const page = "What is the time complexity of a lookup? Your answer: linear. Remember that the time complexity of hashing is constant.";
		expect(found(page, "That's not right yet. Remember that the time complexity of hashing is constant.")).toBe("remember that the time complexity of hashing is constant");
	});

	test("a couple of common words are not a place", () => {
		expect(found("1. Sort the numbers on the stack. 2. There is one of", "There is an exam of 5 questions on the screen.")).toBeUndefined();
	});

	test("one or two words are matched whole", () => {
		expect(found("yes it is. Well done", "Well done.")).toBe("well done");
		expect(found("well then, done", "Well done.")).toBeUndefined();
	});

	test("a stray match far down doesn't stretch the range", () => {
		const filler = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
		const page = `The heap keeps the largest on top. ${filler} on top of that`;
		expect(found(page, "The heap keeps the largest on top of it.")).toBe("the heap keeps the largest on top");
	});

	test("the notes for code and tables are found where the page stands them in", () => {
		const chunk = speechChunks(speechText("```js\nlet x = 1;\n```"))[0]!.text;
		expect(chunk).toBe(CODE_NOTE);
		expect(found(`Look: ${CODE_NOTE} Then answer.`, chunk)).toBe("there is code on the screen");
	});

	test("text in other scripts", () => {
		expect(found("Сайн байна уу. Стек гэж юу вэ? Дараалал.", "Стек гэж юу вэ?")).toBe("стек гэж юу вэ");
		expect(found("これはスタックです。キューではありません。", "キューではありません。")).toBe("キューではありません");
		expect(found("स्टैक क्या है? बताइए", "स्टैक क्या है?")).toBe("स्टैक क्या है");
	});
});

describe("speechTracker", () => {
	const page = words("Is it true or false? Is it true or false?");

	test("finds repeated text in order, and from the top again after a reset", () => {
		const place = speechTracker();
		expect(place.next(page, "Is it true or false?")).toEqual({ first: 0, last: 4 });
		expect(place.next(page, "Is it true or false?")).toEqual({ first: 5, last: 9 });
		expect(place.next(page, "Is it true or false?")).toBeUndefined();
		place.reset();
		expect(place.next(page, "Is it true or false?")).toEqual({ first: 0, last: 4 });
	});

	test("keeps its place when words are added above it", () => {
		const place = speechTracker();
		place.next(page, "Is it true or false?");
		expect(place.next(["a", "new", "header", ...page], "Is it true or false?")).toEqual({ first: 8, last: 12 });
	});

	test("keeps its place, within the page, when the words before it are gone", () => {
		const place = speechTracker();
		place.next(page, "Is it true or false?");
		expect(place.next(words("one two"), "one two")).toBeUndefined();
		expect(place.next(words("a b c d e f g h"), "f g h")).toEqual({ first: 5, last: 7 });
	});
});
