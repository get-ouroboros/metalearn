// The page's pure logic (packages/client/src/learn.ts): workspace matching, answer encoding and drafts, scoring, finding a widget from
// a tool call and the skill-map and list formatting. No DOM involved.
import { expect, test } from "bun:test";
import { DONT_KNOW, widgetMarker, type QuestionSpec, type Subskill, type Widget, TERMINAL_TIMEOUT_MS, type TerminalEntry } from "@get-ouroboros/metalearn-protocol";
import {
	answerProgress,
	courseGroups,
	blankMessage,
	buildAnswers,
	progressText,
	blankParts,
	canSubmitQuestion,
	chooseAttachments,
	closedBookCutoffs,
	closedBookNotice,
	decodeMatch,
	decodeMulti,
	decodeOrder,
	dragPlan,
	draftKey,
	encodeMatch,
	encodeMulti,
	encodeOrder,
	excerpt,
	formatSize,
	groupByBranch,
	isAnswered,
	isHttpUrl,
	isLobby,
	levelSegments,
	footWidget,
	matchWidget,
	normalizeDir,
	parseDraft,
	pruneDraft,
	sameDir,
	scoreLine,
	scoreOf,
	stripDataUrl,
	targetLabel,
	timeAgo,
	widgetQuestions,
	widgetSignature,
	workspaceForCwd,
	caretOnEdge,
	commandProblem,
	cwdLabel,
	entryStatus,
	historyStep,
	isSubmitChord,
	isTerminalWidget,
	mergeEntries,
	placementStalled,
	stripAnsi,
	submitShortcut,
	terminalReady,
} from "../src/learn.ts";

const q = (over: Partial<QuestionSpec> & { id: string }): QuestionSpec => ({ prompt: "p", format: "short_answer", subskillIds: [], ...over });
const widget = (over: Partial<Widget> & { id: number }): Widget => ({
	workspaceId: "ws",
	payload: { kind: "question", check: "probe", question: q({ id: "q1" }) },
	status: "open",
	createdAt: "2026-01-01T00:00:00Z",
	...over,
});

test("normalizeDir and sameDir ignore trailing slashes and macOS /private", () => {
	expect(normalizeDir("/a/b///")).toBe("/a/b");
	expect(normalizeDir("/")).toBe("/");
	expect(sameDir("/var/folders/x/", "/private/var/folders/x")).toBe(true);
	expect(sameDir("/tmp/a", "/private/tmp/a/")).toBe(true);
	expect(sameDir("/private/varnish", "/varnish")).toBe(false);
	expect(sameDir("/a/b", "/a/c")).toBe(false);
});

test("workspaceForCwd matches a snapshot's dir, else root + id", () => {
	const list = [{ id: "algebra" }, { id: "algebra-2" }];
	const snaps = new Map([["algebra-2", { dir: "/private/var/h/workspaces/algebra-2" }]]);
	expect(workspaceForCwd("/var/h/workspaces/algebra/", list, "/var/h/workspaces", snaps)).toBe("algebra");
	expect(workspaceForCwd("/var/h/workspaces/algebra-2", list, "/var/h/workspaces", snaps)).toBe("algebra-2");
	expect(workspaceForCwd("/var/h/workspaces", list, "/var/h/workspaces", snaps)).toBeUndefined();
	expect(workspaceForCwd("/var/h/workspaces/algebra/sub", list, "/var/h/workspaces", snaps)).toBeUndefined();
	expect(workspaceForCwd(undefined, list, "/r", snaps)).toBeUndefined();
	expect(workspaceForCwd("/x/algebra", list, undefined, new Map())).toBeUndefined();
});

test("isLobby is the workspaces root itself", () => {
	expect(isLobby("/var/h/workspaces/", "/private/var/h/workspaces")).toBe(true);
	expect(isLobby("/var/h/workspaces/a", "/var/h/workspaces")).toBe(false);
	expect(isLobby(undefined, "/r")).toBe(false);
});

test("multi_select encoding sorts and de-duplicates; decoding ignores junk", () => {
	expect(encodeMulti([2, 0, 2, 1])).toBe("0,1,2");
	expect(encodeMulti([])).toBe("");
	expect(decodeMulti("2, 0,x,-1,2")).toEqual([0, 2]);
	expect(decodeMulti(undefined)).toEqual([]);
});

test("widgetQuestions: exam, question and exercise (keyed 'answer')", () => {
	const exam = widget({ id: 1, payload: { kind: "exam", purpose: "placement", title: "t", questions: [q({ id: "a" }), q({ id: "b" })] } });
	expect(widgetQuestions(exam).map((x) => x.id)).toEqual(["a", "b"]);
	expect(widgetQuestions(widget({ id: 2 })).map((x) => x.id)).toEqual(["q1"]);
	const ex = widget({ id: 3, payload: { kind: "exercise", check: "recall", title: "t", task: "do it", format: "code", language: "ts", starter: "// x", subskillIds: ["s"] } });
	const [only] = widgetQuestions(ex);
	expect(only).toMatchObject({ id: "answer", format: "code", language: "ts", starter: "// x", prompt: "do it" });
	const text = widget({ id: 4, payload: { kind: "exercise", check: "recall", title: "t", task: "x", format: "math", subskillIds: [] } });
	expect(widgetQuestions(text)[0]!.format).toBe("long_answer");
});

test("isAnswered: choices need a value, text must differ from the starter and not be blank", () => {
	expect(isAnswered(q({ id: "a", format: "multiple_choice" }), "0")).toBe(true);
	expect(isAnswered(q({ id: "a", format: "multiple_choice" }), "")).toBe(false);
	expect(isAnswered(q({ id: "a", format: "multi_select" }), undefined)).toBe(false);
	expect(isAnswered(q({ id: "a" }), "  ")).toBe(false);
	expect(isAnswered(q({ id: "a" }), "I don't know")).toBe(true);
	expect(isAnswered(q({ id: "a", format: "code", starter: "def f():\n    pass" }), "def f():\n    pass\n")).toBe(false);
	expect(isAnswered(q({ id: "a", format: "code", starter: "def f():" }), "def f():\n  return 1")).toBe(true);
});

test("answerProgress and buildAnswers: blanks are listed and sent as empty strings", () => {
	const qs = [q({ id: "a" }), q({ id: "b", format: "multiple_choice" }), q({ id: "c", format: "code", starter: "x" })];
	const values = { a: "yes", b: "", c: "x" };
	const p = answerProgress(qs, values);
	expect(p.answered).toBe(1);
	expect(p.total).toBe(3);
	expect(p.blank.map((x) => x.id)).toEqual(["b", "c"]);
	expect(buildAnswers(qs, values)).toEqual({ a: "yes", b: "", c: "" });
});

test("a question with parts is answered only when every part is written, and unfinished when some are", () => {
	const parts = q({ id: "p", parts: ["Compute it.", "Is it acute?"] });
	expect(isAnswered(parts, JSON.stringify(["90", "yes"]))).toBe(true);
	expect(isAnswered(parts, JSON.stringify(["90", " "]))).toBe(false);
	expect(isAnswered(parts, JSON.stringify(["", ""]))).toBe(false);
	expect(isAnswered(parts, "junk")).toBe(false);
	expect(isAnswered(parts, DONT_KNOW)).toBe(true);
	const qs = [parts, q({ id: "t" })];
	expect(answerProgress(qs, { p: JSON.stringify(["90", ""]), t: "x" })).toMatchObject({ answered: 1, total: 2, unfinished: 1 });
	expect(progressText("exam", qs, { p: JSON.stringify(["90", ""]), t: "x" })).toBe("1 of 2 answered, 1 unfinished");
	// A single question with parts counts its parts.
	expect(progressText("question", [parts], { p: "" })).toBe("Answer at least one part to submit.");
	expect(progressText("question", [parts], { p: JSON.stringify(["", "yes"]) })).toBe("1 of 2 parts answered");
	expect(progressText("question", [parts], { p: JSON.stringify(["90", "yes"]) })).toBe("");
	expect(answerProgress(qs, { p: "junk", t: "" })).toMatchObject({ answered: 0, unfinished: 0 });
	// A partial answer is still sent, normalised; junk and all-blank drafts go as "".
	expect(buildAnswers(qs, { p: JSON.stringify(["90", ""]), t: "" })).toEqual({ p: JSON.stringify(["90", ""]), t: "" });
	expect(buildAnswers(qs, { p: "junk", t: "" })).toEqual({ p: "", t: "" });
	expect(buildAnswers(qs, { p: JSON.stringify(["", ""]), t: "" })).toEqual({ p: "", t: "" });
});

test("drafts: key per workspace and widget; malformed data is dropped; other questions pruned", () => {
	expect(draftKey("algebra", 7)).not.toBe(draftKey("algebra", 8));
test("a single question with parts can be submitted with some parts blank, others only when answered", () => {
	const parts = q({ id: "p", parts: ["One?", "Two?", "Three?"] });
	const some = JSON.stringify(["", "yes", " "]);
	expect(canSubmitQuestion(parts, some)).toBe(true);
	expect(blankParts(parts, some)).toEqual(["(a)", "(c)"]);
	for (const done of [JSON.stringify(["1", "2", "3"]), DONT_KNOW]) {
		expect(canSubmitQuestion(parts, done)).toBe(true);
		expect(blankParts(parts, done)).toEqual([]);
	}
	for (const none of [undefined, "", "junk", JSON.stringify(["", " ", ""])]) {
		expect(canSubmitQuestion(parts, none)).toBe(false);
		expect(blankParts(parts, none)).toEqual([]);
	}
	expect(canSubmitQuestion(q({ id: "t" }), " ")).toBe(false);
	expect(canSubmitQuestion(q({ id: "t" }), "x")).toBe(true);
	expect(canSubmitQuestion(q({ id: "m", format: "match", choices: ["A", "B"], items: ["x", "y"] }), "0,")).toBe(false);
});

	expect(draftKey("a", 7)).not.toBe(draftKey("b", 7));
	expect(parseDraft('{"a":"1","b":2,"c":"x"}')).toEqual({ a: "1", c: "x" });
	expect(parseDraft("not json")).toEqual({});
	expect(parseDraft("[1]")).toEqual({});
	expect(parseDraft(null)).toEqual({});
	expect(pruneDraft([q({ id: "a" })], { a: "1", z: "2" })).toEqual({ a: "1" });
});

test("scoreOf and scoreLine count verdicts", () => {
	const grades = [{ verdict: "correct" }, { verdict: "correct" }, { verdict: "partial" }, { verdict: "incorrect" }] as const;
	expect(scoreOf(grades)).toEqual({ correct: 2, partial: 1, incorrect: 1, graded: 4 });
	expect(scoreLine(grades, 5)).toBe("2 of 5 correct, 1 partly correct");
	expect(scoreLine([{ verdict: "correct" }], 1)).toBe("1 of 1 correct");
});

test("matchWidget: by tool call id first, else by the marker in the output", () => {
	const ws = [widget({ id: 1, toolUseId: "toolu_a" }), widget({ id: 2, toolUseId: "toolu_b" }), widget({ id: 3 })];
	expect(matchWidget(ws, "toolu_b")?.id).toBe(2);
	expect(matchWidget(ws, "toolu_zzz", `Shown. ${widgetMarker(3)} Wait for the learner.`)?.id).toBe(3);
	expect(matchWidget(ws, "toolu_a", widgetMarker(3))?.id).toBe(1);
	expect(matchWidget(ws, "toolu_zzz", "no marker")).toBeUndefined();
	expect(matchWidget(ws, "toolu_zzz", widgetMarker(99))).toBeUndefined();
	expect(matchWidget(ws, "toolu_zzz")).toBeUndefined();
});

test("widgetSignature changes with status, answers and grades, not with identity", () => {
	const open = widget({ id: 1 });
	expect(widgetSignature(open)).toBe(widgetSignature({ ...open }));
	expect(widgetSignature(open)).not.toBe(widgetSignature({ ...open, status: "submitted", answers: { q1: "x" } }));
	expect(widgetSignature({ ...open, status: "graded", grades: [{ questionId: "q1", verdict: "correct", feedback: "ok" }] })).not.toBe(widgetSignature({ ...open, status: "graded" }));
});

test("levelSegments fills up to the level and marks the target", () => {
	const segs = levelSegments(3, 4);
	expect(segs.map((s) => s.filled)).toEqual([true, true, true, false, false]);
	expect(segs.findIndex((s) => s.target)).toBe(3);
	expect(levelSegments(0, 5).some((s) => s.filled)).toBe(false);
});

const sub = (id: string, branch?: string): Subskill => ({ id, name: id, description: "", branch, level: 0 });

test("groupByBranch keeps first-appearance order and ungrouped skills together", () => {
	const groups = groupByBranch([sub("a", "X"), sub("b"), sub("c", "X"), sub("d", "Y")]);
	expect(groups.map((g) => [g.branch, g.items.map((i) => i.id)])).toEqual([
		["X", ["a", "c"]],
		[undefined, ["b"]],
		["Y", ["d"]],
	]);
});

test("formatSize, timeAgo, excerpt, stripDataUrl, isHttpUrl", () => {
	expect(formatSize(512)).toBe("512 B");
	expect(formatSize(2048)).toBe("2 KB");
	expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
	expect(formatSize(undefined)).toBe("");
	const now = Date.parse("2026-06-10T12:00:00Z");
	expect(timeAgo("2026-06-10T11:59:50Z", now)).toBe("just now");
	expect(timeAgo("2026-06-10T11:30:00Z", now)).toBe("30 min ago");
	expect(timeAgo("2026-06-10T09:00:00Z", now)).toBe("3 h ago");
	expect(timeAgo("2026-06-08T12:00:00Z", now)).toBe("2 d ago");
	expect(timeAgo("2026-05-01T12:00:00Z", now)).toBe("2026-05-01");
	expect(timeAgo("garbage", now)).toBe("");
	expect(excerpt("short")).toBe("short");
	expect(excerpt("word ".repeat(50), 40).endsWith("…")).toBe(true);
	expect(stripDataUrl("data:text/plain;base64,QUJD")).toBe("QUJD");
	expect(isHttpUrl("https://a.b")).toBe(true);
	expect(isHttpUrl("javascript:alert(1)")).toBe(false);
	expect(isHttpUrl(undefined)).toBe(false);
});

const file = (name: string, size = 10, lastModified = 1) => ({ name, size, lastModified });

test("chooseAttachments skips duplicates by name, size and modified time", () => {
	const a = file("a.pdf");
	const r = chooseAttachments([a], [file("a.pdf"), file("a.pdf", 11), file("a.pdf", 10, 2)]);
	expect(r.chosen.map((f) => `${f.size}|${f.lastModified}`)).toEqual(["10|1", "11|1", "10|2"]);
	expect(r.problems).toEqual([]);
});

test("chooseAttachments rejects oversize and empty files with a reason", () => {
	const r = chooseAttachments([], [file("big", 100), file("none", 0), file("ok", 5)], { maxBytes: 50, maxFiles: 10 });
	expect(r.chosen.map((f) => f.name)).toEqual(["ok"]);
	expect(r.problems).toHaveLength(2);
	expect(r.problems[0]).toContain("big is too large");
	expect(r.problems[1]).toContain("none is empty");
});

test("chooseAttachments caps the count and keeps what fits", () => {
	const r = chooseAttachments([file("a")], [file("b"), file("c"), file("d")], { maxBytes: 50, maxFiles: 2 });
	expect(r.chosen.map((f) => f.name)).toEqual(["a", "b"]);
	expect(r.problems).toEqual(["A workspace holds at most 2 references."]);
});

test("chooseAttachments counts existing files toward the cap but reports the cap itself", () => {
	const r = chooseAttachments([], [file("a"), file("b")], { maxBytes: 50, maxFiles: 100, existing: 99 });
	expect(r.chosen.map((f) => f.name)).toEqual(["a"]);
	expect(r.problems).toEqual(["A workspace holds at most 100 references."]);
});

test("chooseAttachments handles a mixed batch without mutating the current list", () => {
	const current = [file("a")];
	const r = chooseAttachments(current, [file("a"), file("e", 0), file("f", 99), file("g")], { maxBytes: 50, maxFiles: 5 });
	expect(r.chosen.map((f) => f.name)).toEqual(["a", "g"]);
	expect(r.problems).toHaveLength(2);
	expect(current).toHaveLength(1);
});

test("DONT_KNOW counts as answered for every format, even with a starter, and is passed through", () => {
	const choice = q({ id: "c", format: "multiple_choice" });
	const multi = q({ id: "m", format: "multi_select" });
	const text = q({ id: "t" });
	const code = q({ id: "k", format: "code", starter: "def f():" });
	for (const question of [choice, multi, text, code]) expect(isAnswered(question, DONT_KNOW)).toBe(true);
	expect(decodeMulti(DONT_KNOW)).toEqual([]);
	const qs = [choice, multi, text, code];
	expect(answerProgress(qs, { c: DONT_KNOW, m: "", t: DONT_KNOW, k: "def f():" })).toMatchObject({ answered: 2, total: 4 });
	expect(buildAnswers(qs, { c: DONT_KNOW, m: "1,2", t: DONT_KNOW, k: DONT_KNOW })).toEqual({ c: DONT_KNOW, m: "1,2", t: DONT_KNOW, k: DONT_KNOW });
});

const matchQ = q({ id: "m", format: "match", items: ["a", "b", "c", "d"], choices: ["w", "x", "y", "z"] });
const orderQ = q({ id: "o", format: "order", items: ["a", "b", "c"] });

test("match answers encode one entry per item and decode leniently", () => {
	expect(encodeMatch([2, 0, undefined, 3])).toBe("2,0,,3");
	expect(encodeMatch([undefined, undefined])).toBe("");
	expect(decodeMatch("2,0,,3", 4, 4)).toEqual([2, 0, undefined, 3]);
	expect(decodeMatch("", 3)).toEqual([undefined, undefined, undefined]);
	expect(decodeMatch(DONT_KNOW, 2)).toEqual([undefined, undefined]);
	expect(decodeMatch("1,9,x,-1,2", 4, 4)).toEqual([1, undefined, undefined, undefined]);
	expect(decodeMatch("1", 3, 4)).toEqual([1, undefined, undefined]);
});

test("order answers encode the sequence and drop junk, duplicates and out-of-range indexes", () => {
	expect(encodeOrder([2, 0])).toBe("2,0");
	expect(encodeOrder([])).toBe("");
	expect(decodeOrder("2,0,1", 3)).toEqual([2, 0, 1]);
	expect(decodeOrder("2,2,x,7,0,", 3)).toEqual([2, 0]);
	expect(decodeOrder("", 3)).toEqual([]);
	expect(decodeOrder(DONT_KNOW, 3)).toEqual([]);
});

test("isAnswered: match and order need every item placed; DONT_KNOW always counts", () => {
	expect(isAnswered(matchQ, "2,0,1,3")).toBe(true);
	expect(isAnswered(matchQ, "2,0,,3")).toBe(false);
	expect(isAnswered(matchQ, "")).toBe(false);
	expect(isAnswered(matchQ, "2,0,1,9")).toBe(false);
	expect(isAnswered(orderQ, "2,0,1")).toBe(true);
	expect(isAnswered(orderQ, "2,0")).toBe(false);
	expect(isAnswered(orderQ, "2,2,2")).toBe(false);
	expect(isAnswered(matchQ, DONT_KNOW)).toBe(true);
	expect(isAnswered(orderQ, DONT_KNOW)).toBe(true);
});

test("progressText: an exam counts answers, a single question hints at what is missing", () => {
	const t = q({ id: "t" });
	expect(progressText("exam", [matchQ, orderQ, t], { m: "2,,,3", o: DONT_KNOW, t: "x" })).toBe("2 of 3 answered, 1 unfinished");
	expect(progressText("exam", [t], { t: "x" })).toBe("1 of 1 answered");
	expect(progressText("question", [matchQ], { m: "" })).toBe("Place every item to submit.");
	expect(progressText("question", [matchQ], { m: "1,,," })).toBe("1 of 4 placed");
	expect(progressText("question", [orderQ], { o: "" })).toBe("Drag the items into order to submit.");
	expect(progressText("question", [orderQ], { o: "2,0" })).toBe("2 of 3 placed");
	expect(progressText("question", [orderQ], { o: "2,0,1" })).toBe("");
	expect(progressText("question", [t], { t: "" })).toBe("Write your answer to submit.");
	expect(progressText("question", [t], { t: "x" })).toBe("");
});

test("blankMessage names what to do per format", () => {
	expect(blankMessage(matchQ)).toBe("Place every item first.");
	expect(blankMessage(orderQ)).toBe("Drag the items into order first.");
	expect(blankMessage(q({ id: "t" }))).toBe("Write your answer first.");
	expect(blankMessage(q({ id: "p", parts: ["a?", "b?"] }))).toBe("Answer at least one part first.");
});

test("buildAnswers sends partial match and order answers, and counts them as unfinished", () => {
	const qs = [matchQ, orderQ, q({ id: "t" })];
	const values = { m: "2,,,3", o: "2,2,x,0", t: "" };
	expect(buildAnswers(qs, values)).toEqual({ m: "2,,,3", o: "2,0", t: "" });
	const p = answerProgress(qs, values);
	expect(p).toMatchObject({ answered: 0, total: 3, unfinished: 2 });
	expect(p.blank).toHaveLength(3);
	expect(buildAnswers(qs, { m: "junk", o: "7", t: "x" })).toEqual({ m: "", o: "", t: "x" });
	expect(buildAnswers(qs, { m: "0,1,2,3", o: DONT_KNOW, t: DONT_KNOW })).toEqual({ m: "0,1,2,3", o: DONT_KNOW, t: DONT_KNOW });
	expect(answerProgress(qs, { m: "0,1,2,3", o: DONT_KNOW }).unfinished).toBe(0);
});

test("buildAnswers re-encodes full but non-canonical match and order values from a draft", () => {
	expect(buildAnswers([orderQ], { o: "2,2,0,1" })).toEqual({ o: "2,0,1" });
	expect(buildAnswers([orderQ], { o: "2, 0, 1" })).toEqual({ o: "2,0,1" });
	expect(buildAnswers([matchQ], { m: "0,1,2,3,9" })).toEqual({ m: "0,1,2,3" });
	expect(buildAnswers([matchQ], { m: " 0, 1, 2, 3 " })).toEqual({ m: "0,1,2,3" });
});

test("pruneDraft keeps match and order values as they are", () => {
	expect(pruneDraft([matchQ, orderQ], { m: "1,,,", o: "2", other: "x" })).toEqual({ m: "1,,,", o: "2" });
});

test("closedBookNotice names the kind and where the test is", () => {
	expect(closedBookNotice("exam", true)).toContain("this exam");
	expect(closedBookNotice("exercise", true)).toContain("this exercise");
	expect(closedBookNotice("question", false)).toContain("another chat of this workspace");
});

// --- terminal exercises ---


const termEntry = (seq: number, over: Partial<TerminalEntry> = {}): TerminalEntry => ({ seq, command: `c${seq}`, output: "", exitCode: 0, cwd: ".", durationMs: 1, ranAt: "2026-01-01T00:00:00Z", ...over });

test("cwdLabel names the scratch folder and paths under it", () => {
	expect(cwdLabel(".")).toBe("scratch");
	expect(cwdLabel(undefined)).toBe("scratch");
	expect(cwdLabel("src/lib")).toBe("scratch/src/lib");
	expect(cwdLabel("/etc")).toBe("/etc");
});

test("entryStatus: clean runs say nothing, failures and shell events do", () => {
	expect(entryStatus(termEntry(1))).toEqual([]);
	expect(entryStatus(termEntry(1, { exitCode: 2 }))).toEqual([{ kind: "error", text: "exit code 2" }]);
	expect(entryStatus(termEntry(1, { exitCode: null, timedOut: true }))[0]!.text).toBe(`timed out after ${TERMINAL_TIMEOUT_MS / 1000} s; the shell was restarted`);
	expect(entryStatus(termEntry(1, { exitCode: null, shellExited: true }))[0]!.text).toBe("the shell exited; the next command starts a new one");
	expect(entryStatus(termEntry(1, { truncated: true }))).toEqual([{ kind: "info", text: "output truncated" }]);
});

test("mergeEntries unions by seq, later wins, oldest first", () => {
	const merged = mergeEntries([termEntry(2), termEntry(1)], [termEntry(2, { output: "x" }), termEntry(3)]);
	expect(merged.map((e) => e.seq)).toEqual([1, 2, 3]);
	expect(merged[1]!.output).toBe("x");
	expect(mergeEntries([termEntry(1)], undefined)).toHaveLength(1);
});

test("history navigation walks the commands and back to the draft", () => {
	const cmds = ["ls", "pwd"];
	expect(historyStep(cmds, 2, -1, "typing")).toEqual({ pos: 1, value: "pwd" });
	expect(historyStep(cmds, 1, -1, "typing")).toEqual({ pos: 0, value: "ls" });
	expect(historyStep(cmds, 0, -1, "typing")).toBeUndefined();
	expect(historyStep(cmds, 1, 1, "typing")).toEqual({ pos: 2, value: "typing" });
	expect(historyStep(cmds, 2, 1, "typing")).toBeUndefined();
	expect(historyStep([], 0, -1, "")).toBeUndefined();
});

test("caretOnEdge only walks the history from the first or last line", () => {
	expect(caretOnEdge("a\nb", 1, 1, -1)).toBe(true);
	expect(caretOnEdge("a\nb", 3, 3, -1)).toBe(false);
	expect(caretOnEdge("a\nb", 3, 3, 1)).toBe(true);
	expect(caretOnEdge("a\nb", 0, 0, 1)).toBe(false);
	expect(caretOnEdge("abc", 0, 2, -1)).toBe(false);
});

test("terminal helpers: problems, readiness, formats, ANSI", () => {
	expect(commandProblem("ls")).toBeUndefined();
	expect(commandProblem("x".repeat(5000))).toContain("too long");
	expect(terminalReady(0, false)).toBe(false);
	expect(terminalReady(1, false)).toBe(true);
	expect(terminalReady(0, true)).toBe(true);
	expect(stripAnsi("\u001b[31mred\u001b[0m ok")).toBe("red ok");
	expect(isTerminalWidget({ payload: { kind: "exercise", format: "terminal" } } as never)).toBe(true);
	expect(isTerminalWidget({ payload: { kind: "exercise", format: "code" } } as never)).toBe(false);
});

const examWidget = (purpose: "placement" | "final") => ({ payload: { kind: "exam", purpose } }) as never;
const snapOf = (phase: string, widgets: unknown[] = []) => ({ workspace: { phase }, widgets }) as never;

test("placementStalled: placement, no placement exam and an idle tutor", () => {
	expect(placementStalled(snapOf("placement"), false)).toBe(true);
	expect(placementStalled(snapOf("placement"), true)).toBe(false);
	expect(placementStalled(snapOf("setup"), false)).toBe(false);
	expect(placementStalled(snapOf("learning"), false)).toBe(false);
	expect(placementStalled(snapOf("placement", [examWidget("final")]), false)).toBe(true);
	expect(placementStalled(snapOf("placement", [examWidget("placement")]), false)).toBe(false);
});

test("dragPlan reaches every slot with equal-height cards", () => {
	// Three 40px cards with a 6px gap.
	const rects = [{ top: 0, bottom: 40 }, { top: 46, bottom: 86 }, { top: 92, bottom: 132 }];
	expect(dragPlan(rects, 0, 0)).toEqual({ dy: 0, target: 0 });
	expect(dragPlan(rects, 0, 30)).toEqual({ dy: 30, target: 1 });
	expect(dragPlan(rects, 0, 500)).toEqual({ dy: 92, target: 2 });
	expect(dragPlan(rects, 2, -500)).toEqual({ dy: -92, target: 0 });
	expect(dragPlan(rects, 1, -10)).toEqual({ dy: -10, target: 1 });
	expect(dragPlan(rects, 1, -30)).toEqual({ dy: -30, target: 0 });
});

test("dragPlan moves a tall card past short ones and a short card past tall ones to the ends", () => {
	const rects = [{ top: 0, bottom: 40 }, { top: 46, bottom: 206 }, { top: 212, bottom: 252 }];
	expect(dragPlan(rects, 1, -500)).toEqual({ dy: -46, target: 0 });
	expect(dragPlan(rects, 1, 500)).toEqual({ dy: 46, target: 2 });
	expect(dragPlan(rects, 0, 500)).toEqual({ dy: 212, target: 2 });
	expect(dragPlan(rects, 0, 100)).toEqual({ dy: 100, target: 1 });
	expect(dragPlan(rects, 2, -500)).toEqual({ dy: -212, target: 0 });
});

test("dragPlan with one card or a bad index stays put", () => {
	expect(dragPlan([{ top: 0, bottom: 40 }], 0, 99)).toEqual({ dy: 0, target: 0 });
	expect(dragPlan([], 0, 99)).toEqual({ dy: 0, target: 0 });
});

test("submitShortcut names Cmd on Apple devices and Ctrl elsewhere", () => {
	for (const platform of ["MacIntel", "iPhone", "iPad"]) expect(submitShortcut(platform)).toEqual({ hint: "⌘Enter", aria: "Meta+Enter" });
	for (const platform of ["Win32", "Linux x86_64", ""]) expect(submitShortcut(platform)).toEqual({ hint: "Ctrl+Enter", aria: "Control+Enter" });
});

const key = (over: Partial<KeyboardEvent>) => ({ key: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...over });

test("isSubmitChord takes Cmd+Enter or Ctrl+Enter only", () => {
	expect(isSubmitChord(key({ metaKey: true }))).toBe(true);
	expect(isSubmitChord(key({ ctrlKey: true }))).toBe(true);
	expect(isSubmitChord(key({}))).toBe(false);
	expect(isSubmitChord(key({ metaKey: true, shiftKey: true }))).toBe(false);
	expect(isSubmitChord(key({ ctrlKey: true, altKey: true }))).toBe(false);
	expect(isSubmitChord(key({ metaKey: true, isComposing: true }))).toBe(false);
	expect(isSubmitChord(key({ metaKey: true, key: "a" }))).toBe(false);
});

test("targetLabel names the target level, also one below 4", () => {
	expect(targetLabel(3)).toEndWith("(3/5)");
	expect(targetLabel(3)).not.toContain("Independent");
	expect(targetLabel(4)).toBe("Independent (4/5)");
	expect(targetLabel(5)).toBe("Full mastery (5/5)");
});

test("groupByBranch also groups planned subskills", () => {
	const groups = groupByBranch([{ id: "a", branch: "x" }, { id: "b" }, { id: "c", branch: "x" }]);
	expect(groups.map((g) => [g.branch, g.items.map((i) => i.id)])).toEqual([["x", ["a", "c"]], [undefined, ["b"]]]);
});

test("closedBookCutoffs gives each role one cutoff: before the card where it is, else everything", () => {
	const roles = ["tutor", "tester"];
	expect(closedBookCutoffs(undefined, undefined, roles, "s1").size).toBe(0);
	const open = { kind: "exam" as const, sessionId: "s1" };
	const hit = closedBookCutoffs(open, { role: "tutor", toolId: "t9" }, roles, "s1");
	expect([...hit.keys()]).toEqual(["tutor"]);
	expect(hit.get("tutor")).toMatchObject({ before: "t9", here: true });
	const all = closedBookCutoffs(open, undefined, roles, "s1");
	expect([...all.keys()]).toEqual(roles);
	expect(all.get("tester")).toMatchObject({ here: true, all: true });
	expect(all.get("tester")).not.toHaveProperty("before");
	expect(closedBookCutoffs(open, undefined, roles, "s2").get("tutor")?.here).toBe(false);
	expect(closedBookCutoffs({ kind: "exam" }, undefined, roles, undefined).get("tutor")?.here).toBe(false);
});

const sessions = [
	{ id: "a", cwd: "/r" },
	{ id: "b", cwd: "/r/x" },
	{ id: "c", cwd: "/r/x" },
	{ id: "d", cwd: "/elsewhere" },
];
const workspaces = [{ id: "x" }, { id: "y" }];
test("places chats by the map, keeps empty courses and the lobby apart", () => {
	const g = courseGroups({ sessions, workspaces, chats: new Map([["b", "x"], ["c", "x"]]), root: "/r" });
	expect(g.lobby.map((s) => s.id)).toEqual(["a"]);
	expect(g.courses.map((c) => [c.workspace.id, c.sessions.length, c.atCap])).toEqual([["x", 2, false], ["y", 0, false]]);
});
test("a session in a course is not in the lobby; the cap marks full courses", () => {
	const g = courseGroups({ sessions, workspaces, chats: new Map([["a", "y"], ["b", "x"]]), root: "/r", max: 1 });
	expect(g.lobby).toEqual([]);
	expect(g.courses.map((c) => c.atCap)).toEqual([true, true]);
});

test("a planner chat is pinned above its course's chats and doesn't count for the cap", () => {
	const g = courseGroups({ sessions: [...sessions, { id: "e", cwd: "/r" }], workspaces, chats: new Map([["b", "x"], ["c", "x"]]), planners: new Map([["e", "x"]]), root: "/r", max: 3 });
	expect(g.lobby.map((s) => s.id)).toEqual(["a"]);
	expect(g.courses[0]!.sessions.map((s) => s.id)).toEqual(["e", "b", "c"]);
	expect(g.courses[0]!.atCap).toBe(false);
});
test("a planner chat of an unlisted course stays in the lobby", () => {
	const g = courseGroups({ sessions, workspaces, chats: new Map(), planners: new Map([["a", "gone"]]), root: "/r" });
	expect(g.lobby.map((s) => s.id)).toContain("a");
});

const footW = (id: number, o: Partial<Widget> = {}) => ({ id, sessionId: "s1", status: "open", ...o }) as Widget;

test("footWidget: the chat's latest non-superseded widget, when it is tool-less and no card shows it", () => {
	const ws = [footW(1), footW(2, { sessionId: "s2" }), footW(3, { toolUseId: "t" }), footW(4, { status: "graded" }), footW(5, { status: "superseded" })];
	expect(footWidget(ws, "s1", new Set())?.id).toBe(4);
	expect(footWidget(ws, "s1", new Set([4]))).toBeUndefined();
	expect(footWidget(ws, "s2", new Set())?.id).toBe(2);
	expect(footWidget([...ws, footW(6, { toolUseId: "u" })], "s1", new Set())).toBeUndefined();
	expect(footWidget(ws, undefined, new Set())).toBeUndefined();
});

test("a junk selection in a choice part counts as blank and is never sent", () => {
	const mixed = q({ id: "p", parts: [{ prompt: "Acute?", choices: ["yes", "no"] }, { prompt: "Which?", choices: ["x", "y"], multi: true }, "Why?"] });
	const junk = JSON.stringify(["7", "1,1,9", "so"]);
	expect(isAnswered(mixed, junk)).toBe(false);
	expect(blankParts(mixed, junk)).toEqual(["(a)"]);
	expect(progressText("question", [mixed], { p: junk })).toBe("2 of 3 parts answered");
	expect(buildAnswers([mixed], { p: junk })).toEqual({ p: JSON.stringify(["", "1", "so"]) });
	expect(buildAnswers([mixed], { p: JSON.stringify(["5", "x", ""]) })).toEqual({ p: "" });
	expect(isAnswered(mixed, JSON.stringify(["1", "0,1", "so"]))).toBe(true);
});
