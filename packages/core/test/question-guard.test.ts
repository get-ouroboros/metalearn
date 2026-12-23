import { expect, test } from "bun:test";
import type { StopHookInput } from "@anthropic-ai/claude-agent-sdk";
import { askInWidgets, multiQuestionProblem, plainAsks, plainQuestions, singleQuestionProblem } from "../src/question-guard.ts";
import type { LearnStoreApi, Phase } from "@get-ouroboros/metalearn-protocol";

/** What askInWidgets reads from the store: the workspace's phase and its open widgets. */
const fakeStore = (phase: Phase | undefined, open = 0) =>
	({ workspace: () => phase && { phase }, listWidgets: () => Array.from({ length: open }, (_, i) => ({ id: i + 1, status: "open" })) }) as unknown as LearnStoreApi;
const stop = (last: string | undefined, active = false) => ({ hook_event_name: "Stop", stop_hook_active: active, last_assistant_message: last }) as unknown as StopHookInput;
const run = (store: LearnStoreApi, input: StopHookInput) => askInWidgets(store, "ws")(input, undefined, { signal: new AbortController().signal });
const reasonOf = (r: unknown) => (r as { decision?: string; reason: string }).decision === "block" ? (r as { reason: string }).reason : undefined;

test("plainQuestions: none, one, two", () => {
	expect(plainQuestions("")).toEqual([]);
	expect(plainQuestions("DLP watches data. It blocks leaks.")).toEqual([]);
	expect(plainQuestions("Right. Does DLP belong left or right of the boundary?")).toEqual(["Does DLP belong left or right of the boundary?"]);
	expect(plainQuestions("Does DLP belong left or right? ... And name one thing that would make the data useless?")).toEqual(["Does DLP belong left or right?", "And name one thing that would make the data useless?"]);
	expect(plainQuestions("First?\n- Second one?\n2. Third one?")).toEqual(["First?", "Second one?", "Third one?"]);
});

test("plainQuestions: question marks that are not the tutor asking are ignored", () => {
	expect(plainQuestions("```\nx = a ? b : c  // why?\n```\nDone.")).toEqual([]);
	expect(plainQuestions("Use `a ?? b` or `why?` here.")).toEqual([]);
	expect(plainQuestions("Solve $x = y?$ and\n$$\nz = ?\n$$\nfine.")).toEqual([]);
	expect(plainQuestions('The auditor says "Is it safe?" Is the auditor right?')).toEqual(["Is the auditor right?"]);
	expect(plainQuestions("She said “Is it safe?” and left.")).toEqual([]);
	expect(plainQuestions("> Is this a quote?\nPlain statement.")).toEqual([]);
	expect(plainQuestions("See https://example.com/a?b=1 for more.")).toEqual([]);
	expect(plainQuestions("Have you read https://example.com/a?")).toEqual(["Have you read https://example.com/a?"]);
});

test("plainQuestions: bold, italic and parenthesised questions", () => {
	expect(plainQuestions("**Which side is the proxy on?**")).toEqual(["**Which side is the proxy on?**"]);
	expect(plainQuestions("Ready? _Which one?_ (Or this one?)")).toEqual(["Ready?", "_Which one?_", "(Or this one?)"]);
});

test("askInWidgets lets the turn stop when it should", async () => {
	const q = "Is it safe?";
	// phases where show_question is refused, or no workspace
	for (const phase of ["setup", "placement", "complete", undefined] as const) expect(await run(fakeStore(phase), stop(q))).toEqual({});
	// stop_hook_active, no question
	expect(await run(fakeStore("learning"), stop(q, true))).toEqual({});
	expect(await run(fakeStore("learning"), stop("No question here."))).toEqual({});
	expect(await run(fakeStore("learning"), stop(undefined))).toEqual({});
	// a widget is open
	expect(await run(fakeStore("learning", 1), stop(q))).toEqual({});
	expect(await run(fakeStore("final", 1), stop(q))).toEqual({});
});

test("askInWidgets sends the tutor back in learning and final, naming the questions", async () => {
	for (const phase of ["learning", "final"] as const) {
		const reason = reasonOf(await run(fakeStore(phase), stop("Left or right? And what makes the data useless?")));
		expect(reason).toContain('2 questions for the learner in plain chat ("Left or right?"; "And what makes the data useless?")');
		expect(reason).toContain("show_question");
	}
	// long questions are shortened
	expect(reasonOf(await run(fakeStore("learning"), stop(`${"x".repeat(200)}?`)))).toContain(`"${"x".repeat(119)}…"`);
});

test("multiQuestionProblem asks for parts when a prompt asks two questions, and checks each part", () => {
	expect(multiQuestionProblem("q1", "short_answer", "What is the shape of W?")).toBeUndefined();
	expect(multiQuestionProblem("q1", "short_answer", "Let a = (1, 2).", ["Compute a.a.", "Is it positive?"])).toBeUndefined();
	const two = multiQuestionProblem("q1", "short_answer", "What are the shapes of W and b? How many parameters does the layer have?");
	expect(two).toContain('Question "q1": this prompt asks 2 questions');
	expect(two).toContain("`parts`");
	expect(multiQuestionProblem("q1", "short_answer", "Setup. Is it x? Is it y?", ["Only one?", "Another?"])).toBeUndefined();
	expect(multiQuestionProblem("q1", "short_answer", "Setup.", ["Is it x? Is it y?", "Fine?"])).toContain('part 1: this part asks 2 questions');
	expect(multiQuestionProblem("q1", "short_answer", "Setup.", ["Fine?", { prompt: "Is it x? Is it y?", choices: ["yes", "no"] }])).toContain("part 2");
	// Formats that cannot take parts are told to ask one thing, or to switch to a text format with parts.
	const code = multiQuestionProblem("q1", "code", "Does f handle empty lists? What should it return?");
	expect(code).toContain("A code question asks one thing");
	expect(code).toContain("short_answer or long_answer with `parts`");
});

test("singleQuestionProblem refuses two or more questions, and nothing else", () => {
	expect(singleQuestionProblem("Are you sure that still holds when the key leaks?")).toBeUndefined();
	expect(singleQuestionProblem('The auditor says "Is it safe?" Is the auditor right? Explain.')).toBeUndefined();
	expect(singleQuestionProblem("Which side is DLP on? And what makes the data useless?")).toBe(
		'One question per widget: this prompt asks 2 questions ("Which side is DLP on?"; "And what makes the data useless?"). Show only the first now and ask the others in later turns, one widget each; or, when they are steps on one shared setup that each need a short answer of their own (compute this, then say that), make it a short_answer or long_answer with `parts`, one question per part and the shared setup in `prompt`.',
	);
	expect(singleQuestionProblem(`${"y".repeat(100)}? Z?`)).toContain(`"${"y".repeat(79)}…"`);
	// `$$` in inline code is not math, so both questions still count
	expect(singleQuestionProblem("In bash, what does `$$` expand to? And what does `$$` mean in a Makefile?")).toContain("asks 2 questions");
});

test("plainAsks: questions and tasks phrased without a question mark, in order", () => {
	expect(plainAsks("DLP watches data. It blocks leaks.")).toEqual([]);
	expect(plainAsks("Good. Name one concrete way customer data would fall outside this scope, and say what risk that creates.")).toEqual([
		"Name one concrete way customer data would fall outside this scope, and say what risk that creates.",
	]);
	expect(plainAsks("Here are four barriers. Sort them into the left and right sides, and give the **rule** you used. Then explain it")).toEqual([
		"Sort them into the left and right sides, and give the **rule** you used.",
		"Then explain it",
	]);
	expect(plainAsks("Does DLP prevent or mitigate? Now, **name** one thing that makes stolen data useless.")).toEqual(["Does DLP prevent or mitigate?", "Now, **name** one thing that makes stolen data useless."]);
	// a task verb inside a sentence, or a word that only starts like one, is not a task
	expect(plainAsks("You can give it a rest now. Naming conventions matter. Listing is optional.")).toEqual([]);
	// code, quotes and blockquotes still hide what is in them
	expect(plainAsks('> Name the control.\n`explain()` runs. He wrote "List them."')).toEqual([]);
});

test("askInWidgets sends the tutor back for a task with no question mark too", async () => {
	const task = "Name each element (source, event, vulnerability, impact).";
	expect(reasonOf(await run(fakeStore("learning"), stop(`Right. ${task}`)))).toContain(`a question for the learner in plain chat ("${task}")`);
});

test("plainQuestions: display math and code fences do not hide or swallow the text around them", () => {
	expect(plainQuestions("Does $$x^2 = 4$$ have two solutions?")).toEqual(["Does $$x^2 = 4$$ have two solutions?"]);
	expect(plainQuestions("Take\n$$\nz = ?\n$$\nWhat is z?")).toEqual(["What is z?"]);
	expect(plainQuestions("```bash\necho $$\n```\nWhat does that print? Is `$$` the PID?")).toEqual(["What does that print?", "Is `$$` the PID?"]);
	expect(plainQuestions("1. First one?\n2. Second one?")).toEqual(["First one?", "Second one?"]);
	expect(plainQuestions("Take\n$$x =\n  ?\ny$$\nWhat is x?")).toEqual(["What is x?"]);
});

test("plainQuestions and plainAsks: a lone $$ in prose is not display math", () => {
	expect(singleQuestionProblem("In bash, what does $$ expand to? And what does $1 expand to?")).toContain("asks 2 questions");
	// the line after a lone $$ is still read
	expect(plainAsks("In a Makefile, write $$ to escape a dollar sign.\nWhich variable holds the target name?")).toEqual(["Which variable holds the target name?"]);
});
