import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LearnStore } from "../src/db.ts";
import { createLearnServer, createPlanServer, LEARN_TOOLS, learnTool, learnTools, PLAN_TOOLS, planTools, SIDE_TOOLS, TUTOR_TOOLS } from "../src/tools.ts";
import { makePdf } from "./make-pdf.ts";
import { makeZip } from "./zip.ts";
import { DONT_KNOW, PLAN_MARKER_RE, widgetMarker } from "@get-ouroboros/metalearn-protocol";

const homes: string[] = [];
const stores: LearnStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const subs = [
	{ id: "vectors", name: "Vectors", description: "Add and scale vectors." },
	{ id: "eigen", name: "Eigenvalues", description: "Find eigenvalues." },
];

function setup() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-tools-")));
	homes.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	const id = store.createWorkspace({ name: "Linear algebra", goal: "Understand PCA" }).id;
	const tools = learnTools(store, id, { sessionId: "sess-1" });
	const call = async (name: string, args: Record<string, unknown> = {}, toolUseId?: string) => {
		const t = tools.find((x) => x.name === name);
		if (!t) throw new Error(`no tool ${name}`);
		const r = await t.handler(args as never, toolUseId ? { _meta: { "claudecode/toolUseId": toolUseId } } : {});
		return { text: r.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: r.isError === true };
	};
	return { store, id, tools, call };
}

const exam = (purpose: string, qs: Record<string, unknown>[]) => ({ purpose, title: "Exam", questions: qs });
const qa = (id: string, sub: string[], extra: Record<string, unknown> = {}) => ({ id, prompt: `Q ${id}?`, format: "short_answer", subskillIds: sub, ...extra });

/** Placement phase, map saved, placement exam shown, answered, graded, starting levels set, now learning. */
async function toLearning(s: ReturnType<typeof setup>) {
	s.store.setPhase(s.id, "placement", "learner");
	expect((await s.call("skill_map_save", { topic: "LA", technical: false, subskills: subs })).isError).toBe(false);
	const shown = await s.call("show_exam", exam("placement", [qa("q1", ["vectors"], { answer_key: "SECRET-A" }), qa("q2", ["eigen"]), qa("q3", ["eigen", "vectors"])]), "toolu_1");
	expect(shown.isError).toBe(false);
	const wid = s.store.listWidgets(s.id)[0]?.id ?? 0;
	s.store.submitWidget(s.id, wid, { q1: "a" });
	const g = await s.call("grade", { widgetId: wid, grades: ["q1", "q2", "q3"].map((questionId) => ({ questionId, verdict: "partial", feedback: "close" })), summary: "ok" });
	expect(g.isError).toBe(false);
	expect(g.text).toContain("set_phase learning");
	expect(g.text).toContain("in this same turn, show the first question or exercise");
	expect(g.text).not.toContain("`intro` of the next widget");
	for (const sub of subs) expect((await s.call("set_level", { subskillId: sub.id, level: 1, reason: "placement" })).isError).toBe(false);
	const learning = await s.call("set_phase", { phase: "learning" });
	expect(learning.isError).toBe(false);
	expect(learning.text).toContain("Show the first question or exercise (show_question or show_exercise)");
	return wid;
}

test("the tool lists and the server", () => {
	expect(learnTool("grade")).toBe("mcp__learn__grade");
	expect([...TUTOR_TOOLS]).toEqual([...LEARN_TOOLS]);
	expect([...SIDE_TOOLS]).toEqual(["workspace_status", "widget_get"]);
	const { store, id, tools } = setup();
	expect(tools.map((t) => t.name)).toEqual([...LEARN_TOOLS]);
	for (const t of tools) {
		expect(t.description.length).toBeGreaterThan(60);
		for (const [field, schema] of Object.entries(t.inputSchema)) expect([t.name, field, (schema as { description?: string }).description?.length ?? 0]).not.toEqual([t.name, field, 0]);
		expect(t.annotations?.readOnlyHint).toBe(SIDE_TOOLS.includes(t.name as never));
	}
	const server = createLearnServer(store, id, { tools: SIDE_TOOLS });
	expect(server.name).toBe("learn");
	expect(server.type).toBe("sdk");
});

test("refusals come back as readable error results", async () => {
	const s = setup();
	let r = await s.call("skill_map_save", { topic: "LA", technical: false, subskills: subs });
	expect(r).toMatchObject({ isError: true });
	expect(r.text).toContain("not in setup");
	r = await s.call("set_phase", { phase: "learning" });
	expect(r.isError).toBe(true);
	expect(r.text).toContain("cannot move");
	r = await s.call("widget_get", { widgetId: 99 });
	expect(r).toMatchObject({ isError: true, text: "There is no widget 99 in this workspace." });
	r = await s.call("show_exam", exam("placement", [qa("q1", ["vectors"])]));
	expect(r.isError).toBe(true);
	expect(r.text).toContain("placement phase");
	r = await s.call("misconception_resolve", { id: 5 });
	expect(r.isError).toBe(true);
});

test("workspace_status describes the phase, references and the map", async () => {
	const s = setup();
	s.store.addNote(s.id, { title: "Notes", text: "x" });
	s.store.addLink(s.id, { url: "https://example.com/la" });
	let r = await s.call("workspace_status");
	expect(r.text).toContain("# Linear algebra");
	expect(r.text).toContain("Goal: Understand PCA");
	expect(r.text).toContain("Phase: setup");
	expect(r.text).toContain(`Read \`${join(s.store.dirOf(s.id), "references", "notes.md")}\``);
	expect(r.text).toContain("working directory is");
	expect(r.text).toContain(join(s.store.dirOf(s.id), "scratch"));
	expect(r.text).toContain("https://example.com/la");
	await toLearning(s);
	r = await s.call("workspace_status");
	expect(r.text).toContain("Phase: learning");
	expect(r.text).toContain("- eigen: Eigenvalues: level 1 (heard of it)");
	expect(r.text).toContain("Last change: placement");
	expect(r.text).toContain("Evidence toward 2: 0 correct since its level last changed, none unprompted; set_level to 2 would be refused");
});

test("workspace_status reports evidence, widgets and attempts as they build up", async () => {
	const s = setup();
	await toLearning(s);
	expect((await s.call("record_attempt", { subskillId: "eigen", check: "probe", verdict: "correct", note: "got it" })).text).toContain("1 correct since its level last changed, none unprompted");
	let r = await s.call("set_level", { subskillId: "eigen", level: 2, reason: "x" });
	expect(r.isError).toBe(true);
	expect(r.text).toBe("Raising eigen to 2 needs 2 correct checks since its level last changed, at least one unprompted (recall, review or final); it has 1 correct check, none unprompted.");
	await s.call("record_attempt", { subskillId: "eigen", check: "recall", verdict: "correct" });
	await s.call("misconception_add", { subskillId: "eigen", text: "confuses trace with determinant" });
	await s.call("show_question", { check: "probe", question: qa("x1", ["eigen"]) });
	const st = (await s.call("workspace_status")).text;
	expect(st).toContain("Evidence toward 2: 2 correct since its level last changed, 1 unprompted; set_level to 2 would pass");
	expect(st).toContain("eigen: recall correct");
	expect(st).toContain("confuses trace with determinant");
	expect(st).toContain("Widget 2: question (probe), open");
	r = await s.call("set_level", { subskillId: "eigen", level: 2, reason: "two correct checks" });
	expect(r).toMatchObject({ isError: false });
	expect(r.text).toContain("level 2 (can follow along)");
	expect((await s.call("workspace_status")).text).toContain("toward 3: 0 correct");
});

test("show tools return the marker and the end-your-turn instruction, and keep the ids", async () => {
	const s = setup();
	await toLearning(s);
	const r = await s.call("show_question", { check: "recall", question: qa("m", ["eigen"], { format: "multiple_choice", choices: ["a", "b"] }) }, "toolu_77");
	expect(r.isError).toBe(false);
	const w = s.store.listWidgets(s.id).at(-1);
	expect(r.text).toContain(widgetMarker(w?.id ?? 0));
	expect(r.text).toContain("End your turn");
	expect(w).toMatchObject({ sessionId: "sess-1", toolUseId: "toolu_77", status: "open" });
	const ex = await s.call("show_exercise", { check: "teach_back", title: "Explain", task: "Explain it", format: "text", subskillIds: ["eigen"], hint: "think of Av", answer_key: "SECRET-EX" });
	const w2 = s.store.listWidgets(s.id).at(-1);
	expect(ex.text).toContain(widgetMarker(w2?.id ?? 0));
	expect(w2?.payload).toMatchObject({ kind: "exercise", hint: "think of Av" });
	expect(s.store.widget(s.id, w?.id ?? 0)?.status).toBe("superseded");
	// no tool_use id: still shown
	expect(s.store.listWidgets(s.id).at(-1)?.toolUseId).toBeUndefined();
	// show-time refusals
	let bad = await s.call("show_question", { check: "final", question: qa("z", ["eigen"]) });
	expect(bad.isError).toBe(true);
	bad = await s.call("show_question", { check: "probe", question: qa("z", ["ghost"]) });
	expect(bad.text).toContain("unknown subskill");
	bad = await s.call("show_exercise", { check: "probe", title: "t", task: "t", format: "code", subskillIds: [] });
	expect(bad.text).toContain("at least one subskill");
});

test("an intro put inside the question is shown like the tool's own; the two are joined when they differ", async () => {
	const s = setup();
	await toLearning(s);
	const shown = async (id: string, intro: string | undefined, inner: string) => {
		const r = await s.call("show_question", { check: "probe", ...(intro ? { intro } : {}), question: qa(id, ["eigen"], { intro: inner }) });
		expect(r.isError).toBe(false);
		const w = s.store.listWidgets(s.id).find((x) => x.payload.kind === "question" && x.payload.question.id === id);
		if (w?.payload.kind !== "question") throw new Error("no question widget");
		expect(w.payload.question).not.toHaveProperty("intro");
		return w.payload.intro;
	};
	expect(await shown("n1", undefined, " A bank asks ten experts. ")).toBe("A bank asks ten experts.");
	expect(await shown("n2", "Same.", "Same.")).toBe("Same.");
	expect(await shown("n3", "First.", "Second.")).toBe("First.\n\nSecond.");
	expect(await shown("n4", undefined, "  ")).toBeUndefined();
});

test("show_question's schema keeps an intro inside the question and refuses unknown fields there", () => {
	const { tools } = setup();
	const question = (tools.find((t) => t.name === "show_question")!.inputSchema as unknown as Record<string, { safeParse(v: unknown): { success: boolean; data?: unknown; error?: { message: string } } }>).question!;
	const ok = question.safeParse(qa("q", ["eigen"], { intro: "Setup." }));
	expect(ok.data).toMatchObject({ intro: "Setup." });
	const bad = question.safeParse(qa("q", ["eigen"], { scenario: "A bank..." }));
	expect(bad.success).toBe(false);
	expect(bad.error?.message).toContain("scenario");
});

test("an intro is stored on question and exercise widgets and shown by widget_get; an empty one is dropped", async () => {
	const s = setup();
	await toLearning(s);
	await s.call("show_question", { check: "probe", intro: "  **Eigenvectors** keep their direction.  ", question: qa("i1", ["eigen"]) });
	const w = s.store.listWidgets(s.id).at(-1);
	expect(w?.payload).toMatchObject({ kind: "question", intro: "**Eigenvectors** keep their direction." });
	const got = await s.call("widget_get", { widgetId: w?.id ?? 0 });
	expect(got.text).toContain("Intro: **Eigenvectors** keep their direction.");
	await s.call("show_exercise", { check: "teach_back", intro: "Worked example: Av = 2v", title: "Explain", task: "Explain it", format: "text", subskillIds: ["eigen"] });
	const ex = s.store.listWidgets(s.id).at(-1);
	expect(ex?.payload).toMatchObject({ kind: "exercise", intro: "Worked example: Av = 2v" });
	expect((await s.call("widget_get", { widgetId: ex?.id ?? 0 })).text).toContain("Intro: Worked example: Av = 2v");
	await s.call("show_question", { check: "probe", intro: "   ", question: qa("i2", ["eigen"]) });
	const empty = s.store.listWidgets(s.id).at(-1);
	expect(empty?.payload).not.toHaveProperty("intro");
});

test("answer keys are visible through widget_get only, never in status", async () => {
	const s = setup();
	await toLearning(s);
	const wid = s.store.listWidgets(s.id)[0]?.id ?? 0;
	const got = await s.call("widget_get", { widgetId: wid });
	expect(got.text).toContain("Answer key: SECRET-A");
	expect(got.text).toContain("Answer: a");
	expect(got.text).toContain("Grade: partial. Feedback: close");
	expect((await s.call("workspace_status")).text).not.toContain("SECRET");
});

test("widget_get tells a blank answer from an explicit \"I don't know\"", async () => {
	const s = setup();
	await toLearning(s);
	const blank = s.store.listWidgets(s.id)[0]?.id ?? 0;
	expect((await s.call("widget_get", { widgetId: blank })).text).toContain("(blank: the learner left it empty)");
	await s.call("show_question", { check: "probe", question: qa("d1", ["eigen"]) });
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	s.store.submitWidget(s.id, wid, { d1: DONT_KNOW });
	expect((await s.call("widget_get", { widgetId: wid })).text).toContain('(the learner chose "I don\'t know")');
});

test("grade with revise says it revised, and keeps the open question open", async () => {
	const s = setup();
	await toLearning(s);
	const grade = (widgetId: number, verdict: string, revise?: boolean) => s.call("grade", { widgetId, grades: [{ questionId: "r1", verdict, feedback: "f" }], revise });
	await s.call("show_question", { check: "recall", question: qa("r1", ["eigen"]) });
	const wid = s.store.listWidgets(s.id).at(-1)!.id;
	await grade(wid, "incorrect");
	const alone = await grade(wid, "partial", true);
	expect(alone.text).toContain("goes in the `intro` of the next widget");
	await s.call("show_question", { check: "recall", question: qa("r2", ["eigen"]) });
	const open = s.store.listWidgets(s.id).at(-1)!.id;
	const r = await grade(wid, "correct", true);
	expect(r.isError).toBe(false);
	expect(r.text).toContain(`Revised the grade of widget ${wid}: 1 correct`);
	expect(r.text).toContain("eigen (level 1): toward 2: 1 correct since its level last changed");
	expect(r.text).toContain(`Widget ${open} is open now and stays open`);
	expect(r.text).not.toContain("next widget");
});

test("grade reports the recorded attempts and the evidence standing", async () => {
	const s = setup();
	await toLearning(s);
	await s.call("show_question", { check: "recall", question: qa("r1", ["eigen"]) });
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	s.store.submitWidget(s.id, wid, { r1: "answer" });
	const r = await s.call("grade", { widgetId: wid, grades: [{ questionId: "r1", verdict: "correct", feedback: "yes" }] });
	expect(r.isError).toBe(false);
	expect(r.text).toContain("1 correct");
	expect(r.text).toContain("eigen (level 1): toward 2: 1 correct since its level last changed, 1 unprompted");
	// In the learning loop the reply points the tutor at the next widget's intro for any explanation.
	expect(r.text).toContain("goes in the `intro` of the next widget");
	expect(s.store.attempts(s.id, { subskillId: "eigen", limit: 1 })[0]?.check).toBe("recall");
	const again = await s.call("grade", { widgetId: wid, grades: [{ questionId: "r1", verdict: "correct", feedback: "yes" }] });
	expect(again).toMatchObject({ isError: true });
	expect(again.text).toContain("already graded");
	const incomplete = await s.call("grade", { widgetId: 1, grades: [{ questionId: "q1", verdict: "correct", feedback: "" }] });
	expect(incomplete.isError).toBe(true);
});

test("a final exam through the tools moves the phase and completes the course", async () => {
	const s = setup();
	await toLearning(s);
	for (const sub of subs) {
		for (const lvl of [2, 3, 4]) {
			await s.call("record_attempt", { subskillId: sub.id, check: "recall", verdict: "correct" });
			await s.call("record_attempt", { subskillId: sub.id, check: "review", verdict: "correct" });
			expect((await s.call("set_level", { subskillId: sub.id, level: lvl, reason: "step" })).isError).toBe(false);
		}
	}
	const early = await s.call("show_exam", exam("final", [qa("f1", ["vectors"]), qa("f2", ["eigen"])]));
	expect(early.text).toContain("integrative");
	const shown = await s.call("show_exam", exam("final", [qa("f1", ["vectors", "eigen"])]));
	expect(shown.isError).toBe(false);
	expect(s.store.workspace(s.id)?.phase).toBe("final");
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	expect((await s.call("set_phase", { phase: "complete" })).text).toContain("Grade the latest final");
	const graded = await s.call("grade", { widgetId: wid, grades: [{ questionId: "f1", verdict: "correct", feedback: "great" }], summary: "passed" });
	// A final exam has no next widget: the reply says to complete the course or go back to learning.
	expect(graded.text).toContain("set_phase complete; if not, set_phase learning");
	expect(graded.text).not.toContain("next widget");
	expect((await s.call("set_phase", { phase: "complete" })).isError).toBe(false);
	expect(s.store.workspace(s.id)?.phase).toBe("complete");
	// A completed course refuses widgets but can be reopened when the learner asks to keep practicing.
	const refused = await s.call("show_question", { check: "review", question: qa("r1", ["eigen"]) });
	expect(refused.isError).toBe(true);
	expect(refused.text).toContain("set_phase learning first");
	const checkpoint = await s.call("show_exam", exam("checkpoint", [qa("c1", ["eigen"]), qa("c2", ["vectors"])]));
	expect(checkpoint.text).toContain("set_phase learning first");
	const reopened = await s.call("set_phase", { phase: "learning" });
	expect(reopened.isError).toBe(false);
	expect(reopened.text).toContain("The course is reopened");
	expect(reopened.text).not.toContain("where the learner stands");
	expect(s.store.workspace(s.id)?.phase).toBe("learning");
	expect((await s.call("show_question", { check: "review", question: qa("r1", ["eigen"]) })).isError).toBe(false);
});

test("set_phase learning from placement points to the final exam when placement already reached the target", async () => {
	const s = setup();
	s.store.setPhase(s.id, "placement", "learner");
	expect((await s.call("skill_map_save", { topic: "LA", technical: false, subskills: subs })).isError).toBe(false);
	expect((await s.call("show_exam", exam("placement", [qa("q1", ["vectors"]), qa("q2", ["eigen"]), qa("q3", ["eigen", "vectors"])]))).isError).toBe(false);
	const wid = s.store.listWidgets(s.id)[0]?.id ?? 0;
	s.store.submitWidget(s.id, wid, { q1: "a", q2: "b", q3: "c" });
	expect((await s.call("grade", { widgetId: wid, grades: ["q1", "q2", "q3"].map((questionId) => ({ questionId, verdict: "correct", feedback: "yes" })) })).isError).toBe(false);
	for (const sub of subs) expect((await s.call("set_level", { subskillId: sub.id, level: 4, reason: "aced placement" })).isError).toBe(false);
	const r = await s.call("set_phase", { phase: "learning" });
	expect(r.isError).toBe(false);
	expect(r.text).toContain("show the final exam (show_exam purpose final)");
	expect(r.text).not.toContain("first question or exercise");
});

test("set_phase learning back from a failed final exam adds no placement instruction", async () => {
	const s = setup();
	await toLearning(s);
	for (const sub of subs) {
		for (const lvl of [2, 3, 4]) {
			await s.call("record_attempt", { subskillId: sub.id, check: "recall", verdict: "correct" });
			await s.call("record_attempt", { subskillId: sub.id, check: "review", verdict: "correct" });
			expect((await s.call("set_level", { subskillId: sub.id, level: lvl, reason: "step" })).isError).toBe(false);
		}
	}
	expect((await s.call("show_exam", exam("final", [qa("f1", ["vectors", "eigen"])]))).isError).toBe(false);
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	expect((await s.call("grade", { widgetId: wid, grades: [{ questionId: "f1", verdict: "incorrect", feedback: "no" }], summary: "failed" })).isError).toBe(false);
	const r = await s.call("set_phase", { phase: "learning" });
	expect(r).toMatchObject({ isError: false, text: "The phase is now learning." });
});

test("set_target changes the target and points to the final exam", async () => {
	const s = setup();
	expect((await s.call("set_target", { level: 4 })).text).toContain("not started");
	await toLearning(s);
	s.store.updateWorkspace(s.id, { target: 5 });
	let r = await s.call("set_target", { level: 3 });
	expect(r.isError).toBe(true);
	r = await s.call("set_target", { level: 4 });
	expect(r.isError).toBe(false);
	expect(r.text).toContain("level 4");
	expect(r.text).not.toContain("final exam can be shown");
	expect(s.store.workspace(s.id)?.target).toBe(4);
	expect((await s.call("workspace_status")).text).toContain("Target level: 4");
	for (const sub of subs) {
		for (const lvl of [2, 3, 4]) {
			await s.call("record_attempt", { subskillId: sub.id, check: "recall", verdict: "correct" });
			await s.call("record_attempt", { subskillId: sub.id, check: "review", verdict: "correct" });
			expect((await s.call("set_level", { subskillId: sub.id, level: lvl, reason: "step" })).isError).toBe(false);
		}
	}
	s.store.updateWorkspace(s.id, { target: 5 });
	r = await s.call("set_target", { level: 4 });
	expect(r.text).toContain("final exam can be shown now");
	expect((await s.call("show_exam", exam("final", [qa("f1", ["vectors", "eigen"])]))).isError).toBe(false);
	r = await s.call("set_target", { level: 5 });
	expect(r.isError).toBe(true);
	expect(r.text).toContain("final exam is out");
});

test("set_focus and misconception tools", async () => {
	const s = setup();
	await toLearning(s);
	expect((await s.call("set_focus", { subskillId: "eigen" })).text).toContain("eigen");
	expect((await s.call("set_focus", { subskillId: "nope" })).isError).toBe(true);
	expect((await s.call("set_focus", {})).text).toContain("Cleared");
	const m = await s.call("misconception_add", { text: "general confusion" });
	expect(m.text).toContain("#1");
	expect((await s.call("misconception_resolve", { id: 1 })).isError).toBe(false);
	expect((await s.call("workspace_status")).text).not.toContain("general confusion");
});

test("show_exam refuses a prompt that asks two questions and takes parts instead; show_question takes parts too", async () => {
	const s = setup();
	await toLearning(s);
	const multi = await s.call("show_exam", exam("checkpoint", [qa("m", ["eigen"], { prompt: "What are the shapes of W and b? How many parameters does the layer have?" }), qa("n", ["vectors"])]));
	expect(multi.isError).toBe(true);
	expect(multi.text).toContain("Split it into `parts`");
	const partly = await s.call("show_exam", exam("checkpoint", [qa("m", ["eigen"], { prompt: "A layer maps 3 inputs to 2 outputs.", parts: ["What are the shapes of W and b?", "How many trainable parameters does it have?"] }), qa("n", ["vectors"])]));
	expect(partly.isError).toBe(false);
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	expect((await s.call("widget_get", { widgetId: wid })).text).toContain("[m] A layer maps 3 inputs to 2 outputs.\n(a) What are the shapes of W and b?\n(b) How many trainable parameters does it have?");
	s.store.submitWidget(s.id, wid, { m: JSON.stringify(["W is 2x3, b is 2", ""]) });
	expect((await s.call("widget_get", { widgetId: wid })).text).toContain("Answer: (a) W is 2x3, b is 2\n(b) (blank)");
	const badPart = await s.call("show_exam", exam("checkpoint", [qa("m", ["eigen"], { parts: ["Is it x? Is it y?", "Fine?"] }), qa("n", ["vectors"])]));
	expect(badPart.isError).toBe(true);
	expect(badPart.text).toContain("part 1");
	const q = await s.call("show_question", { check: "probe", question: { id: "p", prompt: "Let a = (1, 2) and b = (3, -1).", format: "short_answer", parts: ["What is a·b?", "Is the angle under 90°?"], subskillIds: ["eigen"] } });
	expect(q.isError).toBe(false);
	const qid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	expect((await s.call("widget_get", { widgetId: qid })).text).toContain("(a) What is a·b?\n(b) Is the angle under 90°?");
	const qBadPart = await s.call("show_question", { check: "probe", question: { id: "p", prompt: "Setup.", format: "short_answer", parts: ["Is it x? Is it y?", "Fine?"], subskillIds: ["eigen"] } });
	expect(qBadPart.isError).toBe(true);
	expect(qBadPart.text).toContain("part 1");
});

test("show_question takes parts with choices, and widget_get shows them and the picks by their text", async () => {
	const s = setup();
	await toLearning(s);
	const parts = [{ prompt: "Acute?", choices: ["yes", "no"] }, { prompt: "Which?", choices: ["x", "y", "z"], multi: true }, { prompt: "Why?", choices: [] }];
	const shown = await s.call("show_question", { check: "probe", question: { id: "p", prompt: "Setup.", format: "short_answer", parts, subskillIds: ["eigen"] } });
	expect(shown.isError).toBe(false);
	const w = s.store.listWidgets(s.id).at(-1)!;
	expect(w.payload).toMatchObject({ question: { parts: [parts[0], parts[1], "Why?"] } });
	const noChoices = await s.call("show_question", { check: "probe", question: { id: "p", prompt: "Setup.", format: "short_answer", parts: ["Why?", { prompt: "Which apply?", choices: [], multi: true }], subskillIds: ["eigen"] } });
	expect(noChoices.isError).toBe(true);
	expect(noChoices.text).toContain("non-empty choices in part 2");
	expect((await s.call("widget_get", { widgetId: w.id })).text).toContain("(a) Acute?\n  A. yes\n  B. no\n(b) Which? (several may apply)\n  A. x\n  B. y\n  C. z\n(c) Why?");
	s.store.submitWidget(s.id, w.id, { p: JSON.stringify(["1", "0,2", ""]) });
	expect((await s.call("widget_get", { widgetId: w.id })).text).toContain("Answer: (a) B. no\n(b) A. x; C. z\n(c) (blank)");
});

test("widget_get lays out match and order questions and the learner's answers", async () => {
	const s = setup();
	await toLearning(s);
	const shown = await s.call("show_exam", exam("checkpoint", [
		qa("m", ["eigen"], { format: "match", choices: ["Adversarial", "Accidental"], items: ["a bug", "an insider", "a typo"] }),
		qa("o", ["vectors"], { format: "order", items: ["third", "first", "second"] }),
	]));
	expect(shown.isError).toBe(false);
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	const before = (await s.call("widget_get", { widgetId: wid })).text;
	expect(before).toContain("Categories:\n  A. Adversarial\n  B. Accidental\nItems:\n  1. a bug\n  2. an insider\n  3. a typo");
	expect(before).toContain("Items (shown in this scrambled order):\n  1. third");
	s.store.submitWidget(s.id, wid, { m: "1,0,", o: "1,2" });
	const text = (await s.call("widget_get", { widgetId: wid })).text;
	expect(text).toContain("Answer: 1. a bug → B. Accidental\n2. an insider → A. Adversarial\n3. a typo → (not placed)");
	expect(text).toContain("Answer: 1. first\n2. second\nNot placed: third");
});

test("show_question takes items for match and refuses them elsewhere", async () => {
	const s = setup();
	await toLearning(s);
	const ok = await s.call("show_question", { check: "probe", question: qa("m", ["eigen"], { format: "match", choices: ["A", "B"], items: ["x", "y"] }) });
	expect(ok.isError).toBe(false);
	const bad = await s.call("show_question", { check: "probe", question: qa("n", ["eigen"], { items: ["x", "y"] }) });
	expect(bad.isError).toBe(true);
	expect(bad.text).toContain("only match and order take items");
});

test("closed_book is stored only when true and shows in widget_get and workspace_status", async () => {
	const s = setup();
	await toLearning(s);
	await s.call("show_question", { check: "recall", question: qa("c1", ["eigen"]), closed_book: true });
	const w = s.store.listWidgets(s.id).at(-1)!;
	expect(w.payload).toMatchObject({ kind: "question", closedBook: true });
	expect((await s.call("widget_get", { widgetId: w.id })).text).toContain("question (recall), closed book, open");
	expect((await s.call("workspace_status")).text).toContain(`Widget ${w.id}: question (recall), closed book, open`);
	s.store.submitWidget(s.id, w.id, { c1: "x" });
	await s.call("show_question", { check: "recall", question: qa("c2", ["eigen"]), closed_book: false });
	expect("closedBook" in s.store.listWidgets(s.id).at(-1)!.payload).toBe(false);
	await s.call("show_exercise", { check: "teach_back", title: "T", task: "t", format: "text", subskillIds: ["eigen"], closed_book: true });
	expect(s.store.listWidgets(s.id).at(-1)!.payload).toMatchObject({ kind: "exercise", closedBook: true });
});

test("show_question refuses a prompt that asks two questions and shows no widget; one question still works", async () => {
	const s = setup();
	await toLearning(s);
	const before = s.store.listWidgets(s.id).length;
	const bad = await s.call("show_question", { check: "probe", question: qa("two", ["eigen"], { prompt: "Which side is DLP on? And what makes the data useless?" }) });
	expect(bad.isError).toBe(true);
	expect(bad.text).toContain("One question per widget: this prompt asks 2 questions");
	expect(bad.text).toContain('"Which side is DLP on?"');
	expect(s.store.listWidgets(s.id)).toHaveLength(before);
	const good = await s.call("show_question", { check: "probe", question: qa("one", ["eigen"], { prompt: 'The auditor says "Is it safe?" Is the auditor right?' }) });
	expect(good.isError).toBe(false);
	expect(s.store.listWidgets(s.id)).toHaveLength(before + 1);
});

test("show_question carries suggestions through and widget_get lists them; unsuitable ones are refused", async () => {
	const s = setup();
	await toLearning(s);
	const sug = ["Eigen = own: a vector that keeps its own direction", "A dog that only stretches, never turns"];
	const ok = await s.call("show_question", { check: "probe", question: qa("h", ["eigen"], { prompt: "Write your own memory hook for eigenvectors.", suggestions: sug }) });
	expect(ok.isError).toBe(false);
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	expect(s.store.widget(s.id, wid)?.payload).toMatchObject({ question: { suggestions: sug } });
	const text = (await s.call("widget_get", { widgetId: wid })).text;
	expect(text).toContain(`Suggestions (hidden until the learner asks):\n  1. ${sug[0]}\n  2. ${sug[1]}`);
	const recall = await s.call("show_question", { check: "recall", question: qa("h", ["eigen"], { suggestions: sug }) });
	expect(recall.isError).toBe(true);
	expect(recall.text).toContain("unprompted");
	const closed = await s.call("show_question", { check: "probe", closed_book: true, question: qa("h", ["eigen"], { suggestions: sug }) });
	expect(closed.isError).toBe(true);
	const mc = await s.call("show_question", { check: "probe", question: qa("h", ["eigen"], { format: "multiple_choice", choices: ["a", "b"], suggestions: sug }) });
	expect(mc.isError).toBe(true);
	const one = await s.call("show_question", { check: "probe", question: qa("h", ["eigen"], { suggestions: ["x"] }) });
	expect(one.isError).toBe(true);
	// An empty list means none: accepted on any check, and not stored.
	const none = await s.call("show_question", { check: "recall", closed_book: true, question: qa("h2", ["eigen"], { suggestions: [] }) });
	expect(none.isError).toBe(false);
	expect(s.store.listWidgets(s.id).at(-1)?.payload).not.toHaveProperty("question.suggestions");
});

test("terminal exercises: technical gate, off switch, status line and the log in widget_get", async () => {
	const s = setup();
	expect((await s.call("workspace_status")).text).toContain("Technical preparation: not decided yet (set with skill_map_save)");
	await toLearning(s);
	expect((await s.call("workspace_status")).text).toContain("Technical preparation: no, terminal exercises are not allowed\n");
	const ex = { check: "probe", title: "Shell", task: "List the files", format: "terminal", subskillIds: ["eigen"] };
	let r = await s.call("show_exercise", ex);
	expect(r.isError).toBe(true);
	expect(r.text).toContain("technical preparation only");
	r = await s.call("skill_map_save", { topic: "LA", technical: true, subskills: subs });
	expect(r.text).toContain("terminal exercises are allowed");
	expect((await s.call("workspace_status")).text).toContain("Technical preparation: yes, terminal exercises are allowed\n");
	// With host terminals off (and no VM) the tools say terminal exercises are off, not allowed.
	const offTools = learnTools(s.store, s.id, { hostTerminal: false });
	const offStatus = await offTools.find((t) => t.name === "workspace_status")?.handler({} as never, {});
	expect(JSON.stringify(offStatus?.content)).toContain("Technical preparation: yes, but terminal exercises are off in this session");
	const offSave = await offTools.find((t) => t.name === "skill_map_save")?.handler({ topic: "LA", technical: true, subskills: subs } as never, {});
	expect(JSON.stringify(offSave?.content)).toContain("terminal exercises are off in this session");
	const off = offTools.find((t) => t.name === "show_exercise");
	const refused = await off?.handler(ex as never, {});
	expect(refused?.isError).toBe(true);
	expect(JSON.stringify(refused?.content)).toContain("Terminal exercises are off in this session");
	// Host off, VM on: the status says VM only, host (the default) is refused with a pointer to vm, and vm works.
	const vmTools = learnTools(s.store, s.id, { hostTerminal: false, vm: true });
	const vmStatus = await vmTools.find((t) => t.name === "workspace_status")?.handler({} as never, {});
	expect(JSON.stringify(vmStatus?.content)).toContain("Technical preparation: yes, terminal exercises are allowed in the VM only");
	const vmShow = vmTools.find((t) => t.name === "show_exercise");
	for (const environment of [undefined, "host"]) {
		const r2 = await vmShow?.handler({ ...ex, ...(environment && { environment }) } as never, {});
		expect(r2?.isError).toBe(true);
		expect(JSON.stringify(r2?.content)).toContain("Use environment vm");
	}
	const viaVm = await vmShow?.handler({ ...ex, environment: "vm", setup: "true" } as never, {});
	expect(viaVm?.isError).toBeFalsy();
	r = await s.call("show_exercise", ex);
	expect(r.isError).toBe(false);
	const wid = s.store.listWidgets(s.id).at(-1)?.id ?? 0;
	expect((await s.call("widget_get", { widgetId: wid })).text).toContain("terminal exercise (probe)");
	expect((await s.call("widget_get", { widgetId: wid })).text).toContain("Terminal log: (no commands run)");
	s.store.addTerminalEntry(s.id, wid, { command: "ls", output: "a\nb\n", exitCode: 0, cwd: ".", durationMs: 7 });
	s.store.addTerminalEntry(s.id, wid, { command: "cat huge", output: "z".repeat(3000), exitCode: 2, cwd: "sub", durationMs: 9, truncated: true, shellExited: true });
	s.store.submitWidget(s.id, wid, { answer: "done" });
	const t = (await s.call("widget_get", { widgetId: wid })).text;
	expect(t).toContain("$ ls\na\nb\n[exit 0, cwd ., 7ms]");
	expect(t).toContain("[output cut: 1000 more characters");
	expect(t).toContain("[exit 2, cwd sub, 9ms, shell exited, output truncated when logged]");
	expect(t).toContain("Answer: done");
	expect((await s.call("workspace_status")).text).toContain("$ cat huge");
});


test("plan tools: plan_get shows the plan and the files, plan_save validates and returns the marker", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-plan-tools-")));
	homes.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	const tools = planTools(store, "lobby-1");
	expect(tools.map((t) => t.name)).toEqual([...PLAN_TOOLS]);
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const r = await tools.find((x) => x.name === name)!.handler(args as never, {});
		return { text: r.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: r.isError === true };
	};
	const empty = await call("plan_get");
	expect(empty.text).toContain("No plan yet");
	expect(empty.text).toContain("Attached files: none");
	const bad = await call("plan_save", { name: "", goal: "g", target: 4, topic: "t", technical: false, subskills: [subs[0]] });
	expect(bad.isError).toBe(true);
	expect(bad.text).toContain("needs a name");
	expect(bad.text).toContain("subskills");
	store.addDraftFile("lobby-1", { name: "notes.md", data: new TextEncoder().encode("hello") });
	const saved = await call("plan_save", { name: "LA", goal: "PCA", target: 5, topic: "Linear algebra", technical: false, subskills: subs, notes: "skip proofs" });
	expect(saved.isError).toBe(false);
	expect(saved.text.match(PLAN_MARKER_RE)?.[1]).toBe("1");
	expect((await call("plan_save", { name: "LA", goal: "PCA", target: 5, topic: "Linear algebra", technical: true, subskills: subs })).text).toContain("[metalearn-plan:2]");
	const got = await call("plan_get");
	expect(got.text).toContain("revision 2");
	expect(got.text).toContain("- eigen: Eigenvalues");
	expect(got.text).toContain(join(store.draftDir("lobby-1"), "notes.md"));
	store.createFromPlan("lobby-1");
	expect((await call("plan_get")).text).toContain("planner of the existing course");
	const proposed = await call("plan_save", { name: "LA", goal: "PCA", target: 5, topic: "t", technical: false, subskills: subs });
	expect(proposed.isError).toBe(false);
	expect(proposed.text).toContain("proposed update");
	expect(createPlanServer(store, "lobby-1").name).toBe("plan");
});

test("plan tools: archive_extract and pdf_read open only attached files; plan_get marks archives", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-plan-files-")));
	homes.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	const tools = planTools(store, "lobby-1", "alice");
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const r = await tools.find((x) => x.name === name)!.handler(args as never, {});
		return { text: r.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: r.isError === true };
	};
	const pdf = store.addDraftFile("lobby-1", { name: "slides.pdf", data: makePdf([["Gradient descent"]]) });
	for (const name of ["lectures.zip", "old.rar", "code.tar.gz"]) store.addDraftFile("lobby-1", { name, data: new Uint8Array([1]) });
	const listed = (await call("plan_get")).text;
	expect(listed).toContain("lectures.zip (1 B): a .zip, extract it with archive_extract");
	for (const name of ["old.rar", "code.tar.gz"]) expect(listed).toContain(`${name} (1 B): an archive that can't be read here`);
	for (const file of ["slides.pdf", pdf.path]) expect((await call("pdf_read", { file })).text).toContain("--- Page 1 ---\nGradient descent");
	const outside = join(home, "outside.pdf");
	writeFileSync(outside, makePdf([["secret"]]));
	for (const file of [outside, "../../outside.pdf"]) {
		const r = await call("pdf_read", { file });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("no attached file");
		expect(r.text).not.toContain("secret");
	}
	const bad = await call("pdf_read", { file: "slides.pdf", pages: "9" });
	expect([bad.isError, bad.text]).toEqual([true, "Failed: Page 9 is past the end: the PDF has 1 pages."]);
	const extracted: unknown[] = [];
	store.extractDraftArchive = async (...args) => {
		extracted.push(args);
		return [pdf];
	};
	const out = await call("archive_extract", { file: "lectures.zip" });
	expect(extracted).toEqual([["lobby-1", "lectures.zip", "alice"]]);
	expect(out.text).toContain(`- ${pdf.path} (`);
	store.extractDraftArchive = async () => {
		throw new Error("the zip is damaged");
	};
	expect(await call("archive_extract", { file: "lectures.zip" })).toEqual({ text: "Failed: the zip is damaged", isError: true });
});

test("plan tools: plan_save records the session's owner on the plan", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-plan-owner-")));
	homes.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	const save = planTools(store, "lobby-1", "alice").find((t) => t.name === "plan_save")!;
	await save.handler({ name: "LA", goal: "PCA", target: 5, topic: "Linear algebra", technical: false, subskills: subs } as never, {});
	expect(store.plan("lobby-1")?.owner).toBe("alice");
	expect(store.createFromPlan("lobby-1").owner).toBe("alice");
});

test("show_exercise: the terminal format says what is interactive where", () => {
	const { store, tools } = setup();
	stores.push(store);
	const schema = tools.find((t) => t.name === "show_exercise")!.inputSchema as Record<string, { description?: string }>;
	const format = schema.format!.description!;
	expect(format).toContain("non-interactive commands only (no TTY, stdin is empty)");
	expect(format).toContain("On vm the terminal is real");
	expect(format).toContain("no time limit");
	expect(schema.vm_features!.description).not.toContain("no pager or editor");
});

test("show_exercise: with host terminals off the terminal format describes the vm only", () => {
	const { store, id } = setup();
	const tools = learnTools(store, id, { hostTerminal: false, vm: true });
	const format = (tools.find((t) => t.name === "show_exercise")!.inputSchema as Record<string, { description?: string }>).format!.description!;
	expect(format).toContain("On vm the terminal is real");
	expect(format).not.toContain("scratch folder");
	expect(format).not.toContain("your own tools");
	expect(format).not.toContain("no TTY");
});

test("show_exercise: environment, setup and verify are for vm terminal exercises, and vm needs the option", async () => {
	const s = setup();
	await toLearning(s);
	await s.call("skill_map_save", { topic: "LA", technical: true, subskills: subs });
	const ex = { check: "probe", title: "Shell", task: "Make a user", format: "terminal", subskillIds: ["eigen"] };
	const vm = learnTools(s.store, s.id, { vm: true });
	const call = async (tools: typeof vm, args: Record<string, unknown>) => {
		const r = await tools.find((t) => t.name === "show_exercise")?.handler(args as never, {});
		return { text: JSON.stringify(r?.content), isError: r?.isError === true };
	};
	// not on: refused, host still fine
	let r = await s.call("show_exercise", { ...ex, environment: "vm", setup: "true" });
	expect(r.isError).toBe(true);
	expect(r.text).toContain("VM terminal exercises are not available in this session; use environment host.");
	// other formats and host
	r = await s.call("show_exercise", { ...ex, format: "text", environment: "vm" });
	expect(r.text).toContain("terminal format only");
	r = await s.call("show_exercise", { ...ex, format: "text", setup: "true" });
	expect(r.isError).toBe(true);
	r = await call(vm, { ...ex, environment: "host", setup: "true" });
	expect(r.isError).toBe(true);
	expect(r.text).toContain("need environment vm");
	r = await call(vm, { ...ex, verify: "id" });
	expect(r.isError).toBe(true);
	r = await call(vm, { ...ex, environment: "host" });
	expect(r.isError).toBe(false);
	expect(s.store.listWidgets(s.id).at(-1)?.payload).not.toHaveProperty("environment");
	// vm on
	r = await call(vm, { ...ex, environment: "vm", setup: "adduser -D bob", verify: "id bob" });
	expect(r.isError).toBe(false);
	const w = s.store.listWidgets(s.id).at(-1)!;
	expect(w.payload).toMatchObject({ environment: "vm", setup: "adduser -D bob", verify: "id bob" });
	// widget_get shows it, with the setup result once reported
	let text = (await s.call("widget_get", { widgetId: w.id })).text;
	expect(text).toContain("terminal exercise in the VM");
	expect(text).toContain("Environment: vm");
	expect(text).toContain("adduser -D bob");
	expect(text).toContain("Setup result: (not reported yet");
	s.store.setVmSetup(s.id, w.id, { ok: false, output: "adduser: boom", exitCode: 1, durationMs: 5 });
	text = (await s.call("widget_get", { widgetId: w.id })).text;
	expect(text).toContain("Setup result (first run in the learner's VM): FAILED, exit 1, 5ms");
	expect(text).toContain("adduser: boom");
	s.store.submitWidget(s.id, w.id, {}, { ok: true, output: "uid=1001(bob)", exitCode: 0, durationMs: 4 });
	text = (await s.call("widget_get", { widgetId: w.id })).text;
	expect(text).toContain("Verify result (run at submission): ok, exit 0, 4ms");
	expect(text).toContain("uid=1001(bob)");
});

test("show_exercise: vm_features are deduped, vm only, and shown by widget_get", async () => {
	const s = setup();
	await toLearning(s);
	await s.call("skill_map_save", { topic: "LA", technical: true, subskills: subs });
	const vm = learnTools(s.store, s.id, { vm: true });
	const call = async (args: Record<string, unknown>) => {
		const r = await vm.find((t) => t.name === "show_exercise")?.handler(args as never, {});
		return { text: JSON.stringify(r?.content), isError: r?.isError === true };
	};
	const ex = { check: "probe", title: "Shell", task: "t", format: "terminal", subskillIds: ["eigen"] };
	expect((await call({ ...ex, vm_features: ["git"] })).text).toContain("need environment vm");
	expect((await call({ ...ex, environment: "host", vm_features: ["git"] })).isError).toBe(true);
	expect((await call({ ...ex, format: "text", vm_features: ["git"] })).text).toContain("terminal format only");
	expect((await call({ ...ex, environment: "vm", vm_features: ["docker"] })).isError).toBe(true);
	expect((await call({ ...ex, environment: "vm", setup: "true", vm_features: ["k3s", "git"] })).isError).toBe(false);
	expect(s.store.listWidgets(s.id).at(-1)!.payload).toMatchObject({ vmFeatures: ["k3s", "git"] });
	expect((await call({ ...ex, environment: "vm", setup: "true", vm_features: ["git", "git"] })).isError).toBe(false);
	const w = s.store.listWidgets(s.id).at(-1)!;
	expect(w.payload).toMatchObject({ vmFeatures: ["git"] });
	expect((await s.call("widget_get", { widgetId: w.id })).text).toContain("VM features (provisioned by the page before setup): git");
});

test("show_exercise: vm_nodes are validated, vm only, stored and shown by widget_get", async () => {
	const s = setup();
	await toLearning(s);
	await s.call("skill_map_save", { topic: "LA", technical: true, subskills: subs });
	const vm = learnTools(s.store, s.id, { vm: true });
	const call = async (args: Record<string, unknown>) => {
		const r = await vm.find((t) => t.name === "show_exercise")?.handler(args as never, {});
		return { text: JSON.stringify(r?.content), isError: r?.isError === true };
	};
	const ex = { check: "probe", title: "Net", task: "t", format: "terminal", subskillIds: ["eigen"] };
	expect((await call({ ...ex, vm_nodes: ["a1", "b1"] })).text).toContain("need environment vm");
	expect((await call({ ...ex, environment: "host", vm_nodes: ["a1", "b1"] })).isError).toBe(true);
	expect((await call({ ...ex, format: "text", vm_nodes: ["a1", "b1"] })).text).toContain("terminal format only");
	const v = { ...ex, environment: "vm" };
	expect((await call({ ...v, vm_nodes: ["solo"] })).text).toContain("2 to 3");
	expect((await call({ ...v, vm_nodes: ["a", "b", "c", "d"] })).text).toContain("2 to 3");
	expect((await call({ ...v, vm_nodes: ["Control", "b"] })).text).toContain("not valid");
	expect((await call({ ...v, vm_nodes: ["a", "a"] })).text).toContain("once");
	expect((await call({ ...v })).isError).toBe(false);
	expect(s.store.listWidgets(s.id).at(-1)!.payload).not.toHaveProperty("vmNodes");
	expect((await call({ ...v, setup: "true", vm_features: ["k3s"], vm_nodes: ["control", "worker"] })).isError).toBe(false);
	const w = s.store.listWidgets(s.id).at(-1)!;
	expect(w.payload).toMatchObject({ vmNodes: ["control", "worker"] });
	const text = (await s.call("widget_get", { widgetId: w.id })).text;
	expect(text).toContain("control 10.88.0.11 (k3s server), worker 10.88.0.12");
});

/** The Planner's tools for chat "lobby-1" over a fresh store. */
function planSetup() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-plan-files-")));
	homes.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	const tools = planTools(store, "lobby-1");
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const r = await tools.find((x) => x.name === name)!.handler(args as never, {});
		return { text: r.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: r.isError === true };
	};
	const create = () => {
		store.savePlan("lobby-1", { name: "LA", goal: "PCA", target: 5, topic: "t", technical: false, subskills: subs });
		return store.createFromPlan("lobby-1");
	};
	return { home, store, call, create };
}

test("plan tools: a .zip among the course's references is extracted into the attached files", async () => {
	const { store, call, create } = planSetup();
	const zip = makeZip([{ name: "in.md", data: "x" }]);
	const ws = create();
	// a note titled like the archive must not hide it
	store.addNote(ws.id, { title: "more.zip", text: "x" });
	store.addNote(ws.id, { title: "Ideas", text: "x" });
	store.addFile(ws.id, { name: "more.zip", data: zip });
	store.addFile(ws.id, { name: "old.rar", data: zip });
	const course = (await call("plan_get")).text;
	for (const w of ["more.zip: a .zip, extract it with archive_extract", "old.rar: an archive that can't be read here"]) expect(course).toContain(w);
	expect((await call("archive_extract", { file: "Ideas" })).text).toContain('There is no attached file "Ideas"');
	const out = await call("archive_extract", { file: "more.zip" });
	for (const w of ["stays a reference", "Update course", join(store.draftDir("lobby-1"), "in.md")]) expect(out.text).toContain(w);
	expect(store.listReferences(ws.id).filter((r) => r.kind === "file").map((r) => r.name)).toContain("more.zip");
});

test("plan tools: files sent in the chat are listed and opened by their message paths", async () => {
	const { home, store, call, create } = planSetup();
	const send = (chat: string, name: string, data: Uint8Array) => {
		const path = join(mkdtempSync(join(home, "sent-")), name);
		writeFileSync(path, data);
		store.addChatFile(chat, { name, path });
		return path;
	};
	const pdf = send("lobby-1", "slides.pdf", makePdf([["Gradient descent"]]));
	const sentZip = send("lobby-1", "l.zip", makeZip([{ name: "in.md", data: "x" }]));
	const empty = send("lobby-1", "empty.md", new Uint8Array());
	const other = send("lobby-2", "other.pdf", makePdf([["secret"]]));
	const listed = (await call("plan_get")).text;
	for (const w of [join(store.draftDir("lobby-1"), "slides.pdf"), "not attached", `${empty}: The file is empty`]) expect(listed).toContain(w);
	expect((await call("pdf_read", { file: pdf })).text).toContain("Gradient descent");
	const refused = await call("pdf_read", { file: other });
	expect(refused.isError).toBe(true);
	expect(refused.text).not.toContain("secret");
	expect((await call("archive_extract", { file: empty })).text).toContain("could not be attached: The file is empty");
	expect((await call("archive_extract", { file: sentZip })).text).toContain(join(store.draftDir("lobby-1"), "in.md"));
	expect((await call("archive_extract", { file: sentZip })).text).toContain("no longer among the attached files");

	create();
	expect((await call("plan_get")).text).toContain(`${empty}: The file is empty`);
	// the original of a sent file is still read once its draft became a reference
	expect((await call("pdf_read", { file: pdf })).text).toContain("Gradient descent");
});
