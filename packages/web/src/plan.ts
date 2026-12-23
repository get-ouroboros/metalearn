// The course plan card: in a lobby chat the Planner drafts a course plan with the `plan_save` tool and revises it as the
// learner asks; the page shows the latest revision as one card in the chat, with the button that creates the course.
// The card renders from the plan snapshot the server keeps (state.ts `learn.plan`), not from the tool's output.
//
// How the card finds its place: upstream's `setToolRenderer` replaces the Planner's plan_save row with whatever the
// renderer returns. The server redacts the Planner's tool rows (packages/core/src/redact.ts): only a completed plan_save call gets
// through, with an empty input and an output carrying `planMarker(revision)`. The renderer (registered for the raw
// `mcp__plan__plan_save`) returns an empty per-call slot element for a completed call (nothing for the others). The
// card is one element shared by every revision, and `sync` keeps it in the last slot of the primary log, so the latest
// revision's row is where it stands and an earlier one leaves nothing in the chat. A slot is not in the log yet when
// the renderer returns it, so the renderer schedules a sync; a childList observer on the primary log re-syncs after
// every rebuild and rewind that leaves the card unattached (a rewind may remove the turn holding the card). Live and replayed calls go the
// same way; the card renders from the plan snapshot (`learn.plan`), which may arrive after the replay, so it is only
// filled and shown once there is one. With no slot to stand in (the transcript was lost) the card is the primary pane's foot
// (setPaneFoot), so later messages go above it.
//
// Create course asks the server to turn the plan into a workspace (the draft files become its references), then
// switches to its session and starts the placement (enterCreatedWorkspace). The chat then stays the course's planner
// (the plan has a workspaceId). With nothing pending the card shows the course's plan and Open course. A proposed
// revision (hasProposal) is marked against the course as it is now (`learn.plan.course`, planChanges): new and changed
// subskills, the dropped ones and the course's other changes, with Update course. Attached files alone get Add to
// course. Both send learn.updateFromPlan; the card stays in the chat and re-renders from the pushed snapshot.
//
// The buttons are disabled while the lobby session is running a turn (a revision may be streaming), while one of its
// draft files is still uploading (state.ts `draftUploading`: the file would be lost) and while offline. Their progress
// and errors are kept per lobby session (`actions`), so they show only on that session's card, and go when a new
// revision arrives. Everything model-written goes in as textContent or through upstream's renderRich; nothing here uses
// innerHTML.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { el, renderRich, ui } from "@get-ouroboros/ouroboros-web/ui";
import { primaryPane, setToolRenderer, type ToolCallInfo } from "@get-ouroboros/ouroboros-web/extend";
import { hideFoot, showFoot } from "./foot.ts";
import type { CoursePlan, LearnServerMessage, PlanChanges, PlanCourse, PlanSnapshot } from "@get-ouroboros/metalearn-protocol";
import { hasProposal, planChanges } from "@get-ouroboros/metalearn-protocol";
import { ask, draftUploading, groupByBranch, inLobby, learn, openWorkspace, subscribe, targetLabel, viewedSessionBusy } from "@get-ouroboros/metalearn-client";
import { failure } from "./parts.ts";
import { enterCreatedWorkspace } from "./workspace.ts";
import s from "./plan.module.css";

type Opened = LearnServerMessage & { type: "learn.opened" };

let root: HTMLElement;
/** What the card was last rendered from, so an unchanged one is left alone. */
let shown = "";
/** What the card's button is doing or last did in one lobby session, for the plan revision it was pressed on. */
type Action = { revision: number } & ({ kind: "working" } | { kind: "error"; message: string } | { kind: "updated" });
/** By lobby session: other sessions' cards are not affected. */
const actions = new Map<string, Action>();

let queued = false;
/** The Planner's plan_save tool (upstream passes MCP names raw). */
const PLAN_TOOL_NAME = "mcp__plan__plan_save";

// --- the card ---

function markdown(cls: string, text: string): HTMLElement {
	const d = el("div", cls);
	renderRich(d, text, { runnable: false });
	return d;
}

function subskillList(plan: CoursePlan, changes: PlanChanges | undefined): HTMLElement {
	const box = el("div", s.skills);
	let n = 0;
	for (const group of groupByBranch(plan.subskills)) {
		if (group.branch) box.append(el("h4", s.branch, group.branch));
		const ol = box.appendChild(el("ol", s.list));
		for (const sub of group.items) {
			const li = ol.appendChild(el("li", s.skill));
			li.append(el("span", s.num, String(++n)));
			const text = li.appendChild(el("div", s.skillText));
			const name = text.appendChild(el("span", s.skillName, sub.name));
			const mark = changes?.added.includes(sub.id) ? "New" : changes?.changed.includes(sub.id) ? "Changed" : undefined;
			if (mark) name.append(" ", el("span", s.chip, mark));
			if (sub.description) text.append(el("span", s.skillDesc, sub.description));
		}
	}
	return box;
}

/** What a proposed revision changes besides the marked subskills, one line each. */
function changeLines(course: PlanCourse, plan: CoursePlan, changes: PlanChanges): string[] {
	const lines: string[] = [];
	if (changes.name) lines.push(`Name: "${course.name}" becomes "${plan.name}".`);
	if (changes.goal) lines.push("The goal changes.");
	if (changes.target) lines.push(`Target: ${targetLabel(course.target)} becomes ${targetLabel(plan.target)}.`);
	if (changes.topic) lines.push(`Topic: "${course.topic}" becomes "${plan.topic}".`);
	if (changes.technical) lines.push(plan.technical ? "Becomes technical preparation, with terminal exercises." : "No longer technical preparation.");
	if (changes.reordered) lines.push("The subskills are taught in another order.");
	return lines;
}

function proposal(course: PlanCourse, plan: CoursePlan, changes: PlanChanges): HTMLElement {
	const box = el("div", s.changes);
	box.append(el("h4", s.h, "Proposed changes"));
	const lines = changeLines(course, plan, changes);
	const marked = changes.added.length + changes.changed.length;
	if (marked) lines.push("New and changed subskills are marked in the skill map.");
	if (!lines.length && !changes.dropped.length) lines.push("The name, goal and skill map stay as they are.");
	for (const line of lines) box.append(el("p", s.change, line));
	if (changes.dropped.length) {
		box.append(el("h4", s.h, "Dropped"));
		const ul = box.appendChild(el("ul", s.list));
		for (const sub of changes.dropped) {
			const li = ul.appendChild(el("li", `${s.skill} ${s.dropped}`));
			li.append(el("span", s.skillName, sub.name), el("span", s.level, `level ${sub.level}/5`));
		}
		box.append(el("p", s.muted, "Their progress is lost."));
	}
	if (course.subskills.length > changes.dropped.length) box.append(el("p", s.muted, "Subskills that stay keep their levels."));
	return box;
}

/** Runs the card's button: busy meanwhile, then what `work` leaves it as, or the failure. */
async function run(plan: CoursePlan, work: () => Promise<"updated" | void>) {
	const { sessionId, revision } = plan;
	actions.set(sessionId, { kind: "working", revision });
	render(true);
	try {
		if (await work()) actions.set(sessionId, { kind: "updated", revision });
		else actions.delete(sessionId);
	} catch (e) {
		actions.set(sessionId, { kind: "error", revision, message: failure(e) });
	}
	render(true);
}

const createCourse = (plan: CoursePlan) =>
	run(plan, async () => {
		const r = await ask<Opened>({ type: "learn.createFromPlan", sessionId: plan.sessionId });
		// The files are already on the server: nothing to upload.
		enterCreatedWorkspace(r.workspaceId, r.sessionId);
	});

const updateCourse = (plan: CoursePlan) =>
	run(plan, async () => {
		// Unpacking and copying large attachments takes a while.
		await ask({ type: "learn.updateFromPlan", sessionId: plan.sessionId }, { timeoutMs: 180_000 });
		return "updated";
	});

async function openCourse(button: HTMLButtonElement, workspaceId: string) {
	button.disabled = true;
	try {
		await openWorkspace(workspaceId);
	} catch (e) {
		failure(e);
	} finally {
		button.disabled = false;
	}
}

function openButton(cls: string, workspaceId: string): HTMLButtonElement {
	const open = el("button", cls, "Open course");
	open.type = "button";
	open.addEventListener("click", () => void openCourse(open, workspaceId));
	return open;
}

/** The button that creates or updates the course, held back while that could lose something. */
function applyButton(plan: CoursePlan, label: string, working: string, busy: boolean, current: Action | undefined, apply: (plan: CoursePlan) => void): HTMLButtonElement {
	const active = current?.kind === "working";
	const uploading = draftUploading(plan.sessionId) > 0;
	const b = el("button", `${ui.primary} ${s.primary}`, active ? working : uploading ? "Uploading files…" : label);
	b.type = "button";
	b.disabled = active || busy || uploading || !learn.online;
	if (!active && busy) b.title = "The Planner is still working.";
	else if (!active && !learn.online) b.title = "Not connected.";
	b.addEventListener("click", () => apply(plan));
	return b;
}

function errorLine(current: Action | undefined): HTMLElement {
	const err = el("p", s.error, current?.kind === "error" ? current.message : "");
	err.setAttribute("role", "alert");
	return err;
}

function build(plan: CoursePlan, snap: PlanSnapshot, busy: boolean, current: Action | undefined): HTMLElement[] {
	const out: HTMLElement[] = [];
	const files = snap.files.length;
	const proposed = hasProposal(plan);
	const changes = proposed && snap.course ? planChanges(snap.course, plan) : undefined;
	const head = el("div", s.head);
	head.append(el("h3", s.title, plan.name), el("span", s.chip, `Revision ${plan.revision}`));
	out.push(head);
	const meta = el("div", s.meta);
	meta.append(el("span", s.badge, targetLabel(plan.target)));
	if (plan.topic) meta.append(el("span", s.badge, plan.topic));
	if (plan.technical) meta.append(el("span", s.badge, "Technical"));
	out.push(meta);
	if (snap.course && changes) out.push(proposal(snap.course, plan, changes));
	if (plan.goal) out.push(el("p", s.goal, plan.goal));
	// A course without a skill map mirrors as no subskills.
	if (plan.subskills.length) out.push(el("h4", s.h, `Skill map (${plan.subskills.length})`), subskillList(plan, changes));
	if (plan.notes) out.push(markdown(s.notes, plan.notes));
	if (files > 0) {
		const what = plan.workspaceId ? `${files === 1 ? "becomes a reference" : "become references"} of the course` : `${files === 1 ? "becomes" : "become"} the course's references`;
		out.push(el("p", s.muted, `${files} attached ${files === 1 ? "file" : "files"}, which ${what}.`));
	}

	const row = el("div", s.actions);
	if (plan.workspaceId === undefined) {
		row.append(applyButton(plan, "Create course", "Creating…", busy, current, createCourse));
		out.push(row, errorLine(current), el("p", s.muted, "Ask for changes in the chat; the card shows the latest revision."));
	} else if (proposed || files > 0) {
		row.append(applyButton(plan, proposed ? "Update course" : "Add to course", proposed ? "Updating…" : "Adding…", busy, current, updateCourse), openButton(`${ui.ghost} ${s.secondary}`, plan.workspaceId));
		out.push(row, errorLine(current));
	} else {
		row.append(el("span", s.created, plan.appliedRevision > 1 ? "Course up to date" : "Course created"), openButton(`${ui.primary} ${s.primary}`, plan.workspaceId));
		out.push(row);
		if (current?.kind === "updated") {
			const done = el("p", s.muted, "Course updated. The tutor takes the changes into account from its next turn.");
			done.setAttribute("role", "status");
			out.push(done);
		}
		out.push(el("p", s.muted, "Ask for changes in the chat, or attach new material above."));
	}
	return out;
}

function render(force = false) {
	const snap = learn.plan;
	const plan = snap?.plan;
	if (!plan) {
		shown = "";
		root.replaceChildren();
		return;
	}
	// An error or a confirmation belongs to the revision the button was pressed on.
	if (actions.get(plan.sessionId) && actions.get(plan.sessionId)!.revision !== plan.revision && actions.get(plan.sessionId)!.kind !== "working") actions.delete(plan.sessionId);
	const current = actions.get(plan.sessionId);
	const busy = viewedSessionBusy();
	const uploading = draftUploading(plan.sessionId);
	const sig = JSON.stringify([plan, snap.course, snap.files.length, busy, current, uploading, learn.online]);
	if (sig === shown && !force) return;
	shown = sig;
	root.replaceChildren(...build(plan, snap, busy, current));
	root.setAttribute("aria-label", `Course plan: ${plan.name}`);
}

// --- placing the card ---

/** The tool renderer: a completed plan_save call gets a slot the card is moved into; the other calls show nothing. */
function renderPlanCall(call: ToolCallInfo): HTMLElement | undefined {
	if (call.status !== "completed") return undefined;
	// The slot is not in the log when returned: sync once it is. Upstream calls again only when the call changed, and
	// a new slot then replaces the old one in place.
	schedule();
	return el("div", s.slot);
}

/** A call's element was dropped: the card may have gone with it. A replay may render the call again, so wait a frame then. */
function slotRemoved(call: ToolCallInfo) {
	if (call.replay) schedule();
	else sync();
}

function schedule() {
	if (queued) return;
	queued = true;
	requestAnimationFrame(() => {
		queued = false;
		sync();
	});
}

/** The role whose log holds the card as its foot, to clear it when the card moves into a slot or goes. */
let footRole: Role | undefined;

function setFoot(role: Role | undefined) {
	if (footRole === role) return;
	if (footRole) hideFoot(footRole, root);
	footRole = role;
	if (role) showFoot(role, root);
}

/**
 * Shows the card only in a lobby chat with a plan: in the last plan_save slot of the primary log, else as the log's
 * foot (upstream keeps it last through replays, rewinds and new messages).
 */
function sync() {
	const show = inLobby() && learn.canAuthor && !!learn.plan?.plan;
	render();
	const pane = primaryPane();
	if (!show || !pane) {
		setFoot(undefined);
		root.remove();
		return;
	}
	const slot = Array.from(pane.log.querySelectorAll<HTMLElement>(`.${s.slot}`)).at(-1);
	if (slot) {
		setFoot(undefined);
		if (root.parentElement !== slot) slot.append(root);
	} else setFoot(pane.role);
}

/** Builds the plan card and starts keeping it in the lobby's chat; call once at startup (after initState). */
export function initPlan() {
	root = el("section", s.card);
	root.dataset.metalearnPlanCard = "";
	setToolRenderer(PLAN_TOOL_NAME, renderPlanCall, { removed: slotRemoved });
	subscribe(sync);
}
