import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync as mkdir, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { LearnStore, MAX_ANSWER_CHARS, ValidationError } from "../src/db.ts";
import { makeZip } from "./zip.ts";
import { type Check, DONT_KNOW, type DraftCoursePlan, MAX_VM_SCRIPT_CHARS, MAX_REFERENCE_BYTES, MAX_REFERENCES, MAX_COMMAND_CHARS, MAX_TERMINAL_ENTRIES, MAX_TERMINAL_OUTPUT, isClosedBook, openClosedBook, type QuestionSpec, type Verdict, type Widget } from "@get-ouroboros/metalearn-protocol";

const homes: string[] = [];
const stores: LearnStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

export function makeStore() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-db-")));
	homes.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	return { home, store };
}

const subs = [
	{ id: "vectors", name: "Vectors", description: "Add and scale vectors." },
	{ id: "eigen", name: "Eigenvalues", description: "Find eigenvalues." },
	{ id: "svd", name: "SVD", description: "Decompose matrices." },
];
const q = (id: string, subskillIds: string[], extra: Partial<QuestionSpec> = {}): QuestionSpec => ({ id, prompt: `Question ${id}?`, format: "short_answer", subskillIds, ...extra });
const exam = (purpose: "placement" | "checkpoint" | "final", questions: QuestionSpec[]) => ({ payload: { kind: "exam" as const, purpose, title: "T", questions } });
const bad = (check: Check) => ({ payload: { kind: "question" as const, check, question: q("a", ["eigen"]) } });
const mk = (n: string) => ({ payload: { kind: "question" as const, check: "probe" as const, question: q(n, ["eigen"]) }, answerKey: { [n]: "SECRET" } });
const placementQs = [q("q1", ["vectors"]), q("q2", ["eigen"]), q("q3", ["svd"])];

/** A workspace in the placement phase with a map, and its placement exam shown. */
function toPlacement(store: LearnStore) {
	const ws = store.createWorkspace({ name: "Linear algebra" });
	store.setPhase(ws.id, "placement", "learner");
	store.saveSkillMap(ws.id, { topic: "Linear algebra", subskills: subs });
	return ws.id;
}
function gradeAll(store: LearnStore, id: string, w: Widget, verdict: Verdict = "correct") {
	store.submitWidget(id, w.id, {});
	const ids = w.payload.kind === "exam" ? w.payload.questions.map((x) => x.id) : w.payload.kind === "question" ? [w.payload.question.id] : ["answer"];
	return store.gradeWidget(id, w.id, { grades: ids.map((questionId) => ({ questionId, verdict, feedback: "ok" })) });
}
/** A workspace in learning, all subskills at level 1 via the placement exam. */
export function toLearning(store: LearnStore) {
	const id = toPlacement(store);
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "placement", title: "Placement", questions: placementQs } });
	gradeAll(store, id, w, "partial");
	for (const s of subs) store.setLevel(id, s.id, 1, "placement answers");
	store.setPhase(id, "learning", "tutor");
	return id;
}
const ask = (store: LearnStore, id: string, check: Check, sub: string, verdict: Verdict = "correct") => store.recordAttempt(id, { subskillId: sub, check, verdict });
const refusal = (fn: () => unknown): string => {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(ValidationError);
		return (e as ValidationError).message;
	}
	throw new Error("expected a refusal");
};

test("workspace ids are unique slugs and the folder has references/", () => {
	const { store } = makeStore();
	const a = store.createWorkspace({ name: "Linear Algebra!" });
	const b = store.createWorkspace({ name: "linear algebra" });
	const c = store.createWorkspace({ name: "!!!" });
	const d = store.createWorkspace({ name: "x".repeat(80) });
	expect([a.id, b.id, c.id]).toEqual(["linear-algebra", "linear-algebra-2", "workspace"]);
	expect(d.id).toHaveLength(40);
	expect(existsSync(join(store.dirOf(a.id), "references"))).toBe(true);
	expect(a.phase).toBe("setup");
	expect(a.target).toBe(4);
	expect(refusal(() => store.createWorkspace({ name: "  " }))).toContain("needs a name");
});

test("a slug that collides with an existing folder gets a suffix", () => {
	const { store } = makeStore();
	store.createWorkspace({ name: "Math" });
	rmSync(store.dirOf("math"), { recursive: true });
	store.close();
	const again = new LearnStore(store.home);
	stores.push(again);
	again.createWorkspace({ name: "Other" });
	expect(again.workspace("math")).toBeDefined();
	// a folder with no row: not reused
	const { mkdirSync } = require("node:fs") as typeof import("node:fs");
	mkdirSync(join(again.workspacesRoot, "ghost"));
	expect(again.createWorkspace({ name: "Ghost" }).id).toBe("ghost-2");
});

test("listWorkspaces is most recently updated first; workspaceByDir compares realpaths", () => {
	const { store, home } = makeStore();
	const a = store.createWorkspace({ name: "A" });
	const b = store.createWorkspace({ name: "B" });
	expect(store.listWorkspaces().map((w) => w.id)).toEqual(["b", "a"]);
	store.updateWorkspace(a.id, { goal: "learn a" });
	expect(store.listWorkspaces().map((w) => w.id)).toEqual(["a", "b"]);
	const link = join(home, "link");
	symlinkSync(store.dirOf(b.id), link);
	expect(store.workspaceByDir(link)?.id).toBe("b");
	expect(store.workspaceByDir(home)).toBeUndefined();
	expect(store.workspaceByDir(join(home, "nope"))).toBeUndefined();
});

test("progress is the mean of min(level, target) / target", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	expect(store.workspace(id)?.progress).toBeCloseTo(0.25);
	expect(store.createWorkspace({ name: "empty" }).progress).toBe(0);
});

test("reference files are sanitized, de-duplicated, limited and removable", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "R" }).id;
	const bytes = new TextEncoder().encode("hello");
	const evil = store.addFile(id, { name: "../../etc/.passwd.txt", data: bytes });
	expect(evil.path).toBe("references/passwd.txt");
	const slashes = store.addFile(id, { name: "a\\b/c.pdf", data: bytes });
	expect(slashes.path).toBe("references/c.pdf");
	const dup1 = store.addFile(id, { name: "c.pdf", data: bytes });
	const dup2 = store.addFile(id, { name: "c.pdf", data: bytes });
	expect([dup1.path, dup2.path]).toEqual(["references/c (2).pdf", "references/c (3).pdf"]);
	expect(store.addFile(id, { name: "..", data: bytes }).path).toBe("references/file");
	expect(readFileSync(join(store.dirOf(id), "references", "passwd.txt"), "utf8")).toBe("hello");
	expect(existsSync(join(store.workspacesRoot, "etc"))).toBe(false);
	expect(refusal(() => store.addFile(id, { name: "e.txt", data: new Uint8Array() }))).toContain("empty");
	store.removeReference(id, evil.id);
	expect(existsSync(join(store.dirOf(id), "references", "passwd.txt"))).toBe(false);
	expect(store.listReferences(id).some((r) => r.id === evil.id)).toBe(false);
	expect(store.workspace(id)?.referenceCount).toBe(4);
	expect(refusal(() => store.removeReference(id, 9999))).toContain("no reference");
});

test("reference limits: size and count", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "R" }).id;
	const big = new Uint8Array(MAX_REFERENCE_BYTES + 1);
	expect(refusal(() => store.addFile(id, { name: "big.bin", data: big }))).toContain("larger");
	for (let i = 0; i < 100; i++) store.addLink(id, { url: `https://example.com/${i}` });
	expect(refusal(() => store.addLink(id, { url: "https://example.com/x" }))).toContain("at most 100");
	expect(refusal(() => store.addNote(id, { title: "n", text: "t" }))).toContain("at most 100");
});

test("notes and links", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "R" }).id;
	const n = store.addNote(id, { title: "My Notes: day 1", text: "Eigenvectors are cool." });
	expect(n.path).toBe("references/my-notes-day-1.md");
	expect(readFileSync(join(store.dirOf(id), n.path ?? ""), "utf8")).toBe("# My Notes: day 1\n\nEigenvectors are cool.\n");
	expect(store.addNote(id, { title: "My notes day 1", text: "again" }).path).toBe("references/my-notes-day-1 (2).md");
	expect(refusal(() => store.addNote(id, { title: "t", text: "x".repeat(200_001) }))).toContain("200000");
	const l = store.addLink(id, { url: "https://example.com/a" });
	expect(l).toMatchObject({ kind: "link", name: "https://example.com/a", url: "https://example.com/a" });
	expect(l.path).toBeUndefined();
	expect(store.addLink(id, { url: "http://x.org", title: "X" }).name).toBe("X");
	expect(refusal(() => store.addLink(id, { url: "ftp://x.org" }))).toContain("http");
	expect(refusal(() => store.addLink(id, { url: "javascript:alert(1)" }))).toContain("http");
	expect(refusal(() => store.addLink(id, { url: "not a url" }))).toContain("not a valid URL");
});

test("phase transitions", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "P" }).id;
	expect(refusal(() => store.setPhase(id, "learning", "learner"))).toContain("only move");
	expect(refusal(() => store.setPhase(id, "placement", "tutor"))).toContain("cannot move");
	store.setPhase(id, "placement", "learner");
	expect(refusal(() => store.setPhase(id, "placement", "learner"))).toContain("only move");
	expect(refusal(() => store.setPhase(id, "learning", "tutor"))).toContain("skill map");
	store.saveSkillMap(id, { topic: "T", subskills: subs });
	expect(refusal(() => store.setPhase(id, "learning", "tutor"))).toContain("placement exam");
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "placement", title: "P", questions: placementQs } });
	expect(refusal(() => store.setPhase(id, "learning", "tutor"))).toContain("placement exam");
	gradeAll(store, id, w);
	store.setPhase(id, "learning", "tutor");
	expect(refusal(() => store.setPhase(id, "complete", "tutor"))).toContain("cannot move");
	expect(refusal(() => store.setPhase(id, "final", "tutor"))).toContain("target");
	expect(store.phaseHistory(id).map((h) => `${h.phase}:${h.by}`)).toEqual(["setup:learner", "placement:learner", "learning:tutor"]);
});

test("setTarget: 4 or 5, only in placement and learning", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "P" }).id;
	expect(refusal(() => store.setTarget(id, 5))).toContain("not started");
	store.setPhase(id, "placement", "learner");
	expect(store.setTarget(id, 5).target).toBe(5);
	expect(refusal(() => store.setTarget(id, 3 as never))).toContain("4 (independent) or 5");
	expect(store.workspace(id)?.target).toBe(5);
	const lid = toLearning(store);
	expect(store.setTarget(lid, 5).target).toBe(5);
	expect(store.setTarget(lid, 4).target).toBe(4);
});

test("final exam moves to final; complete needs the latest final graded; failed final goes back", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	for (const s of subs) for (const lvl of [2, 3, 4] as const) {
		ask(store, id, "recall", s.id);
		ask(store, id, "probe", s.id);
		store.setLevel(id, s.id, lvl, "shown");
	}
	const qs = [q("f1", ["vectors", "eigen"]), q("f2", ["svd"])];
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "final", title: "Final", questions: qs } });
	expect(store.workspace(id)?.phase).toBe("final");
	expect(refusal(() => store.setPhase(id, "complete", "tutor"))).toContain("Grade the latest final");
	expect(refusal(() => store.setTarget(id, 5))).toContain("final exam is out");
	gradeAll(store, id, w, "incorrect");
	store.setPhase(id, "learning", "tutor");
	expect(store.workspace(id)?.phase).toBe("learning");
	const w2 = store.showWidget(id, { payload: { kind: "exam", purpose: "final", title: "Final 2", questions: qs } });
	expect(store.widget(id, w2.id)?.status).toBe("open");
	gradeAll(store, id, w2);
	store.setPhase(id, "complete", "tutor");
	expect(store.workspace(id)?.phase).toBe("complete");
	expect(refusal(() => store.setTarget(id, 5))).toContain("course is complete");
	// Widgets are refused while complete, with a hint to reopen.
	expect(refusal(() => store.showWidget(id, mk("c1")))).toContain("set_phase learning first");
	// The learner cannot reopen; the tutor can, and the normal loop applies again.
	expect(refusal(() => store.setPhase(id, "learning", "learner"))).toContain("only move");
	store.setPhase(id, "learning", "tutor");
	expect(store.workspace(id)?.phase).toBe("learning");
	store.setLevel(id, "svd", 2, "revisiting after the final");
	expect(store.showWidget(id, mk("c2")).status).toBe("open");
	expect(refusal(() => store.setPhase(id, "complete", "tutor"))).toContain("cannot move");
	expect(store.phaseHistory(id).map((h) => h.phase).slice(-3)).toEqual(["final", "complete", "learning"]);
	expect(store.attempts(id, { subskillId: "svd" }).filter((a) => a.check === "final")).toHaveLength(2);
});

test("going back from final supersedes an open final exam, so the target can change", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	for (const s of subs) for (const lvl of [2, 3, 4] as const) {
		ask(store, id, "recall", s.id);
		ask(store, id, "probe", s.id);
		store.setLevel(id, s.id, lvl, "shown");
	}
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "final", title: "Final", questions: [q("f1", ["vectors", "eigen"]), q("f2", ["svd"])] } });
	expect(store.widget(id, w.id)?.status).toBe("open");
	expect(refusal(() => store.setTarget(id, 5))).toContain("final exam is out");
	store.setPhase(id, "learning", "tutor");
	expect(store.widget(id, w.id)?.status).toBe("superseded");
	expect(store.setTarget(id, 5).target).toBe(5);
});

test("skill map: phases, validation, revisions keep levels and clear focus", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "M" }).id;
	expect(refusal(() => store.saveSkillMap(id, { topic: "T", subskills: subs }))).toContain("not in setup");
	store.setPhase(id, "placement", "learner");
	const problems = refusal(() =>
		store.saveSkillMap(id, {
			topic: " ",
			subskills: [
				{ id: "Bad Id", name: "", description: "d" },
				{ id: "a", name: "A", description: "" },
				{ id: "a", name: "A", description: "d" },
			],
		}),
	);
	for (const s of ["needs a topic", "Bad Id", "used twice", "needs a name", "needs a description"]) expect(problems).toContain(s);
	expect(refusal(() => store.saveSkillMap(id, { topic: "T", subskills: [subs[0] as (typeof subs)[number]] }))).toContain("2 to 12");
	expect(refusal(() => store.saveSkillMap(id, { topic: "T", subskills: Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, name: "n", description: "d" })) }))).toContain("2 to 12");
	store.saveSkillMap(id, { topic: "T", subskills: subs });
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "placement", title: "P", questions: placementQs } });
	gradeAll(store, id, w);
	store.setLevel(id, "eigen", 3, "knows it");
	store.setFocus(id, "eigen");
	expect(refusal(() => store.setFocus(id, "nope"))).toContain("no subskill");
	const m = store.saveSkillMap(id, { topic: "T2", subskills: [{ id: "eigen", name: "Eig", description: "d", branch: "b" }, { id: "new", name: "New", description: "d" }] });
	expect(m.topic).toBe("T2");
	expect(m.subskills.map((s) => [s.id, s.level])).toEqual([["eigen", 3], ["new", 0]]);
	expect(m.subskills[0]?.levelReason).toBe("knows it");
	expect(m.focus).toBe("eigen");
	const m2 = store.saveSkillMap(id, { topic: "T2", subskills: [{ id: "new", name: "New", description: "d" }, { id: "other", name: "O", description: "d" }] });
	expect(m2.focus).toBeUndefined();
	// old attempts of the dropped subskill do not break reads
	expect(store.snapshot(id).attempts.length).toBeGreaterThan(0);
	store.setFocus(id, undefined);
});

test("setLevel: placement rules", () => {
	const { store } = makeStore();
	const id = toPlacement(store);
	expect(refusal(() => store.setLevel(id, "eigen", 2, "x"))).toContain("Grade the placement exam");
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "placement", title: "P", questions: placementQs } });
	gradeAll(store, id, w);
	expect(refusal(() => store.setLevel(id, "eigen", 5, "x"))).toContain("never given at placement");
	expect(refusal(() => store.setLevel(id, "eigen", 2, " "))).toContain("needs a reason");
	expect(refusal(() => store.setLevel(id, "eigen", 0, "x"))).toContain("already at level 0");
	expect(refusal(() => store.setLevel(id, "nope", 1, "x"))).toContain("no subskill");
	expect(store.setLevel(id, "eigen", 4, "aced it").level).toBe(4);
	expect(store.setLevel(id, "eigen", 1, "second look").level).toBe(1);
});

test("setLevel: not in setup", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "S" }).id;
	expect(refusal(() => store.setLevel(id, "a", 1, "x"))).toContain("no subskill");
});

test("setLevel: raising needs one step and two correct checks, one unprompted", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	expect(refusal(() => store.setLevel(id, "eigen", 3, "x"))).toContain("one step at a time");
	let msg = refusal(() => store.setLevel(id, "eigen", 2, "x"));
	expect(msg).toBe("Raising eigen to 2 needs 2 correct checks since its level last changed, at least one unprompted (recall, review or final); it has 0 correct checks, none unprompted.");
	ask(store, id, "probe", "eigen");
	ask(store, id, "probe", "eigen");
	ask(store, id, "recall", "eigen", "partial");
	msg = refusal(() => store.setLevel(id, "eigen", 2, "x"));
	expect(msg).toContain("it has 2 correct checks, none unprompted");
	ask(store, id, "review", "eigen");
	expect(store.setLevel(id, "eigen", 2, "reviewed well").level).toBe(2);
	// another subskill's evidence does not count
	ask(store, id, "recall", "svd");
	ask(store, id, "recall", "svd");
	expect(refusal(() => store.setLevel(id, "vectors", 2, "x"))).toContain("it has 0 correct");
});

test("setLevel: the window resets after a change; placement attempts never count", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	// the placement exam graded "partial" earlier; correct placement answers must not count either
	ask(store, id, "recall", "eigen");
	ask(store, id, "recall", "eigen");
	store.setLevel(id, "eigen", 2, "two recalls");
	ask(store, id, "recall", "eigen");
	expect(refusal(() => store.setLevel(id, "eigen", 3, "x"))).toContain("it has 1 correct check, 1 unprompted");
	ask(store, id, "probe", "eigen");
	expect(store.setLevel(id, "eigen", 3, "ok").level).toBe(3);
	expect(refusal(() => store.setLevel(id, "eigen", 4, "x"))).toContain("0 correct checks");
	// lowering is always allowed, and resets the window
	expect(store.setLevel(id, "eigen", 0, "forgot everything").level).toBe(0);
	expect(refusal(() => store.setLevel(id, "eigen", 1, "x"))).toContain("0 correct checks");
});

test("setLevel: level 5 needs a correct edge_case and teach_back in the window", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	for (const lvl of [2, 3, 4] as const) {
		ask(store, id, "recall", "eigen");
		ask(store, id, "probe", "eigen");
		store.setLevel(id, "eigen", lvl, "step");
	}
	ask(store, id, "recall", "eigen");
	ask(store, id, "recall", "eigen");
	let msg = refusal(() => store.setLevel(id, "eigen", 5, "x"));
	expect(msg).toContain("a correct edge_case check and a correct teach_back check");
	expect(msg).toContain("edge_case: none, teach_back: none");
	ask(store, id, "edge_case", "eigen");
	msg = refusal(() => store.setLevel(id, "eigen", 5, "x"));
	expect(msg).toContain("edge_case: yes, teach_back: none");
	ask(store, id, "teach_back", "eigen", "partial");
	expect(refusal(() => store.setLevel(id, "eigen", 5, "x"))).toContain("teach_back: none");
	ask(store, id, "teach_back", "eigen");
	expect(store.setLevel(id, "eigen", 5, "taught it back").level).toBe(5);
});

test("recordAttempt is refused outside learning and final", () => {
	const { store } = makeStore();
	const id = toPlacement(store);
	expect(refusal(() => ask(store, id, "recall", "eigen"))).toContain("not in placement");
});

test("recordAttempt: checks and subskill", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	expect(refusal(() => ask(store, id, "placement", "eigen"))).toContain("only from graded exams");
	expect(refusal(() => ask(store, id, "final", "eigen"))).toContain("only from graded exams");
	expect(refusal(() => ask(store, id, "recall", "nope"))).toContain("no subskill");
	const a = store.recordAttempt(id, { subskillId: "eigen", check: "probe", verdict: "incorrect", note: "mixed up trace and determinant" });
	expect(a.note).toContain("trace");
	ask(store, id, "recall", "eigen");
	expect(store.attempts(id, { subskillId: "eigen", limit: 2 }).map((x) => x.check)).toEqual(["recall", "probe"]);
	expect(store.attempts(id).length).toBeGreaterThan(3);
});

test("exam validation per purpose", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "V" }).id;
	store.setPhase(id, "placement", "learner");
	expect(refusal(() => store.showWidget(id, exam("placement", placementQs)))).toContain("skill map");
	store.saveSkillMap(id, { topic: "T", subskills: subs });
	expect(refusal(() => store.showWidget(id, exam("checkpoint", [q("a", ["eigen"]), q("b", ["eigen"])])))).toContain("learning phase");
	expect(refusal(() => store.showWidget(id, exam("final", placementQs)))).toContain("learning or final");
	expect(refusal(() => store.showWidget(id, exam("placement", [q("a", ["eigen"])])))).toContain("3 to 15");
	expect(refusal(() => store.showWidget(id, exam("placement", [q("a", ["eigen"]), q("b", ["eigen"]), q("c", ["eigen"])])))).toContain("not covered: vectors, svd");
	expect(refusal(() => store.showWidget(id, { payload: { kind: "question", check: "probe", question: q("a", ["eigen"]) } }))).toContain("learning or final");
	const problems = refusal(() =>
		store.showWidget(
			id,
			exam("placement", [
				q("a", ["vectors"], { format: "multiple_choice", choices: ["only one"] }),
				q("a", ["eigen"], { choices: ["x", "y"] }),
				q("c", [], { difficulty: 9, prompt: " " }),
				q("d", ["ghost"], { format: "multi_select", choices: ["x", " "] }),
			]),
		),
	);
	for (const s of ["used twice", "2 to 8 non-empty choices", "only multiple_choice, multi_select and match take choices", "at least one subskill", "difficulty", "needs a prompt", "unknown subskill \"ghost\""]) expect(problems).toContain(s);
	const w = store.showWidget(id, exam("placement", [q("a", ["vectors"], { format: "multiple_choice", choices: ["x", "y"] }), q("b", ["eigen"]), q("c", ["svd", "eigen"])]));
	gradeAll(store, id, w);
	for (const s of subs) store.setLevel(id, s.id, 2, "ok");
	store.setPhase(id, "learning", "tutor");
	expect(refusal(() => store.showWidget(id, exam("placement", placementQs)))).toContain("placement phase");
	expect(refusal(() => store.showWidget(id, exam("checkpoint", [q("a", ["eigen"])])))).toContain("2 to 10");
	expect(refusal(() => store.showWidget(id, exam("checkpoint", Array.from({ length: 11 }, (_, i) => q(`q${i}`, ["eigen"])))))).toContain("2 to 10");
	expect(store.showWidget(id, exam("checkpoint", [q("a", ["eigen"]), q("b", ["svd"])])).payload).toMatchObject({ purpose: "checkpoint" });
	// final: needs every subskill at target, coverage, an integrative question
	expect(refusal(() => store.showWidget(id, exam("final", [q("a", ["vectors", "eigen", "svd"])])))).toContain("target level 4; below it: vectors (2), eigen (2), svd (2)");
	for (const s of subs) for (const lvl of [3, 4] as const) {
		ask(store, id, "recall", s.id);
		ask(store, id, "probe", s.id);
		store.setLevel(id, s.id, lvl, "ok");
	}
	expect(refusal(() => store.showWidget(id, exam("final", [q("a", ["vectors"]), q("b", ["eigen"])])))).toContain("not covered: svd");
	expect(refusal(() => store.showWidget(id, exam("final", [q("a", ["vectors"]), q("b", ["eigen"]), q("c", ["svd"])])))).toContain("integrative");
	expect(refusal(() => store.showWidget(id, exam("final", Array.from({ length: 21 }, (_, i) => q(`q${i}`, ["vectors", "eigen", "svd"])))))).toContain("at most 20");
});

test("question and exercise validation", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	expect(refusal(() => store.showWidget(id, bad("placement")))).toContain("only from exams");
	expect(refusal(() => store.showWidget(id, bad("final")))).toContain("only from exams");
	expect(refusal(() => store.showWidget(id, { payload: { kind: "question", check: "probe", question: q("a", []) } }))).toContain("at least one subskill");
	const ex = { kind: "exercise" as const, check: "recall" as const, title: "Do it", task: "Compute.", format: "code" as const, subskillIds: ["eigen"] };
	expect(refusal(() => store.showWidget(id, { payload: { ...ex, subskillIds: [] } }))).toContain("at least one subskill");
	expect(refusal(() => store.showWidget(id, { payload: { ...ex, task: " " } }))).toContain("needs a task");
	const w = store.showWidget(id, { payload: ex, answerKey: { answer: "42", bogus: "x" }, sessionId: "s1", toolUseId: "tu1" });
	expect(w).toMatchObject({ status: "open", sessionId: "s1", toolUseId: "tu1" });
	expect(store.answerKey(id, w.id)).toEqual({ answer: "42" });
});

test("showWidget supersedes open widgets; the answer key never leaks", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const w1 = store.showWidget(id, mk("a"));
	const w2 = store.showWidget(id, mk("b"));
	expect(store.widget(id, w1.id)?.status).toBe("superseded");
	expect(store.listWidgets(id, { status: "open" }).map((w) => w.id)).toEqual([w2.id]);
	expect(refusal(() => store.submitWidget(id, w1.id, {}))).toContain("superseded");
	expect(refusal(() => store.gradeWidget(id, w1.id, { grades: [{ questionId: "a", verdict: "correct", feedback: "f" }] }))).toContain("superseded");
	expect(store.answerKey(id, w2.id)).toEqual({ b: "SECRET" });
	expect(JSON.stringify(store.snapshot(id))).not.toContain("SECRET");
	expect(JSON.stringify(store.listWidgets(id))).not.toContain("SECRET");
	expect(JSON.stringify(store.widget(id, w2.id))).not.toContain("SECRET");
});

test("submitWidget validation", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const mc = store.showWidget(id, { payload: { kind: "question", check: "probe", question: q("mc", ["eigen"], { format: "multiple_choice", choices: ["a", "b", "c"] }) } });
	expect(refusal(() => store.submitWidget(id, mc.id, { mc: "3" }))).toContain("0 to 2");
	expect(refusal(() => store.submitWidget(id, mc.id, { mc: "a" }))).toContain("one choice index");
	expect(refusal(() => store.submitWidget(id, mc.id, { mc: "0,1" }))).toContain("one choice index");
	expect(refusal(() => store.submitWidget(id, mc.id, { other: "1" }))).toContain("not a question of this widget");
	expect(refusal(() => store.submitWidget(id, 999, {}))).toContain("no widget");
	expect(store.submitWidget(id, mc.id, { mc: "2" })).toMatchObject({ status: "submitted", answers: { mc: "2" } });
	expect(refusal(() => store.submitWidget(id, mc.id, { mc: "1" }))).toContain("not open");
	const ms = store.showWidget(id, { payload: { kind: "exam", purpose: "checkpoint", title: "c", questions: [q("ms", ["eigen"], { format: "multi_select", choices: ["a", "b", "c"] }), q("sa", ["svd"])] } });
	expect(refusal(() => store.submitWidget(id, ms.id, { ms: "0,0" }))).toContain("unique choice indexes");
	expect(refusal(() => store.submitWidget(id, ms.id, { ms: "0,00" }))).toContain("unique choice indexes");
	expect(refusal(() => store.submitWidget(id, ms.id, { ms: "0,5" }))).toContain("unique choice indexes");
	expect(refusal(() => store.submitWidget(id, ms.id, { sa: "x".repeat(50_001) }))).toContain("50000");
	// missing keys become ""
	expect(store.submitWidget(id, ms.id, { ms: "0,2" }).answers).toEqual({ ms: "0,2", sa: "" });
	const ex = store.showWidget(id, { payload: { kind: "exercise", check: "probe", title: "t", task: "t", format: "text", subskillIds: ["eigen"] } });
	expect(refusal(() => store.submitWidget(id, ex.id, { q1: "x" }))).toContain("not a question");
	expect(store.submitWidget(id, ex.id, { answer: "text" }).answers).toEqual({ answer: "text" });
});

test("submitWidget accepts the don't-know value for choice questions and stores it", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const mc = store.showWidget(id, { payload: { kind: "question", check: "probe", question: q("mc", ["eigen"], { format: "multiple_choice", choices: ["a", "b"] }) } });
	expect(store.submitWidget(id, mc.id, { mc: DONT_KNOW }).answers).toEqual({ mc: DONT_KNOW });
	const ms = store.showWidget(id, { payload: { kind: "question", check: "probe", question: q("ms", ["eigen"], { format: "multi_select", choices: ["a", "b"] }) } });
	expect(store.submitWidget(id, ms.id, { ms: DONT_KNOW }).answers).toEqual({ ms: DONT_KNOW });
});

test("gradeWidget records attempts per question per subskill with the right check", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const before = store.attempts(id).length;
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "checkpoint", title: "c", questions: [q("a", ["eigen", "svd"]), q("b", ["vectors"])] } });
	store.submitWidget(id, w.id, { a: "x" });
	expect(refusal(() => store.gradeWidget(id, w.id, { grades: [{ questionId: "a", verdict: "correct", feedback: "f" }] }))).toContain("missing: b");
	expect(refusal(() => store.gradeWidget(id, w.id, { grades: [{ questionId: "a", verdict: "correct", feedback: "f" }, { questionId: "a", verdict: "correct", feedback: "f" }, { questionId: "b", verdict: "correct", feedback: " " }] }))).toContain("graded twice");
	expect(refusal(() => store.gradeWidget(id, w.id, { grades: [{ questionId: "z", verdict: "maybe" as never, feedback: "f" }] }))).toContain("not a question");
	const g = store.gradeWidget(id, w.id, { grades: [{ questionId: "a", verdict: "correct", feedback: "good" }, { questionId: "b", verdict: "incorrect", feedback: "think again" }], summary: "decent" });
	expect(g).toMatchObject({ status: "graded", summary: "decent" });
	expect(g.gradedAt).toBeDefined();
	const added = store.attempts(id).slice(0, store.attempts(id).length - before);
	expect(added.map((a) => `${a.subskillId}:${a.check}:${a.verdict}:${a.questionId}`).toSorted()).toEqual(["eigen:review:correct:a", "svd:review:correct:a", "vectors:review:incorrect:b"]);
	expect(added.every((a) => a.widgetId === w.id)).toBe(true);
	expect(refusal(() => store.gradeWidget(id, w.id, { grades: [] }))).toContain("already graded");
	// an open widget answered in plain chat can be graded; answers stay empty
	const open = store.showWidget(id, { payload: { kind: "question", check: "edge_case", question: q("e", ["eigen"]) } });
	const og = store.gradeWidget(id, open.id, { grades: [{ questionId: "e", verdict: "correct", feedback: "yes" }] });
	expect(og.answers).toBeUndefined();
	expect(store.attempts(id, { subskillId: "eigen", limit: 1 })[0]?.check).toBe("edge_case");
	// an exercise is graded under "answer"
	const ex = store.showWidget(id, { payload: { kind: "exercise", check: "teach_back", title: "t", task: "t", format: "text", subskillIds: ["svd"] } });
	gradeAll(store, id, ex);
	expect(store.attempts(id, { subskillId: "svd", limit: 1 })[0]).toMatchObject({ check: "teach_back", questionId: "answer" });
});

test("revise replaces the last grade and its attempts in place", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const show = (n: string, sessionId = "s1") => store.showWidget(id, { sessionId, payload: { kind: "question", check: "recall", question: q(n, ["eigen", "svd"]) } });
	const grade = (w: Widget, verdict: Verdict, revise?: boolean) => store.gradeWidget(id, w.id, { grades: [{ questionId: w.payload.kind === "question" ? w.payload.question.id : "answer", verdict, feedback: verdict }], revise });
	const first = show("a");
	expect(refusal(() => grade(first, "correct", true))).toContain("not graded yet");
	const graded = grade(first, "incorrect");
	const next = show("b");
	expect(refusal(() => grade(first, "correct"))).toContain("revise: true");
	const before = store.attempts(id);
	const revised = grade(first, "correct", true);
	expect(revised).toMatchObject({ status: "graded", grades: [{ questionId: "a", verdict: "correct", feedback: "correct" }] });
	expect(revised.gradedAt! > graded.gradedAt!).toBe(true);
	expect(store.attempts(id)).toEqual(before.map((a) => (a.widgetId === first.id ? { ...a, verdict: "correct" as const } : a)));
	expect(store.evidenceFor(id, "eigen")?.correct).toBe(1);
	expect(store.widget(id, next.id)?.status).toBe("open");
	// Another chat's grading doesn't count, a later one in this chat does.
	grade(show("c", "s2"), "correct");
	grade(first, "partial", true);
	grade(show("d"), "correct");
	expect(refusal(() => grade(first, "correct", true))).toContain("graded after");
	expect(refusal(() => grade(first, "correct"))).toBe(`Widget ${first.id} was already graded.`);
	// Never an exam, nor an answer from the on-screen form, nor a superseded widget.
	const checkpoint = store.showWidget(id, { payload: { kind: "exam", purpose: "checkpoint", title: "c", questions: [q("x", ["eigen"]), q("y", ["svd"])] } });
	gradeAll(store, id, checkpoint);
	expect(refusal(() => store.gradeWidget(id, checkpoint.id, { grades: [], revise: true }))).toContain("is an exam");
	const typed = show("e");
	gradeAll(store, id, typed);
	expect(refusal(() => grade(typed, "partial", true))).toContain("on screen");
	const gone = show("f");
	show("g");
	expect(refusal(() => grade(gone, "partial", true))).toContain("superseded");
});

test("placement grading creates placement attempts that do not count toward levels", () => {
	const { store } = makeStore();
	const id = toPlacement(store);
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "placement", title: "P", questions: placementQs } });
	gradeAll(store, id, w);
	expect(store.attempts(id).every((a) => a.check === "placement" && a.verdict === "correct")).toBe(true);
	store.setLevel(id, "eigen", 1, "start");
	store.setPhase(id, "learning", "tutor");
	expect(store.skillMap(id)?.subskills.map((s) => s.level)).toEqual([0, 1, 0]);
});

test("misconceptions, focus, snapshot and last session", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const m = store.addMisconception(id, { subskillId: "eigen", text: "thinks det = trace" });
	store.addMisconception(id, { text: "general" });
	expect(refusal(() => store.addMisconception(id, { subskillId: "x", text: "t" }))).toContain("no subskill");
	expect(refusal(() => store.addMisconception(id, { text: " " }))).toContain("needs text");
	store.resolveMisconception(id, m.id);
	expect(refusal(() => store.resolveMisconception(id, 999))).toContain("no misconception");
	store.setFocus(id, "svd");
	store.setLastSession(id, "sess-1");
	expect(store.lastSession(id)).toBe("sess-1");
	const snap = store.snapshot(id);
	expect(snap.skillMap?.focus).toBe("svd");
	expect(snap.misconceptions.map((x) => [x.id, x.resolved])).toEqual([[m.id, true], [m.id + 1, false]]);
	expect(snap.dir).toBe(store.dirOf(id));
	expect(snap.widgets.map((w) => w.id)).toEqual(snap.widgets.map((w) => w.id).toSorted((a, b) => a - b));
	for (let i = 0; i < 60; i++) ask(store, id, "probe", "eigen");
	expect(store.snapshot(id).attempts).toHaveLength(50);
});

test("subscribe: called after writes; a throwing listener does not break the write", () => {
	const { store } = makeStore();
	const seen: (string | undefined)[] = [];
	store.subscribe(() => {
		throw new Error("boom");
	});
	const off = store.subscribe((id) => seen.push(id));
	const ws = store.createWorkspace({ name: "S" });
	store.addLink(ws.id, { url: "https://example.com" });
	expect(seen).toEqual([ws.id, ws.id]);
	off();
	store.updateWorkspace(ws.id, { goal: "g" });
	expect(seen).toHaveLength(2);
	expect(store.workspace(ws.id)?.goal).toBe("g");
});

test("data persists across reopening and the schema version is set", () => {
	const { store, home } = makeStore();
	const id = store.createWorkspace({ name: "Persist" }).id;
	store.close();
	const again = new LearnStore(home);
	stores.push(again);
	expect(again.workspace(id)?.name).toBe("Persist");
});

const matchQ = (extra: Partial<QuestionSpec>) => q("m", ["eigen"], { format: "match", choices: ["X", "Y"], items: ["one", "two"], ...extra });
const orderQ = (extra: Partial<QuestionSpec>) => q("o", ["eigen"], { format: "order", items: ["one", "two", "three"], ...extra });

test("match and order payloads are validated per format", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const show = (question: QuestionSpec) => store.showWidget(id, { payload: { kind: "question", check: "probe", question } });
	expect(show(matchQ({})).payload).toMatchObject({ question: { format: "match", items: ["one", "two"] } });
	expect(show(orderQ({})).payload).toMatchObject({ question: { format: "order" } });
	expect(refusal(() => show(matchQ({ choices: ["only"] })))).toContain("2 to 8 non-empty categories");
	expect(refusal(() => show(matchQ({ choices: undefined })))).toContain("2 to 8 non-empty categories");
	expect(refusal(() => show(matchQ({ items: undefined })))).toContain("2 to 10 non-empty items");
	expect(refusal(() => show(matchQ({ items: ["one", " "] })))).toContain("2 to 10 non-empty items");
	expect(refusal(() => show(matchQ({ items: Array.from({ length: 11 }, (_, i) => `i${i}`) })))).toContain("2 to 10 non-empty items");
	expect(refusal(() => show(orderQ({ items: ["only"] })))).toContain("2 to 10 non-empty items");
	expect(refusal(() => show(orderQ({ items: ["same", "same"] })))).toContain("identical items");
	expect(refusal(() => show(orderQ({ choices: ["a", "b"] })))).toContain("only multiple_choice, multi_select and match take choices");
	expect(refusal(() => show(q("s", ["eigen"], { items: ["a", "b"] })))).toContain("only match and order take items");
	expect(refusal(() => show(q("c", ["eigen"], { format: "multiple_choice", choices: ["a", "b"], items: ["a", "b"] })))).toContain("only match and order take items");
});

test("submitWidget validates match and order answers and allows partial ones", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const open = (question: QuestionSpec) => store.showWidget(id, { payload: { kind: "question", check: "probe", question } });
	const m = open(q("m", ["eigen"], { format: "match", choices: ["X", "Y", "Z"], items: ["a", "b", "c"] }));
	for (const wrong of ["0,1", "0,1,2,0", "0,1,3", "0,x,1", "-1,0,1"]) expect(refusal(() => store.submitWidget(id, m.id, { m: wrong }))).toContain("comma-separated entries");
	expect(store.submitWidget(id, m.id, { m: "2,,0" }).answers).toEqual({ m: "2,,0" });
	for (const ok of ["", DONT_KNOW, ",,", "0,0,0"]) {
		const w = open(q("m", ["eigen"], { format: "match", choices: ["X", "Y", "Z"], items: ["a", "b", "c"] }));
		expect(store.submitWidget(id, w.id, { m: ok }).answers).toEqual({ m: ok });
	}
	const o = open(q("o", ["eigen"], { format: "order", items: ["a", "b", "c"] }));
	for (const wrong of ["3", "0,0", "0,00", "0,1,2,1", "a", "0,,1", "0,1,2,0"]) expect(refusal(() => store.submitWidget(id, o.id, { o: wrong }))).toContain("unique item indexes");
	expect(store.submitWidget(id, o.id, { o: "2,0" }).answers).toEqual({ o: "2,0" });
	for (const ok of ["", DONT_KNOW, "2,0,1"]) {
		const w = open(q("o", ["eigen"], { format: "order", items: ["a", "b", "c"] }));
		expect(store.submitWidget(id, w.id, { o: ok }).answers).toEqual({ o: ok });
	}
});

test("closedBook survives the round trip; a final exam is closed book without it", () => {
	const { store } = makeStore();
	const id = toPlacement(store);
	const w = store.showWidget(id, { payload: { kind: "exam", purpose: "placement", title: "T", questions: placementQs, closedBook: true } });
	expect(store.widget(id, w.id)?.payload).toMatchObject({ closedBook: true });
	expect(isClosedBook(store.widget(id, w.id)!.payload)).toBe(true);
	expect(openClosedBook(store.listWidgets(id, { status: "open" }))?.id).toBe(w.id);
	expect(isClosedBook(exam("final", []).payload)).toBe(true);
	expect(isClosedBook(exam("checkpoint", []).payload)).toBe(false);
});

test("suggestions are accepted only on an open-book probe short or long answer, 2 to 5, distinct", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const ask1 = (check: Check, extra: Partial<QuestionSpec>, closedBook = false) =>
		store.showWidget(id, { payload: { kind: "question", check, question: q("h", ["vectors"], extra), ...(closedBook ? { closedBook: true } : {}) } });
	const two = ["a rhyme", "an image"];
	expect(ask1("probe", { suggestions: two }).payload).toMatchObject({ question: { suggestions: two } });
	expect(ask1("probe", { format: "long_answer", suggestions: ["a", "b", "c", "d", "e"] }).id).toBeGreaterThan(0);
	expect(refusal(() => ask1("recall", { suggestions: two }))).toContain("unprompted");
	expect(refusal(() => ask1("probe", { suggestions: two }, true))).toContain("closed-book");
	expect(refusal(() => ask1("probe", { format: "multiple_choice", choices: ["x", "y"], suggestions: two }))).toContain("only short_answer and long_answer");
	expect(refusal(() => ask1("probe", { suggestions: ["only one"] }))).toContain("2 to 5");
	expect(refusal(() => ask1("probe", { suggestions: ["a", "b", "c", "d", "e", "f"] }))).toContain("2 to 5");
	expect(refusal(() => ask1("probe", { suggestions: ["a", " "] }))).toContain("non-empty");
	expect(refusal(() => ask1("probe", { suggestions: ["a", " a "] }))).toContain("identical");
	expect(refusal(() => ask1("probe", { suggestions: ["a", "two\nlines"] }))).toContain("use long_answer");
	expect(ask1("probe", { format: "long_answer", suggestions: ["a", "two\nlines"] }).id).toBeGreaterThan(0);
	// An empty list means none, even where suggestions are not allowed.
	expect(ask1("probe", { suggestions: [] }).id).toBeGreaterThan(0);
	expect(ask1("recall", { suggestions: [] }, true).id).toBeGreaterThan(0);
	expect(refusal(() => store.showWidget(id, exam("checkpoint", [q("a", ["eigen"], { suggestions: two }), q("b", ["eigen"])])))).toContain("not an exam");
});

test("parts are accepted only on a short or long answer, 2 to 6, non-empty, without suggestions or a starter", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const two = ["Compute the dot product.", "Is the angle under 90 degrees?"];
	const withParts = (extra: Partial<QuestionSpec>) => store.showWidget(id, exam("checkpoint", [q("a", ["eigen"], extra), q("b", ["eigen"])]));
	expect(withParts({ parts: two }).payload).toMatchObject({ questions: [{ parts: two }, {}] });
	expect(withParts({ format: "long_answer", parts: ["a", "b", "c", "d", "e", "f"] }).id).toBeGreaterThan(0);
	expect(withParts({ parts: [] }).id).toBeGreaterThan(0);
	expect(refusal(() => withParts({ parts: ["only one"] }))).toContain("2 to 6 non-empty parts");
	expect(refusal(() => withParts({ parts: ["a", "b", "c", "d", "e", "f", "g"] }))).toContain("2 to 6 non-empty parts");
	expect(refusal(() => withParts({ parts: ["a", " "] }))).toContain("non-empty parts");
	expect(refusal(() => withParts({ format: "code", parts: two }))).toContain("only short_answer and long_answer");
	expect(refusal(() => withParts({ parts: two, suggestions: ["x", "y"] }))).toContain("both parts and suggestions");
	expect(refusal(() => withParts({ format: "long_answer", parts: two, starter: "Let..." }))).toContain("both parts and a starter");
	// A question widget takes parts too.
	const single = { kind: "question" as const, check: "probe" as const, question: q("h", ["vectors"], { parts: two }) };
	expect(store.showWidget(id, { payload: single }).payload).toMatchObject({ question: { parts: two } });
});

test("a parts answer must be a JSON array with one string per part, empty or the don't-know value", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const open = () => store.showWidget(id, exam("checkpoint", [q("a", ["eigen"], { parts: ["one", "two", "three"] }), q("b", ["eigen"])]));
	const w = open();
	for (const wrong of ["plain text", '["a","b"]', '["a","b","c","d"]', '["a",2,"c"]', '{"0":"a"}']) expect(refusal(() => store.submitWidget(id, w.id, { a: wrong }))).toContain("JSON array of 3 strings");
	expect(refusal(() => store.submitWidget(id, w.id, { a: JSON.stringify(["x".repeat(MAX_ANSWER_CHARS), "", ""]) }))).toContain("longer than");
	const good = JSON.stringify(["1", "", "three"]);
	expect(store.submitWidget(id, w.id, { a: good }).answers).toEqual({ a: good, b: "" });
	for (const ok of ["", DONT_KNOW]) expect(store.submitWidget(id, open().id, { a: ok }).answers).toEqual({ a: ok, b: "" });
});

test("a part may offer choices, 2 to 8 of them, and only their indexes answer it", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	const yesNo = { prompt: "Is it acute?", choices: ["yes", "no"] };
	const which = { prompt: "Which change?", choices: ["a", "b", "c"], multi: true };
	const show = (parts: QuestionSpec["parts"]) => store.showWidget(id, exam("checkpoint", [q("a", ["eigen"], { parts }), q("b", ["eigen"])]));
	expect(refusal(() => show(["why?", { prompt: "x", choices: ["only"] }]))).toContain("2 to 8 non-empty choices in part 2");
	expect(refusal(() => show(["why?", { prompt: "x", choices: ["a", " "] }]))).toContain("non-empty choices in part 2");
	expect(refusal(() => show(["why?", { prompt: " ", choices: ["a", "b"] }]))).toContain("non-empty parts");
	const w = show(["why?", yesNo, which]);
	expect(w.payload).toMatchObject({ questions: [{ parts: ["why?", yesNo, which] }, {}] });
	for (const wrong of [["", "2", ""], ["", "yes", ""], ["", "0,1", ""], ["", "", "0,0"], ["", "", "3"]]) expect(refusal(() => store.submitWidget(id, w.id, { a: JSON.stringify(wrong) }))).toContain("chosen index");
	const good = JSON.stringify(["because", "1", "0,2"]);
	expect(store.submitWidget(id, w.id, { a: good }).answers).toEqual({ a: good, b: "" });
});

// --- terminal exercises ---

const termEx = (extra: Record<string, unknown> = {}) => ({
	payload: { kind: "exercise" as const, check: "probe" as const, title: "Shell", task: "List files", format: "terminal" as const, subskillIds: ["eigen"], ...extra },
});
const entry = (command: string, extra: Record<string, unknown> = {}) => ({ command, output: "out\n", exitCode: 0, cwd: ".", durationMs: 12, ...extra });

test("technical is stored with the skill map, shows in summaries and survives a revision without it", () => {
	const { store } = makeStore();
	const id = store.createWorkspace({ name: "Shell" }).id;
	expect(store.workspace(id)?.technical).toBe(false);
	store.setPhase(id, "placement", "learner");
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	expect(store.workspace(id)?.technical).toBe(true);
	expect(store.listWorkspaces()[0]?.technical).toBe(true);
	store.saveSkillMap(id, { topic: "T", subskills: subs });
	expect(store.workspace(id)?.technical).toBe(true);
	store.saveSkillMap(id, { topic: "T", technical: false, subskills: subs });
	expect(store.workspace(id)?.technical).toBe(false);
});

test("a database from before terminal exercises and plans migrates", () => {
	const { home, store } = makeStore();
	const id = store.createWorkspace({ name: "Old" }).id;
	store.close();
	const raw = new Database(join(home, "metalearn.db"));
	raw.exec("DROP TABLE chat_files; DROP TABLE course_changes; DROP TABLE course_changes_seen; DROP TABLE lobby_chats; DROP TABLE tutor_prompts; DROP TABLE plans; DROP TABLE terminal_log; ALTER TABLE workspaces DROP COLUMN technical; ALTER TABLE workspaces DROP COLUMN owner; ALTER TABLE widgets DROP COLUMN setup_result; ALTER TABLE widgets DROP COLUMN verify_result; PRAGMA user_version = 1");
	raw.close();
	const again = new LearnStore(home);
	stores.push(again);
	expect(again.workspace(id)?.technical).toBe(false);
	expect(again.terminalLog(id, 1)).toEqual([]);
});

test("a terminal exercise is refused outside a technical workspace, and takes no starter or language", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	expect(refusal(() => store.showWidget(id, termEx()))).toContain("technical preparation only");
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	expect(refusal(() => store.showWidget(id, termEx({ starter: "ls" })))).toContain("no starter");
	expect(refusal(() => store.showWidget(id, termEx({ language: "bash" })))).toContain("no language");
	expect(refusal(() => store.showWidget(id, termEx({ format: "pdf" })))).toContain("one of code, text, math, terminal");
	const w = store.showWidget(id, termEx());
	expect(w.terminal).toEqual([]);
	expect(store.showWidget(id, mk("n")).terminal).toBeUndefined();
});

test("terminal entries: open terminal exercises only, numbered, cut, limited, in the snapshot", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	const plain = store.showWidget(id, mk("p"));
	expect(refusal(() => store.addTerminalEntry(id, plain.id, entry("ls")))).toContain("not a terminal exercise");
	expect(refusal(() => store.addTerminalEntry(id, 999, entry("ls")))).toContain("no widget 999");
	const w = store.showWidget(id, termEx());
	let seen = 0;
	store.subscribe(() => seen++);
	const a = store.addTerminalEntry(id, w.id, entry("ls"));
	const b = store.addTerminalEntry(id, w.id, entry("sleep 99", { exitCode: null, timedOut: true, output: "x".repeat(MAX_TERMINAL_OUTPUT + 5) }));
	expect([a.seq, b.seq]).toEqual([1, 2]);
	expect(a.ranAt).toMatch(/^\d{4}-\d\d-\d\dT/);
	expect(b).toMatchObject({ exitCode: null, timedOut: true, truncated: true });
	expect(b.output.length).toBe(MAX_TERMINAL_OUTPUT);
	expect(seen).toBe(2);
	expect(store.terminalLog(id, w.id).map((e) => e.command)).toEqual(["ls", "sleep 99"]);
	expect(store.widget(id, w.id)?.terminal).toHaveLength(2);
	const snap = store.snapshot(id).widgets;
	expect(snap.find((x) => x.id === w.id)?.terminal).toHaveLength(2);
	expect(snap.find((x) => x.id === plain.id)?.terminal).toBeUndefined();
	expect(refusal(() => store.addTerminalEntry(id, w.id, entry("x".repeat(MAX_COMMAND_CHARS + 1))))).toContain("longer than");
	expect(refusal(() => store.addTerminalEntry(id, w.id, entry("  ")))).toContain("empty");
	for (let i = 2; i < MAX_TERMINAL_ENTRIES; i++) store.addTerminalEntry(id, w.id, entry(`echo ${i}`));
	expect(refusal(() => store.addTerminalEntry(id, w.id, entry("one more")))).toContain(`${MAX_TERMINAL_ENTRIES} commands`);
	// submitted with just the log: a blank note is fine, and a submitted widget takes no more commands
	const done = store.submitWidget(id, w.id, {});
	expect(done.answers).toEqual({ answer: "" });
	expect(done.terminal).toHaveLength(MAX_TERMINAL_ENTRIES);
	expect(refusal(() => store.addTerminalEntry(id, w.id, entry("late")))).toContain("not open");
});


// --- course plans ---

const plan = (over: Record<string, unknown> = {}) => ({ name: "Linear algebra", goal: "Understand PCA", target: 4 as const, topic: "Linear algebra", technical: false, subskills: subs, ...over });
const bytes = (s: string) => new TextEncoder().encode(s);

test("savePlan: validates everything at once, counts revisions, snapshots", () => {
	const { store } = makeStore();
	expect(store.plan("lobby-1")).toBeUndefined();
	const one = store.savePlan("lobby-1", plan({ notes: "  hello " }));
	expect(one).toMatchObject({ sessionId: "lobby-1", name: "Linear algebra", target: 4, technical: false, revision: 1, notes: "hello" });
	expect(one.workspaceId).toBeUndefined();
	const two = store.savePlan("lobby-1", plan({ name: "LA 2", subskills: [{ ...subs[0]!, branch: " Core " }, subs[1]!] }));
	expect(two.revision).toBe(2);
	expect(two.notes).toBeUndefined();
	expect(two.subskills[0]).toEqual({ ...subs[0]!, branch: "Core" });
	expect(store.plan("lobby-1")).toEqual(two);
	expect(store.planSnapshot("lobby-1")).toEqual({ sessionId: "lobby-1", plan: two as DraftCoursePlan, files: [] });
	expect(store.planSnapshot("other")).toEqual({ sessionId: "other", files: [] });

	let msg = "";
	try {
		store.savePlan("lobby-1", plan({ name: " ", goal: "g".repeat(4001), target: 3, topic: "", notes: "n".repeat(4001), subskills: [{ id: "A b", name: "", description: "" }, { id: "x", name: "x", description: "d" }, { id: "x", name: "x", description: "d" }] }));
	} catch (e) {
		expect(e).toBeInstanceOf(ValidationError);
		msg = (e as Error).message;
	}
	for (const part of ["name of 1 to", "goal may be at most 4000", "4 (independent) or 5", "needs a topic", "notes may be at most 4000", 'Subskill id "A b"', "is used twice", "needs a name", "needs a description"]) expect(msg).toContain(part);
	expect(() => store.savePlan("lobby-1", plan({ subskills: [subs[0]!] }))).toThrow("needs 2 to 12 subskills");
	expect(() => store.savePlan("lobby-1", plan({ subskills: Array.from({ length: 13 }, (_, i) => ({ id: `s${i}`, name: "n", description: "d" })) }))).toThrow("needs 2 to 12 subskills");
	expect(store.plan("lobby-1")!.revision).toBe(2);
});

test("plan session ids are checked as path-safe", () => {
	const { store } = makeStore();
	for (const id of ["", "../x", "a/b", "a b", "x".repeat(101), ".."]) {
		expect(() => store.plan(id)).toThrow("not a valid session id");
		expect(() => store.draftDir(id)).toThrow();
		expect(() => store.addDraftFile(id, { name: "a", data: bytes("x") })).toThrow();
	}
	expect(store.draftDir("ok_1-A")).toBe(join(store.home, "drafts", "ok_1-A"));
});

test("draft files: added, listed, numbered on a clash, limited, removable, notified", () => {
	const { store } = makeStore();
	const seen: string[] = [];
	const stop = store.subscribePlans((id) => seen.push(id));
	expect(store.listDraftFiles("s1")).toEqual([]);
	const a = store.addDraftFile("s1", { name: "../evil/notes.md", data: bytes("hello") });
	expect(a).toMatchObject({ name: "notes.md", size: 5, path: join(store.draftDir("s1"), "notes.md") });
	expect(readFileSync(a.path, "utf8")).toBe("hello");
	expect(store.addDraftFile("s1", { name: "notes.md", data: bytes("again") }).name).toBe("notes (2).md");
	expect(store.listDraftFiles("s1").map((f) => f.name).toSorted()).toEqual(["notes (2).md", "notes.md"]);
	expect(store.planSnapshot("s1").files).toHaveLength(2);
	expect(() => store.addDraftFile("s1", { name: "e", data: new Uint8Array() })).toThrow("empty");
	expect(() => store.addDraftFile("s1", { name: "big", data: new Uint8Array(MAX_REFERENCE_BYTES + 1) })).toThrow("larger");
	expect(() => store.removeDraftFile("s1", "nope")).toThrow("no attached file");
	expect(() => store.removeDraftFile("s1", "../s1/notes.md")).toThrow("no attached file");
	store.removeDraftFile("s1", "notes.md");
	expect(store.listDraftFiles("s1").map((f) => f.name)).toEqual(["notes (2).md"]);
	expect(seen).toEqual(["s1", "s1", "s1"]);
	store.savePlan("s1", plan());
	expect(seen).toHaveLength(4);
	stop();
	store.removeDraftFile("s1", "notes (2).md");
	expect(seen).toHaveLength(4);
	// the limit
	const dir = store.draftDir("full");
	mkdir(dir, { recursive: true });
	for (let i = 0; i < MAX_REFERENCES; i++) writeFileSync(join(dir, `f${i}`), "x");
	expect(() => store.addDraftFile("full", { name: "one-more", data: bytes("x") })).toThrow("At most 100");
});

test("createFromPlan: workspace, skill map, technical and references from the drafts; the drafts go; once only", () => {
	const { store } = makeStore();
	const planSeen: string[] = [];
	const wsSeen: (string | undefined)[] = [];
	expect(() => store.createFromPlan("s1")).toThrow("no plan");
	store.savePlan("s1", plan({ technical: true, target: 5, subskills: [{ ...subs[0]!, branch: "Core" }, subs[1]!] }));
	store.addDraftFile("s1", { name: "book.md", data: bytes("# Book") });
	store.addDraftFile("s1", { name: "data.csv", data: bytes("a,b") });
	store.subscribePlans((id) => planSeen.push(id));
	store.subscribe((id) => wsSeen.push(id));
	const ws = store.createFromPlan("s1");
	expect(ws).toMatchObject({ name: "Linear algebra", goal: "Understand PCA", target: 5, phase: "setup", technical: true, referenceCount: 2 });
	const map = store.skillMap(ws.id)!;
	expect(map.topic).toBe("Linear algebra");
	expect(map.subskills.map((x) => [x.id, x.branch, x.level])).toEqual([["vectors", "Core", 0], ["eigen", undefined, 0]]);
	expect(store.listReferences(ws.id).map((r) => r.name).toSorted()).toEqual(["book.md", "data.csv"]);
	expect(readFileSync(join(store.dirOf(ws.id), "references", "book.md"), "utf8")).toBe("# Book");
	expect(existsSync(store.draftDir("s1"))).toBe(false);
	expect(store.plan("s1")!.workspaceId).toBe(ws.id);
	expect(store.planSnapshot("s1").files).toEqual([]);
	expect(planSeen).toEqual(["s1"]);
	expect(wsSeen).toEqual([ws.id]);
	expect(() => store.createFromPlan("s1")).toThrow("already created");
	// the placement can start: the phase is setup and the map is there
	store.setPhase(ws.id, "placement", "learner");
});

test("createFromPlan leaves nothing half-made when a step fails", () => {
	const { store } = makeStore();
	store.savePlan("s1", plan());
	store.addDraftFile("s1", { name: "a.md", data: bytes("x") });
	// the draft vanishes between listing and copying: the copy fails
	const real = store.listDraftFiles.bind(store);
	store.listDraftFiles = (id: string) => real(id).map((f) => ({ ...f, path: `${f.path}.gone` }));
	const seen: unknown[] = [];
	store.subscribe((id) => seen.push(id));
	store.subscribePlans((id) => seen.push(id));
	expect(() => store.createFromPlan("s1")).toThrow();
	expect(seen).toEqual([]);
	expect(store.plan("s1")!.workspaceId).toBeUndefined();
	expect(store.listWorkspaces()).toEqual([]);
	expect(readdirSync(store.workspacesRoot)).toEqual([]);
	store.listDraftFiles = real;
	expect(store.listDraftFiles("s1")).toHaveLength(1);
	expect(store.createFromPlan("s1").referenceCount).toBe(1);
});

// --- export and import ---

const PNG = new Uint8Array([137, 80, 78, 71, 0, 255, 10]);

function fillWorkspace(store: LearnStore) {
	const ws = store.createWorkspace({ name: "Course", goal: "Learn it", target: 5 });
	store.setPhase(ws.id, "placement", "learner");
	store.saveSkillMap(ws.id, { topic: "Linear algebra", technical: true, subskills: [...subs.slice(0, 2), { ...subs[2]!, branch: "Advanced" }] });
	store.addLink(ws.id, { url: "https://example.com/a", title: "Example A" });
	store.addFile(ws.id, { name: "pic.png", mimeType: "image/png", data: PNG });
	store.addNote(ws.id, { title: "Plain", text: "  trimmed by addNote  \n" });
	store.addLink(ws.id, { url: "https://example.com/b" });
	return ws;
}

test("exportWorkspace and importWorkspace round trip exactly, in order", () => {
	const { store } = makeStore();
	const ws = fillWorkspace(store);
	// a note imported with surrounding whitespace and inner blank lines keeps them
	const content = store.exportWorkspace(ws.id);
	expect(content.references.map((r) => r.kind)).toEqual(["link", "file", "note", "link"]);
	expect(content.references[2]).toEqual({ kind: "note", title: "Plain", text: "trimmed by addNote" });
	expect(content.references[1]).toEqual({ kind: "file", name: "pic.png", mimeType: "image/png", data: PNG });
	expect(content.references[3]).toEqual({ kind: "link", url: "https://example.com/b" });
	expect(content.skillMap!.subskills[2]).toEqual({ id: "svd", name: "SVD", description: "Decompose matrices.", branch: "Advanced" });
	expect(content.skillMap!.technical).toBe(true);
	content.references.push({ kind: "note", title: "Spacey", text: "\n\n  first\n\n\nsecond  \n\n" });
	const copy = store.importWorkspace(content);
	expect(copy.id).not.toBe(ws.id);
	expect(copy.phase).toBe("setup");
	expect(copy.technical).toBe(true);
	expect(copy.referenceCount).toBe(5);
	expect(store.exportWorkspace(copy.id)).toEqual(content);
	expect(store.listReferences(copy.id)[1]!.mimeType).toBe("image/png");
	expect(store.skillMap(copy.id)!.subskills.every((s) => s.level === 0)).toBe(true);
});

test("exportWorkspace: unknown workspace is refused; no skill map exports without one", () => {
	const { store } = makeStore();
	expect(() => store.exportWorkspace("nope")).toThrow("no workspace");
	const ws = store.createWorkspace({ name: "Bare" });
	const content = store.exportWorkspace(ws.id);
	expect(content.skillMap).toBeUndefined();
	expect(content.references).toEqual([]);
	const copy = store.importWorkspace(content);
	expect(store.skillMap(copy.id)).toBeUndefined();
});

test("importWorkspace builds in the owner's root and leaves no plan", () => {
	const { store } = makeStore();
	const src = fillWorkspace(store);
	const copy = store.importWorkspace(store.exportWorkspace(src.id), "u1");
	expect(copy.owner).toBe("u1");
	expect(store.listWorkspaces("u1").map((w) => w.id)).toEqual([copy.id]);
	expect(store.dirOf(copy.id).startsWith(store.rootOf("u1"))).toBe(true);
	expect(existsSync(join(store.dirOf(copy.id), "references"))).toBe(true);
	const plans = (store as unknown as { db: Database }).db.query("SELECT COUNT(*) AS n FROM plans").get() as { n: number };
	expect(plans.n).toBe(0);
});

test("importWorkspace: validation reports every problem and leaves nothing behind", () => {
	const { store } = makeStore();
	const seen: unknown[] = [];
	store.subscribe((id) => seen.push(id));
	const content = {
		name: " ",
		goal: "",
		target: 4 as const,
		skillMap: { topic: "", technical: false, subskills: [subs[0]!] },
		references: [
			{ kind: "file" as const, name: "e.txt", data: new Uint8Array() },
			{ kind: "note" as const, title: "T", text: "  \n " },
			{ kind: "link" as const, url: "ftp://example.com/x" },
			{ kind: "link" as const, url: "nope" },
		],
	};
	let err: unknown;
	try {
		store.importWorkspace(content, "u1");
	} catch (e) {
		err = e;
	}
	expect(err).toBeInstanceOf(ValidationError);
	const problems = (err as ValidationError).problems;
	expect(problems.length).toBeGreaterThanOrEqual(7);
	expect(problems.join("|")).toContain("needs a name");
	expect(problems.join("|")).toContain("needs a topic");
	expect(problems.join("|")).toContain("Reference 3");
	expect(() => store.importWorkspace({ ...content, name: "N", skillMap: undefined as never, references: [{ kind: "file", name: "big", data: new Uint8Array(MAX_REFERENCE_BYTES + 1) }] })).toThrow("larger");
	expect(() => store.importWorkspace({ name: "N", goal: "", target: 4, references: Array.from({ length: MAX_REFERENCES + 1 }, () => ({ kind: "link" as const, url: "https://a.b/" })) })).toThrow("at most");
	expect(seen).toEqual([]);
	expect(store.listWorkspaces()).toEqual([]);
	expect(readdirSync(store.workspacesRoot)).toEqual([]);
	expect(readdirSync(store.rootOf("u1"))).toEqual([]);
	expect(((store as unknown as { db: Database }).db.query("SELECT COUNT(*) AS n FROM plans").get() as { n: number }).n).toBe(0);
});

test("importWorkspace rolls back when a step fails midway, without a broadcast", () => {
	const { store } = makeStore();
	const content = store.exportWorkspace(fillWorkspace(store).id);
	const before = store.listWorkspaces().length;
	const seen: unknown[] = [];
	store.subscribe((id) => seen.push(id));
	const priv = store as unknown as { writeReference: (...a: unknown[]) => string };
	const real = priv.writeReference.bind(store);
	let n = 0;
	priv.writeReference = (...a) => {
		if (++n === 2) throw new Error("disk full");
		return real(...a);
	};
	expect(() => store.importWorkspace(content, "u2")).toThrow("disk full");
	priv.writeReference = real;
	expect(seen).toEqual([]);
	expect(store.listWorkspaces().length).toBe(before);
	expect(readdirSync(store.rootOf("u2"))).toEqual([]);
	expect(store.importWorkspace(content, "u2").referenceCount).toBe(4);
	expect(seen.length).toBe(1);
});

// --- owners ---

test("owners: workspaces live in the owner's root; ids stay unique across owners; listWorkspaces filters", () => {
	const { store } = makeStore();
	const none = store.createWorkspace({ name: "Chess" });
	const a = store.createWorkspace({ name: "Chess", owner: "alice" });
	const b = store.createWorkspace({ name: "Chess", owner: "bob" });
	expect(none.owner).toBeUndefined();
	expect("owner" in none).toBe(false);
	expect(a.owner).toBe("alice");
	expect(new Set([none.id, a.id, b.id]).size).toBe(3);
	expect(store.dirOf(none.id)).toBe(join(store.workspacesRoot, none.id));
	expect(store.dirOf(a.id)).toBe(join(store.workspacesRoot, "@alice", a.id));
	expect(existsSync(join(store.dirOf(a.id), "references"))).toBe(true);
	expect(store.rootOf()).toBe(store.workspacesRoot);
	expect(store.listWorkspaces().length).toBe(3);
	expect(store.listWorkspaces("alice").map((w) => w.id)).toEqual([a.id]);
	expect(store.listWorkspaces("nobody")).toEqual([]);
	expect(store.workspaceByDir(store.dirOf(b.id))?.id).toBe(b.id);
	expect(store.workspaceByDir(store.rootOf("alice"))).toBeUndefined();
});

test("owners: lobbyOwner recognises the root and owner roots, encoding odd ids as hex", () => {
	const { store } = makeStore();
	const odd = "auth0|user/1 é";
	const dir = store.rootOf(odd);
	expect(basename(dir)).toBe(`@~${Buffer.from(odd).toString("hex")}`);
	expect(store.lobbyOwner(dir)).toEqual({ owner: odd });
	expect(store.lobbyOwner(store.rootOf("alice"))).toEqual({ owner: "alice" });
	expect(store.lobbyOwner(store.workspacesRoot)).toEqual({});
	const ws = store.createWorkspace({ name: "X", owner: odd });
	expect(store.dirOf(ws.id)).toBe(join(dir, ws.id));
	expect(store.lobbyOwner(store.dirOf(ws.id))).toBeUndefined();
	expect(store.lobbyOwner(tmpdir())).toBeUndefined();
});

test("owners: ids differing only in case get their own roots (case-insensitive file systems)", () => {
	const { store } = makeStore();
	const upper = store.rootOf("Alice");
	const lower = store.rootOf("alice");
	expect(upper).not.toBe(lower);
	expect(store.lobbyOwner(upper)).toEqual({ owner: "Alice" });
	expect(store.lobbyOwner(lower)).toEqual({ owner: "alice" });
	const ws = store.createWorkspace({ name: "Mine", owner: "alice" });
	expect(store.workspaceByDir(store.dirOf(ws.id))?.owner).toBe("alice");
});

test("owners: an empty owner id is an owner like any other", () => {
	const { store } = makeStore();
	const ws = store.createWorkspace({ name: "E", owner: "" });
	expect(store.workspace(ws.id)?.owner).toBe("");
	expect(store.listWorkspaces("").map((w) => w.id)).toEqual([ws.id]);
	expect(store.savePlan("lobby-e", plan(), "").owner).toBe("");
	expect(store.createFromPlan("lobby-e").owner).toBe("");
});

test("owners: draft file changes before any plan carry the given owner", () => {
	const { store } = makeStore();
	const seen: [string, string | undefined][] = [];
	store.subscribePlans((sid, owner) => seen.push([sid, owner]));
	store.addDraftFile("lobby-d", { name: "a.txt", data: new TextEncoder().encode("hi") }, "alice");
	store.removeDraftFile("lobby-d", "a.txt", "alice");
	expect(seen).toEqual([
		["lobby-d", "alice"],
		["lobby-d", "alice"],
	]);
});

test("owners: a plan keeps its owner and createFromPlan hands it to the workspace", () => {
	const { store } = makeStore();
	const p = store.savePlan("lobby-o", plan(), "alice");
	expect(p.owner).toBe("alice");
	expect(store.savePlan("lobby-o", plan({ name: "again" })).owner).toBe("alice");
	const ws = store.createFromPlan("lobby-o");
	expect(ws.owner).toBe("alice");
	expect(store.dirOf(ws.id)).toBe(join(store.workspacesRoot, "@alice", ws.id));
	expect(store.savePlan("lobby-p", plan()).owner).toBeUndefined();
});

test("owners: subscribe and subscribePlans pass the owner along", () => {
	const { store } = makeStore();
	const seen: [string | undefined, string | undefined][] = [];
	const plans: [string, string | undefined][] = [];
	store.subscribe((id, owner) => seen.push([id, owner]));
	store.subscribePlans((sid, owner) => plans.push([sid, owner]));
	const ws = store.createWorkspace({ name: "Go", owner: "alice" });
	store.updateWorkspace(ws.id, { goal: "win" });
	expect(seen).toEqual([[ws.id, "alice"], [ws.id, "alice"]]);
	store.savePlan("lobby-s", plan(), "bob");
	expect(plans).toEqual([["lobby-s", "bob"]]);
});

test("migration: a database created before owners gets the owner columns", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-db-")));
	homes.push(home);
	const first = new LearnStore(home);
	first.createWorkspace({ name: "Old" });
	first.close();
	const raw = new Database(join(home, "metalearn.db"));
	const { user_version: v } = raw.query("PRAGMA user_version").get() as { user_version: number };
	raw.exec(`DROP TABLE chat_files; DROP TABLE course_changes; DROP TABLE course_changes_seen; ALTER TABLE plans DROP COLUMN applied_revision; ALTER TABLE plans DROP COLUMN base_map_at; DROP TABLE lobby_chats; DROP TABLE tutor_prompts; ALTER TABLE workspaces DROP COLUMN owner; ALTER TABLE plans DROP COLUMN owner; ALTER TABLE widgets DROP COLUMN setup_result; ALTER TABLE widgets DROP COLUMN verify_result; ALTER TABLE terminal_log DROP COLUMN vm_restarted; ALTER TABLE terminal_log DROP COLUMN node; PRAGMA user_version = ${v - 7}`);
	raw.close();
	const store = new LearnStore(home);
	stores.push(store);
	expect(store.listWorkspaces().map((w) => w.owner)).toEqual([undefined]);
	expect(store.createWorkspace({ name: "New", owner: "alice" }).owner).toBe("alice");
});

// --- vm terminal exercises ---

const okRun = { ok: true, output: "done\n", exitCode: 0, durationMs: 800 };
const badRun = { ok: false, output: "apk: no such package", exitCode: 1, durationMs: 90 };

test("a vm exercise: its fields persist, are checked, and only terminal exercises may have them", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	expect(refusal(() => store.showWidget(id, termEx({ setup: "true" })))).toContain("vm terminal exercises only");
	expect(refusal(() => store.showWidget(id, termEx({ environment: "host", verify: "id" })))).toContain("vm terminal exercises only");
	expect(refusal(() => store.showWidget(id, termEx({ environment: "docker" })))).toContain("one of host, vm");
	expect(refusal(() => store.showWidget(id, termEx({ environment: "vm", setup: "x".repeat(MAX_VM_SCRIPT_CHARS + 1) })))).toContain("setup script is longer");
	expect(refusal(() => store.showWidget(id, termEx({ environment: "vm", verify: "x".repeat(MAX_VM_SCRIPT_CHARS + 1) })))).toContain("verify script is longer");
	expect(refusal(() => store.showWidget(id, { payload: { kind: "exercise", check: "probe", title: "T", task: "t", format: "text", subskillIds: ["eigen"], setup: "true" } as never }))).toContain("terminal exercises only");
	const w = store.showWidget(id, termEx({ environment: "vm", setup: "mkdir -p /srv/x", verify: "ls /srv/x" }));
	expect(w.payload).toMatchObject({ environment: "vm", setup: "mkdir -p /srv/x", verify: "ls /srv/x" });
	expect(store.widget(id, w.id)?.payload).toMatchObject({ environment: "vm", setup: "mkdir -p /srv/x" });
});

test("setVmSetup keeps the first report only, for open vm exercises only", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	const host = store.showWidget(id, termEx());
	expect(refusal(() => store.setVmSetup(id, host.id, okRun))).toContain("not a vm terminal exercise");
	const w = store.showWidget(id, termEx({ environment: "vm", setup: "true" }));
	expect(store.widget(id, w.id)?.setupResult).toBeUndefined();
	let seen = 0;
	store.subscribe(() => seen++);
	expect(store.setVmSetup(id, w.id, badRun)).toBe(true);
	expect(store.setVmSetup(id, w.id, okRun)).toBe(false);
	expect(seen).toBe(1);
	expect(store.widget(id, w.id)?.setupResult).toEqual(badRun);
	expect(store.snapshot(id).widgets.find((x) => x.id === w.id)?.setupResult).toEqual(badRun);
	const next = store.showWidget(id, termEx({ environment: "vm", setup: "true" })); // supersedes w
	expect(refusal(() => store.setVmSetup(id, w.id, okRun))).toContain("not open");
	expect(store.setVmSetup(id, next.id, { ...okRun, output: "o".repeat(MAX_TERMINAL_OUTPUT + 9) })).toBe(true);
	expect(store.widget(id, next.id)?.setupResult?.output.length).toBe(MAX_TERMINAL_OUTPUT);
});

test("vmRestarted entries and the verify result are stored", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	const w = store.showWidget(id, termEx({ environment: "vm", setup: "true", verify: "id" }));
	expect(store.addTerminalEntry(id, w.id, entry("ls", { vmRestarted: true })).vmRestarted).toBe(true);
	expect(store.addTerminalEntry(id, w.id, entry("pwd")).vmRestarted).toBeUndefined();
	expect(store.terminalLog(id, w.id).map((e) => e.vmRestarted)).toEqual([true, undefined]);
	const done = store.submitWidget(id, w.id, {}, okRun);
	expect(done.verifyResult).toEqual(okRun);
	expect(store.widget(id, w.id)?.verifyResult).toEqual(okRun);
	const host = store.showWidget(id, termEx());
	expect(refusal(() => store.submitWidget(id, host.id, {}, okRun))).toContain("not a vm terminal exercise");
	expect(store.submitWidget(id, host.id, {}).verifyResult).toBeUndefined();
});

test("migration: a database from before vm exercises gets the setup, verify and restart columns", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-db-")));
	homes.push(home);
	const first = new LearnStore(home);
	first.createWorkspace({ name: "Old" });
	first.close();
	const raw = new Database(join(home, "metalearn.db"));
	const { user_version: v } = raw.query("PRAGMA user_version").get() as { user_version: number };
	raw.exec(`DROP TABLE chat_files; DROP TABLE course_changes; DROP TABLE course_changes_seen; ALTER TABLE plans DROP COLUMN applied_revision; ALTER TABLE plans DROP COLUMN base_map_at; DROP TABLE lobby_chats; DROP TABLE tutor_prompts; ALTER TABLE widgets DROP COLUMN setup_result; ALTER TABLE widgets DROP COLUMN verify_result; ALTER TABLE terminal_log DROP COLUMN vm_restarted; ALTER TABLE terminal_log DROP COLUMN node; PRAGMA user_version = ${v - 6}`);
	raw.close();
	const store = new LearnStore(home);
	stores.push(store);
	const id = toLearning(store);
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	const w = store.showWidget(id, termEx({ environment: "vm", setup: "true" }));
	expect(store.setVmSetup(id, w.id, okRun)).toBe(true);
	expect(store.addTerminalEntry(id, w.id, entry("ls", { vmRestarted: true })).vmRestarted).toBe(true);
});

test("vmFeatures: vm exercises only, known features, each once", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	expect(refusal(() => store.showWidget(id, termEx({ vmFeatures: ["git"] })))).toContain("vm terminal exercises only");
	expect(refusal(() => store.showWidget(id, termEx({ environment: "vm", vmFeatures: ["docker"] })))).toContain("at most once");
	expect(refusal(() => store.showWidget(id, termEx({ environment: "vm", vmFeatures: ["git", "git"] })))).toContain("at most once");
	expect(refusal(() => store.showWidget(id, { payload: { kind: "exercise", check: "probe", title: "T", task: "t", format: "text", subskillIds: ["eigen"], vmFeatures: ["git"] } as never }))).toContain("terminal exercises only");
	expect(store.showWidget(id, termEx({ environment: "vm", vmFeatures: ["git"] })).payload).toMatchObject({ vmFeatures: ["git"] });
});

test("vmNodes: vm exercises only, 2 to 3 unique valid names; a terminal entry keeps its node", () => {
	const { store } = makeStore();
	const id = toLearning(store);
	store.saveSkillMap(id, { topic: "T", technical: true, subskills: subs });
	expect(refusal(() => store.showWidget(id, termEx({ vmNodes: ["a", "b"] })))).toContain("vm terminal exercises only");
	for (const vmNodes of [["a"], ["a", "b", "c", "d"], ["a", "a"], ["A", "b"]]) expect(refusal(() => store.showWidget(id, termEx({ environment: "vm", vmNodes })))).toContain("unique node names");
	const w = store.showWidget(id, termEx({ environment: "vm", vmNodes: ["a", "b"] }));
	expect(w.payload).toMatchObject({ vmNodes: ["a", "b"] });
	expect(store.addTerminalEntry(id, w.id, entry("ls", { node: "b" })).node).toBe("b");
	expect(store.terminalLog(id, w.id)[0]!.node).toBe("b");
	expect(store.addTerminalEntry(id, w.id, entry("ls")).node).toBeUndefined();
});

test("promptSettings: round trip, upsert, and a database from before them migrates", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-db-")));
	homes.push(home);
	const first = new LearnStore(home);
	first.close();
	const raw = new Database(join(home, "metalearn.db"));
	const { user_version: v } = raw.query("PRAGMA user_version").get() as { user_version: number };
	raw.exec(`DROP TABLE chat_files; DROP TABLE course_changes; DROP TABLE course_changes_seen; ALTER TABLE plans DROP COLUMN applied_revision; ALTER TABLE plans DROP COLUMN base_map_at; DROP TABLE lobby_chats; DROP TABLE tutor_prompts; PRAGMA user_version = ${v - 4}`);
	raw.close();
	const store = new LearnStore(home);
	stores.push(store);
	expect(store.promptSettings("c-1")).toBeUndefined();
	store.setPromptSettings("c-1", { code: "open", vm: true, hostTerminal: false });
	expect(store.promptSettings("c-1")).toEqual({ code: "open", vm: true, hostTerminal: false });
	store.setPromptSettings("c-1", { code: "off", vm: false, hostTerminal: false });
	expect(store.promptSettings("c-1")).toEqual({ code: "off", vm: false, hostTerminal: false });
	expect(store.promptSettings("c-2")).toBeUndefined();
});

test("deleteWorkspace removes the row, what hangs off it and the folder, and tells subscribers the owner", () => {
	const { store } = makeStore();
	const ws = fillWorkspace(store);
	const mine = store.importWorkspace(store.exportWorkspace(ws.id), "u1");
	const dir = store.dirOf(mine.id);
	expect(existsSync(dir)).toBe(true);
	const seen: [string | undefined, string | undefined][] = [];
	store.subscribe((id, owner) => void seen.push([id, owner]));
	store.deleteWorkspace(mine.id, "u1");
	expect(store.workspace(mine.id)).toBeUndefined();
	expect(store.listWorkspaces("u1")).toEqual([]);
	expect(existsSync(dir)).toBe(false);
	expect(seen).toEqual([[mine.id, "u1"]]);
	for (const t of ["subskills", "refs", "widgets", "skill_maps"]) expect((store as any).db.query(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`).get(mine.id)).toEqual({ n: 0 });
	// the other workspace is untouched
	expect(store.workspace(ws.id)).toBeDefined();
	expect(store.listReferences(ws.id).length).toBeGreaterThan(0);
});

test("deleteWorkspace refuses an unknown id and another owner's workspace the same way", () => {
	const { store } = makeStore();
	const ws = store.createWorkspace({ name: "Mine", owner: "u1" });
	expect(() => store.deleteWorkspace("nope", "u1")).toThrow('There is no workspace "nope"');
	expect(() => store.deleteWorkspace(ws.id, "u2")).toThrow(`There is no workspace "${ws.id}"`);
	expect(store.workspace(ws.id)).toBeDefined();
	expect(existsSync(store.dirOf(ws.id))).toBe(true);
	store.deleteWorkspace(ws.id);
	expect(store.workspace(ws.id)).toBeUndefined();
});

test("deleteWorkspace unlinks the plan that made the workspace and tells the plan's subscribers", () => {
	const { store } = makeStore();
	store.savePlan("s1", plan(), "u1");
	const ws = store.createFromPlan("s1");
	expect(store.plan("s1")!.workspaceId).toBe(ws.id);
	const seen: string[] = [];
	store.subscribePlans((sid) => void seen.push(sid));
	store.deleteWorkspace(ws.id, "u1");
	expect(store.plan("s1")!.workspaceId).toBeUndefined();
	expect(seen).toEqual(["s1"]);
});

test("maxReferenceBytes replaces the store's file size cap", () => {
	const home = mkdtempSync(join(tmpdir(), "metalearn-cap-"));
	const over = { name: "big", data: new Uint8Array(MAX_REFERENCE_BYTES + 1) };
	const store = new LearnStore(home, { maxReferenceBytes: Infinity });
	try {
		expect(store.addDraftFile("s1", over).size).toBe(MAX_REFERENCE_BYTES + 1);
		const ws = store.createWorkspace({ name: "W" });
		expect(store.addFile(ws.id, over).size).toBe(MAX_REFERENCE_BYTES + 1);
	} finally {
		store.close();
		rmSync(home, { recursive: true, force: true });
	}
});

test("lobby chats: per owner, oldest first; adding again keeps the row; one viewed chat per owner", () => {
	const { home, store } = makeStore();
	store.addLobbyChat("a");
	store.addLobbyChat("b");
	store.addLobbyChat("x", "alice");
	store.setViewedSession("a");
	store.setViewedSession("x", "alice");
	store.addLobbyChat("a"); // reopened: stays first and viewed
	expect(store.lobbyChats()).toEqual([{ sessionId: "a", viewed: true }, { sessionId: "b", viewed: false }]);
	expect(store.lobbyChats("alice")).toEqual([{ sessionId: "x", viewed: true }]);
	expect(store.lobbyChats("bob")).toEqual([]);
	// another owner's chat can't be viewed, and leaves their rows alone
	store.setViewedSession("x");
	expect(store.lobbyChats().some((c) => c.viewed)).toBe(false);
	expect(store.lobbyChats("alice")[0]!.viewed).toBe(true);
	store.setViewedSession("b");
	store.setViewedSession("a");
	expect(store.lobbyChats().map((c) => c.viewed)).toEqual([true, false]);
	// a course chat: none viewed
	store.setViewedSession("course-chat");
	expect(store.lobbyChats().some((c) => c.viewed)).toBe(false);
	store.removeLobbyChat("a");
	store.close();
	const again = new LearnStore(home);
	stores.push(again);
	expect(again.lobbyChats()).toEqual([{ sessionId: "b", viewed: false }]);
});

test("draft archives: replaced by their files in order, names taken are numbered, notified once", async () => {
	const { home, store } = makeStore();
	store.addDraftFile("s1", { name: "a.md", data: bytes("mine") });
	store.addDraftFile("s1", { name: "Lectures.ZIP", data: makeZip([{ name: "c/10.md", data: "ten", deflate: true }, { name: "c/2.md", data: "two" }, { name: "c/a.md", data: "theirs" }]) });
	const seen: [string, string | undefined][] = [];
	store.subscribePlans((id, owner) => seen.push([id, owner]));
	const files = await store.extractDraftArchive("s1", "Lectures.ZIP", "alice");
	expect(files.map((f) => f.name)).toEqual(["2.md", "10.md", "a (2).md"]);
	expect(store.listDraftFiles("s1").map((f) => f.name)).toEqual(["a.md", "2.md", "10.md", "a (2).md"]);
	expect(readFileSync(join(store.draftDir("s1"), "10.md"), "utf8")).toBe("ten");
	expect(seen).toEqual([["s1", "alice"]]);
	expect(readdirSync(join(home, "drafts"))).toEqual(["s1"]);
});

test("draft archives: any failure keeps the archive and leaves nothing else", async () => {
	const { home, store } = makeStore();
	const zip = makeZip([{ name: "a", data: "x" }, { name: "b", data: "y", crc: 1 }]);
	store.addDraftFile("s1", { name: "bad.zip", data: zip });
	store.addDraftFile("s1", { name: "notes.md", data: bytes("x") });
	await expect(store.extractDraftArchive("s1", "bad.zip")).rejects.toThrow(ValidationError);
	await expect(store.extractDraftArchive("s1", "notes.md")).rejects.toThrow("not a .zip");
	await expect(store.extractDraftArchive("s1", "nope.zip")).rejects.toThrow("no attached file");
	await expect(store.extractDraftArchive("s1", "../s1/bad.zip")).rejects.toThrow("no attached file");
	expect(store.listDraftFiles("s1").map((f) => f.name).toSorted()).toEqual(["bad.zip", "notes.md"]);
	expect(readdirSync(join(home, "drafts"))).toEqual(["s1"]);
});

test("draft archives: the other attached files count toward the limit", async () => {
	const { store } = makeStore();
	const pair = makeZip([{ name: "a", data: "x" }, { name: "b", data: "y" }]);
	store.addDraftFile("s1", { name: "two.zip", data: pair });
	for (let i = 1; i < MAX_REFERENCES; i++) writeFileSync(join(store.draftDir("s1"), `f${i}`), "x");
	await expect(store.extractDraftArchive("s1", "two.zip")).rejects.toThrow("at most 1 more");
	store.removeDraftFile("s1", "f1");
	expect(await store.extractDraftArchive("s1", "two.zip")).toHaveLength(2);
});

test("draft archives: concurrent calls extract once; a course created meanwhile or before leaves nothing to extract", async () => {
	const { home, store } = makeStore();
	const zip = makeZip([{ name: "a", data: "x", deflate: true }, { name: "b", data: "y" }]);
	store.addDraftFile("s1", { name: "l.zip", data: zip });
	const results = await Promise.allSettled([store.extractDraftArchive("s1", "l.zip"), store.extractDraftArchive("s1", "l.zip")]);
	expect(results.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
	expect(store.listDraftFiles("s1").map((f) => f.name)).toEqual(["a", "b"]);

	store.savePlan("s2", { name: "LA", goal: "g", target: 4, topic: "Linear algebra", technical: false, subskills: subs });
	store.addDraftFile("s2", { name: "l.zip", data: zip });
	const running = store.extractDraftArchive("s2", "l.zip");
	const ws = store.createFromPlan("s2");
	await expect(running).rejects.toThrow("no attached file");
	expect(existsSync(store.draftDir("s2"))).toBe(false);
	expect(store.listReferences(ws.id).map((r) => r.name)).toEqual(["l.zip"]);
	await expect(store.extractDraftArchive("s2", "l.zip")).rejects.toThrow("no attached file");
	expect(readdirSync(join(home, "drafts"))).toEqual(["s1"]);
});

/** A file as a chat message saves it: in a folder of its own. */
function sentFile(home: string, name: string, data: string | Uint8Array) {
	const path = join(mkdtempSync(join(home, "sent-")), name);
	writeFileSync(path, data);
	return { name, path };
}

test("chat files: added once per path, again after the draft is removed, never naming a later file", () => {
	const { home, store } = makeStore();
	const file = sentFile(home, "a.md", "sent");
	const seen: [string, string | undefined, number][] = [];
	store.subscribePlans((id, owner) => seen.push([id, owner, store.chatFiles(id).length]));
	store.addChatFile("s1", file, "alice");
	store.addChatFile("s1", file, "alice");
	expect(store.chatFiles("s1")).toEqual([{ path: file.path, status: "attached", name: "a.md" }]);
	expect(store.listDraftFiles("s1").map((f) => f.name)).toEqual(["a.md"]);
	// one broadcast, with the row already there
	expect(seen).toEqual([["s1", "alice", 1]]);
	store.removeDraftFile("s1", "a.md");
	expect(store.chatFiles("s1")).toEqual([]);
	store.addChatFile("s1", file);
	expect(store.listDraftFiles("s1").map((f) => f.name)).toEqual(["a.md"]);
	// moved into a course: still recorded, so a resend adds nothing, and the name is free for another file
	store.savePlan("s1", plan());
	store.createFromPlan("s1");
	store.addChatFile("s1", file);
	expect(store.listDraftFiles("s1")).toEqual([]);
	expect(store.chatFiles("s1")).toEqual([{ path: file.path, status: "consumed" }]);
});

test("chat files: a refusal or an unreadable file is recorded, and tried again", () => {
	const { home, store } = makeStore();
	const empty = sentFile(home, "e.md", "");
	const gone = { name: "g.md", path: join(home, "gone", "g.md") };
	store.addChatFile("s1", empty);
	store.addChatFile("s1", gone);
	expect(store.chatFiles("s1")).toEqual([
		{ path: empty.path, status: "failed", error: "The file is empty." },
		{ path: gone.path, status: "failed", error: expect.stringContaining("could not be attached") },
	]);
	writeFileSync(empty.path, "now");
	store.addChatFile("s1", empty);
	expect(store.chatFiles("s1")).toContainEqual({ path: empty.path, status: "attached", name: "e.md" });
	expect(() => store.addChatFile("no/such", empty)).toThrow();
});

test("reference archives: extracted into the drafts, the reference stays, both count toward the limit", async () => {
	const { store } = makeStore();
	store.savePlan("s1", plan());
	const ws = store.createFromPlan("s1");
	const zip = store.addFile(ws.id, { name: "two.zip", data: makeZip([{ name: "a", data: "x" }, { name: "b", data: "y" }]) });
	const note = store.addFile(ws.id, { name: "n.md", data: bytes("x") });
	await expect(store.extractReferenceArchive("s1", note.id)).rejects.toThrow("not a .zip");
	await expect(store.extractReferenceArchive("s1", 999)).rejects.toThrow("no file reference");
	await expect(store.extractReferenceArchive("other", zip.id)).rejects.toThrow("no file reference");
	mkdir(store.draftDir("s1"), { recursive: true });
	for (let i = 3; i < MAX_REFERENCES; i++) writeFileSync(join(store.draftDir("s1"), `f${i}`), "x");
	await expect(store.extractReferenceArchive("s1", zip.id)).rejects.toThrow("at most 1 more");
	rmSync(store.draftDir("s1"), { recursive: true });
	expect((await store.extractReferenceArchive("s1", zip.id)).map((f) => f.name)).toEqual(["a", "b"]);
	expect(store.listDraftFiles("s1").map((f) => f.name)).toEqual(["a", "b"]);
	expect(store.listReferences(ws.id).map((r) => r.name)).toEqual(["two.zip", "n.md"]);
});
