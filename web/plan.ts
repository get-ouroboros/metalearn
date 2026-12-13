// The course plan card: in a lobby chat the Planner drafts a course plan with the `plan_save` tool and revises it as the
// learner asks; the page shows the latest revision as one card in the chat, with the button that creates the course.
// The card renders from the plan snapshot the server keeps (state.ts `learn.plan`), not from the tool's output.
//
// How the card finds its place: upstream's `setToolRenderer` replaces the Planner's plan_save row with whatever the
// renderer returns. The server redacts the Planner's tool rows (src/redact.ts): only a completed plan_save call gets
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
// switches to its session and starts the placement (enterCreatedWorkspace). It is disabled while the lobby session is
// running a turn (a revision may be streaming), while one of its draft files is still uploading (state.ts
// `draftUploading`: the file would be lost) and while offline. Its progress and errors are kept per lobby session
// (`action`), so they show only on that session's card, and an error goes when a new revision arrives. Once the plan has a workspace the card says so and offers Open course.
// Everything model-written goes in as textContent or through upstream's renderRich; nothing here uses innerHTML.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { el, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { setToolRenderer, type ToolCallInfo } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import { renderRich } from "@get-ouroboros/ouroboros-web/src/markdown.ts";
import { primaryPane } from "@get-ouroboros/ouroboros-web/src/panes.ts";
import type { CoursePlan, LearnServerMessage } from "../src/types.ts";
import { claimFoot, releaseFoot } from "./foot.ts";
import { groupByBranch, targetLabel } from "./learn.ts";
import { failure } from "./parts.ts";
import { ask, draftUploading, inLobby, learn, openWorkspace, subscribe, viewedSessionBusy } from "./state.ts";
import { enterCreatedWorkspace } from "./workspace.ts";
import s from "./plan.module.css";

type Opened = LearnServerMessage & { type: "learn.opened" };

let root: HTMLElement;
/** What the card was last rendered from, so an unchanged one is left alone. */
let shown = "";
/** What Create course is doing, for one lobby session: other sessions' cards are not affected. */
type Action = { kind: "idle" } | { kind: "creating"; sessionId: string } | { kind: "error"; sessionId: string; message: string };
let action: Action = { kind: "idle" };
/** The session and revision of the card last rendered, to clear an error when a new revision arrives. */
let lastRevision: { sessionId: string; revision: number } | undefined;

const watched = new WeakSet<HTMLElement>();
let queued = false;
/** The Planner's plan_save tool (upstream passes MCP names raw). */
const PLAN_TOOL_NAME = "mcp__plan__plan_save";

// --- the card ---

function markdown(cls: string, text: string): HTMLElement {
	const d = el("div", cls);
	renderRich(d, text, { runnable: false });
	return d;
}

function subskillList(plan: CoursePlan): HTMLElement {
	const box = el("div", s.skills);
	let n = 0;
	for (const group of groupByBranch(plan.subskills)) {
		if (group.branch) box.append(el("h4", s.branch, group.branch));
		const ol = box.appendChild(el("ol", s.list));
		for (const sub of group.items) {
			const li = ol.appendChild(el("li", s.skill));
			li.append(el("span", s.num, String(++n)));
			const text = li.appendChild(el("div", s.skillText));
			text.append(el("span", s.skillName, sub.name));
			if (sub.description) text.append(el("span", s.skillDesc, sub.description));
		}
	}
	return box;
}

async function createCourse(sessionId: string) {
	action = { kind: "creating", sessionId };
	render(true);
	try {
		const r = await ask<Opened>({ type: "learn.createFromPlan", sessionId });
		// The files are already on the server: nothing to upload.
		enterCreatedWorkspace(r.workspaceId, r.sessionId);
	} catch (e) {
		action = { kind: "error", sessionId, message: failure(e) };
		render(true);
		return;
	}
	action = { kind: "idle" };
	render(true);
}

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

function build(plan: CoursePlan, files: number, busy: boolean, current: Action): HTMLElement[] {
	const out: HTMLElement[] = [];
	const head = el("div", s.head);
	head.append(el("h3", s.title, plan.name), el("span", s.chip, `Revision ${plan.revision}`));
	out.push(head);
	const meta = el("div", s.meta);
	meta.append(el("span", s.badge, targetLabel(plan.target)), el("span", s.badge, plan.topic));
	if (plan.technical) meta.append(el("span", s.badge, "Technical"));
	out.push(meta);
	if (plan.goal) out.push(el("p", s.goal, plan.goal));
	out.push(el("h4", s.h, `Skill map (${plan.subskills.length})`), subskillList(plan));
	if (plan.notes) out.push(markdown(s.notes, plan.notes));
	if (files > 0) out.push(el("p", s.muted, `${files} attached ${files === 1 ? "file" : "files"}, which become the course's references.`));

	const actions = el("div", s.actions);
	if (plan.workspaceId) {
		actions.append(el("span", s.created, "Course created"));
		const open = actions.appendChild(el("button", `${ui.primary} ${s.primary}`, "Open course"));
		open.type = "button";
		const id = plan.workspaceId;
		open.addEventListener("click", () => void openCourse(open, id));
		out.push(actions);
		return out;
	}
	const sessionId = plan.sessionId;
	const creating = current.kind === "creating";
	const uploading = draftUploading(sessionId) > 0;
	const create = actions.appendChild(el("button", `${ui.primary} ${s.primary}`, creating ? "Creating…" : uploading ? "Uploading files…" : "Create course"));
	create.type = "button";
	create.disabled = creating || busy || uploading || !learn.online;
	if (!creating && busy) create.title = "The Planner is still working.";
	else if (!creating && !learn.online) create.title = "Not connected.";
	create.addEventListener("click", () => void createCourse(sessionId));
	out.push(actions);
	const err = el("p", s.error, current.kind === "error" ? current.message : "");
	err.setAttribute("role", "alert");
	out.push(err, el("p", s.muted, "Ask for changes in the chat; the card shows the latest revision."));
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
	// An error belongs to the revision it was shown for.
	if (lastRevision && (lastRevision.sessionId !== plan.sessionId || lastRevision.revision !== plan.revision) && action.kind === "error") action = { kind: "idle" };
	lastRevision = { sessionId: plan.sessionId, revision: plan.revision };
	const mine = "sessionId" in action && action.sessionId === plan.sessionId ? action : ({ kind: "idle" } as Action);
	const busy = viewedSessionBusy();
	const uploading = draftUploading(plan.sessionId);
	const sig = JSON.stringify([plan, snap.files.length, busy, mine, uploading, learn.online]);
	if (sig === shown && !force) return;
	shown = sig;
	root.replaceChildren(...build(plan, snap.files.length, busy, mine));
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
	if (footRole && footRole !== role) releaseFoot(footRole, root);
	footRole = role;
	if (role) claimFoot(role, root);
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
	const log = pane.log;
	if (!watched.has(log)) {
		watched.add(log);
		// Upstream has no callback for a slot removed by a rewind or clear, which takes the card with it.
		new MutationObserver(() => {
			if (!root.isConnected) schedule();
		}).observe(log, { childList: true });
	}
	const slot = Array.from(log.querySelectorAll<HTMLElement>(`.${s.slot}`)).at(-1);
	if (slot) {
		setFoot(undefined);
		if (root.parentElement !== slot) slot.append(root);
	} else setFoot(pane.role);
}

/** Builds the plan card and starts keeping it in the lobby's chat; call once at startup (after initState). */
export function initPlan() {
	root = el("section", s.card);
	root.dataset.metalearnPlanCard = "";
	setToolRenderer(PLAN_TOOL_NAME, renderPlanCall);
	subscribe(sync);
}
