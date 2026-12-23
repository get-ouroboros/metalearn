// A course plan against the course it belongs to: whether a revision is proposed, and what it would change. Shared by the
// page's plan card, the Planner's tools and the store, so they agree.

import type { CoursePlan, PlanCourse } from "./types.ts";

/** What a plan would change in its course. Kept subskills (by id) keep their levels. */
export interface PlanChanges {
	/** The plan's subskills the course doesn't have, by id. */
	added: string[];
	/** The course's subskills the plan leaves out, in the course's order: their progress is lost. */
	dropped: PlanCourse["subskills"];
	/** Kept subskills whose name, description or branch differ, by id. */
	changed: string[];
	/** Whether the kept subskills are taught in another order. */
	reordered: boolean;
	name: boolean;
	goal: boolean;
	target: boolean;
	technical: boolean;
	/** False for a course without a skill map, which has no topic to change. */
	topic: boolean;
}

export function planChanges(course: PlanCourse, plan: CoursePlan): PlanChanges {
	const before = new Map(course.subskills.map((s) => [s.id, s]));
	const after = new Set(plan.subskills.map((s) => s.id));
	const kept = plan.subskills.filter((s) => before.has(s.id));
	const keptBefore = course.subskills.filter((s) => after.has(s.id));
	return {
		added: plan.subskills.filter((s) => !before.has(s.id)).map((s) => s.id),
		dropped: course.subskills.filter((s) => !after.has(s.id)),
		changed: kept
			.filter((s) => {
				const old = before.get(s.id)!;
				return s.name !== old.name || s.description !== old.description || (s.branch ?? "") !== (old.branch ?? "");
			})
			.map((s) => s.id),
		reordered: kept.some((s, i) => s.id !== keptBefore[i]?.id),
		name: plan.name !== course.name,
		goal: plan.goal !== course.goal,
		target: plan.target !== course.target,
		technical: plan.technical !== course.technical,
		topic: course.topic !== undefined && plan.topic !== course.topic,
	};
}

/** Whether the course exists and has not taken over the plan's latest revision. */
export const hasProposal = (plan: CoursePlan): boolean => plan.workspaceId !== undefined && plan.revision > plan.appliedRevision;
