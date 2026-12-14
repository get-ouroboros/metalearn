import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEMOS, LearnStore, demoExercise, isDemo } from "../src/index.ts";

const dirs: string[] = [];
const stores: LearnStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function learning() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-demos-")));
	dirs.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	const ws = store.createWorkspace({ name: "Demo course", goal: "g" });
	const id = ws.id;
	store.setPhase(id, "placement", "learner");
	store.saveSkillMap(id, { topic: "t", technical: true, subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
	const exam = store.showWidget(id, {
		payload: { kind: "exam", purpose: "placement", title: "P", questions: ["q1", "q2", "q3"].map((q) => ({ id: q, prompt: "p", format: "short_answer" as const, subskillIds: ["a", "b"] })) },
		answerKey: { q1: "x", q2: "x", q3: "x" },
	});
	store.submitWidget(id, exam.id, { q1: "x", q2: "x", q3: "x" });
	store.gradeWidget(id, exam.id, { grades: ["q1", "q2", "q3"].map((questionId) => ({ questionId, verdict: "correct" as const, feedback: "ok" })) });
	store.setPhase(id, "learning", "tutor");
	return { store, id };
}

test("every demo is a vm terminal exercise the store accepts", () => {
	const { store, id } = learning();
	for (const demo of DEMOS) {
		const { payload, answerKey } = demoExercise(demo, ["a"]);
		expect(payload.title).toStartWith("Demo: ");
		expect(payload.environment).toBe("vm");
		const w = store.showWidget(id, { payload, answerKey });
		expect(w.status).toBe("open");
		expect(store.answerKey(id, w.id)).toEqual(answerKey);
	}
});

test("the demos' features and nodes", () => {
	expect(demoExercise("git", ["a"]).payload).toMatchObject({ vmFeatures: ["git"] });
	expect(demoExercise("git", ["a"]).payload.vmNodes).toBeUndefined();
	expect(demoExercise("k3s", ["a"]).payload).toMatchObject({ vmFeatures: ["k3s"] });
	expect(demoExercise("cluster", ["a"]).payload).toMatchObject({ vmFeatures: ["k3s"], vmNodes: ["control", "worker"] });
	expect(demoExercise("cluster", ["a"]).payload.verify).toStartWith('[ "$ML_NODE" = control ] || exit 0');
});

test("isDemo", () => {
	expect(isDemo("k3s")).toBe(true);
	expect(isDemo("nope")).toBe(false);
	expect(isDemo(undefined)).toBe(false);
});
