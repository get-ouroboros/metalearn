import { expect, test } from "bun:test";
import { hasProposal, type LinkedCoursePlan, type PlanCourse, planChanges } from "../src/index.ts";

const skill = (id: string, o: { name?: string; description?: string; branch?: string } = {}) => ({ id, name: id, description: `about ${id}`, ...o });
const course: PlanCourse = { id: "x", name: "Algebra", goal: "pass", target: 4, phase: "learning", technical: false, topic: "algebra", referenceCount: 1, subskills: [{ ...skill("a"), level: 3 }, { ...skill("b"), level: 1 }, { ...skill("c"), level: 0 }] };
const plan: LinkedCoursePlan = { sessionId: "p", name: "Algebra", goal: "pass", target: 4, topic: "algebra", technical: false, subskills: [skill("a"), skill("b"), skill("c")], revision: 2, workspaceId: "x", appliedRevision: 1, updatedAt: "" };

test("planChanges: a mirroring plan changes nothing", () => {
	expect(planChanges(course, plan)).toEqual({ added: [], dropped: [], changed: [], reordered: false, name: false, goal: false, target: false, technical: false, topic: false });
});
test("planChanges: added, dropped and changed subskills and the course's fields", () => {
	const c = planChanges(course, { ...plan, name: "Linear algebra", goal: "g", target: 5, topic: "t", technical: true, subskills: [skill("a", { branch: "B" }), skill("c", { description: "new" }), skill("d")] });
	expect(c.added).toEqual(["d"]);
	expect(c.dropped.map((s) => [s.id, s.level])).toEqual([["b", 1]]);
	expect(c.changed).toEqual(["a", "c"]);
	expect(c.reordered).toBe(false);
	expect([c.name, c.goal, c.target, c.technical, c.topic]).toEqual([true, true, true, true, true]);
});
test("planChanges: order, and a course without a skill map", () => {
	expect(planChanges(course, { ...plan, subskills: [skill("b"), skill("a"), skill("c")] }).reordered).toBe(true);
	const empty = planChanges({ ...course, topic: undefined, subskills: [] }, plan);
	expect(empty.added).toEqual(["a", "b", "c"]);
	expect(empty.topic).toBe(false);
});
test("hasProposal: only a newer revision of an existing course", () => {
	expect(hasProposal(plan)).toBe(true);
	expect(hasProposal({ ...plan, appliedRevision: 2 })).toBe(false);
	expect(hasProposal({ ...plan, workspaceId: undefined, appliedRevision: undefined })).toBe(false);
});
