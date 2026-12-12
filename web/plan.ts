// The course plan card: in a lobby chat the Planner drafts a course plan with the `plan_save` tool and revises it as the
// learner asks; the page shows the latest revision as one card in the chat, with the button that creates the course.
// The card renders from the plan snapshot the server keeps (state.ts `learn.plan`), not from the tool's output.
//
// How the card finds its place (this leans on the same upstream internals as widgets.ts): upstream's transcript keeps
// every tool row in `panes[role].tools` (tool call id -> ToolData: the row's <details>, the call's name, output) and
// puts the rows into its turn boxes. The server redacts the Planner's tool rows: a completed plan_save call has an
// empty input and an output carrying `planMarker(revision)`, and the other tool calls are dropped. So each pane's tools
// are scanned for plan_save rows (`isPlanTool`: the raw `mcp__plan__plan_save` or a prettified "plan save"); all of
// them are hidden (`data-metalearn-plan`, or their container when it holds nothing else), and the card goes after the
// top-level container of the latest completed one (`latestPlanRow`, by marker revision), so an earlier revision leaves
// nothing in the chat. A plan with no row to follow (the transcript was lost) gets its card at the end of the log.
// Scans run after every state change, every store change and every DOM change of a log (live tool events are not
// observable through extend.ts), once per frame, and are idempotent.
//
// Create course asks the server to turn the plan into a workspace (the draft files become its references), then
// switches to its session and starts the placement (enterCreatedWorkspace). It is disabled while the lobby session is
// running a turn (a revision may be streaming), while one of its draft files is still uploading (state.ts
// `draftUploading`: the file would be lost) and while offline. Its progress and errors are kept per lobby session
// (`action`), so they show only on that session's card, and an error goes when a new revision arrives. Once the plan has a workspace the card says so and offers Open course.
// Everything model-written goes in as textContent or through upstream's renderRich; nothing here uses innerHTML.

import { el, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { onState } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import { renderRich } from "@get-ouroboros/ouroboros-web/src/markdown.ts";
import { panes, primaryPane } from "@get-ouroboros/ouroboros-web/src/panes.ts";
import type { ToolData } from "@get-ouroboros/ouroboros-web/src/transcript.ts";
import type { CoursePlan, LearnServerMessage } from "../src/types.ts";
import { groupByBranch, isPlanTool, latestPlanRow, targetLabel, topLevelOf } from "./learn.ts";
import { failure } from "./parts.ts";
import { ask, draftUploading, inLobby, learn, LOBBY_ATTR, openWorkspace, subscribe, viewedSessionBusy } from "./state.ts";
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
let scanning = false;
let queued = false;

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

// --- finding the plan_save rows ---

/** Whether every tool row inside the container is a plan_save row, so the container itself can be hidden. */
function onlyPlanRows(container: HTMLElement, rows: ToolData[]): boolean {
	const inside = rows.filter((d) => container.contains(d.row));
	return inside.length > 0 && inside.every((d) => isPlanTool(d.name));
}

function watch(log: HTMLElement) {
	if (watched.has(log)) return;
	watched.add(log);
	new MutationObserver((records) => {
		if (!inLobby() && !root.isConnected) return;
		// Our own card moving is not an event.
		if (scanning || queued || records.every((r) => [...r.addedNodes, ...r.removedNodes].every((n) => n instanceof HTMLElement && (n === root || n.hasAttribute(LOBBY_ATTR))))) return;
		queued = true;
		requestAnimationFrame(() => {
			queued = false;
			scan();
		});
	}).observe(log, { childList: true, subtree: true });
}

/** Hides the plan_save rows, places the card after the latest completed one, and renders it. Idempotent. */
export function scan() {
	if (scanning || !root) return;
	scanning = true;
	try {
		scanNow();
	} finally {
		scanning = false;
	}
}

function scanNow() {
	for (const pane of Object.values(panes)) if (pane?.log) watch(pane.log);
	if (!inLobby()) {
		root.remove();
		return;
	}
	render();
	if (!learn.plan?.plan) {
		root.remove();
		return;
	}
	const rows: { data: ToolData; all: ToolData[]; top?: HTMLElement; log?: HTMLElement }[] = [];
	for (const pane of Object.values(panes)) {
		if (!pane) continue;
		const all = [...pane.tools.values()];
		for (const data of all) {
			if (!isPlanTool(data.name)) continue;
			let top: HTMLElement | undefined;
			for (const turn of pane.turns.values()) {
				if (!turn.box.contains(data.row)) continue;
				top = topLevelOf<HTMLElement>(data.row, turn.box);
				break;
			}
			// The learner never sees the Planner's plan_save calls, only the card.
			data.row.dataset.metalearnPlan = "";
			if (top && top !== data.row) {
				if (onlyPlanRows(top, all)) top.dataset.metalearnPlan = "";
				else delete top.dataset.metalearnPlan;
			}
			rows.push({ data, all, top, log: pane.log });
		}
	}
	const latest = latestPlanRow(rows.map((r) => r.data));
	const anchor = latest ? rows[latest.index]!.top : undefined;
	if (anchor) {
		if (anchor.nextElementSibling !== root) anchor.after(root);
		return;
	}
	// No row to follow: the end of the primary log.
	const log = primaryPane()?.log;
	if (log && log.lastElementChild !== root) log.append(root);
}

/** Builds the plan card and starts keeping it in the lobby's chat; call once at startup (after initState). */
export function initPlan() {
	root = el("section", s.card);
	root.dataset.metalearnPlanCard = "";
	subscribe(() => scan());
	onState(() => scan());
}
