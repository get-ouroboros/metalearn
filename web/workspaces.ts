// The Workspaces panel: every learning workspace (open one, see where it stands) and the form that creates a new one.
// It opens by itself, with the form focused, when there are no workspaces yet or the session is the lobby (the
// workspaces root itself), since neither has anything to learn in.

import { el, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { addPanel, type Panel, switchSession } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import type { Level, LearnServerMessage, WorkspaceSummary } from "../src/types.ts";
import { DEFAULT_TARGET } from "../src/types.ts";
import { excerpt, timeAgo } from "./learn.ts";
import { BOOK_ICON, failure, field, input, phaseBadge, progressBar, textarea } from "./parts.ts";
import { ask, inLobby, learn, subscribe } from "./state.ts";
import { openWorkspacePanelOnArrival } from "./workspace.ts";
import s from "./workspace.module.css";

type Opened = LearnServerMessage & { type: "learn.opened" };

let panel: Panel;
let list: HTMLUListElement;
let empty: HTMLElement;
let create: HTMLDetailsElement;
let nameInput: HTMLInputElement;
let creating = false;
/** Whether the panel already opened by itself for "no workspaces"; the lobby opens it on every arrival there. */
let openedForNone = false;
let wasLobby: boolean | undefined;
let shownSignature = "";

/** Opens the workspace's session (its live or latest one, else a new one) and switches the page to it. */
async function openWorkspace(w: WorkspaceSummary, button: HTMLButtonElement) {
	button.disabled = true;
	try {
		const r = await ask<Opened>({ type: "learn.open", workspaceId: w.id });
		switchSession(r.sessionId);
		panel.close();
	} catch (e) {
		failure(e);
	} finally {
		button.disabled = false;
	}
}

function workspaceItem(w: WorkspaceSummary): HTMLLIElement {
	const li = el("li", s.ws);
	const current = w.id === learn.currentId;
	if (current) li.dataset.current = "";
	const top = li.appendChild(el("div", s.row));
	top.append(el("h3", s.wsName, w.name), phaseBadge(w.phase), el("span", s.spacer));
	if (current) {
		const tag = top.appendChild(el("span", s.current, "Current"));
		li.setAttribute("aria-current", "true");
		tag.title = "This chat is in this workspace";
	} else {
		const open = top.appendChild(el("button", ui.primary, "Open"));
		open.type = "button";
		open.setAttribute("aria-label", `Open ${w.name}`);
		open.addEventListener("click", () => void openWorkspace(w, open));
	}
	if (w.goal) li.append(el("p", s.goal, excerpt(w.goal)));
	li.append(progressBar(w.progress, `${w.name} progress`));
	const refs = `${w.referenceCount} ${w.referenceCount === 1 ? "reference" : "references"}`;
	li.append(el("p", s.meta, `${Math.round(w.progress * 100)}% · ${refs} · updated ${timeAgo(w.updatedAt)}`));
	return li;
}

function renderList() {
	const sig = JSON.stringify([learn.workspaces, learn.currentId]);
	if (sig === shownSignature) return;
	shownSignature = sig;
	list.replaceChildren(...learn.workspaces.map(workspaceItem));
	empty.hidden = learn.workspaces.length > 0 || !learn.listed;
}

function buildForm(): HTMLDetailsElement {
	const details = el("details", s.disclosure);
	details.append(el("summary", null, "New workspace"));
	const form = details.appendChild(el("form", s.form));
	form.noValidate = true;
	nameInput = input();
	nameInput.autocomplete = "off";
	nameInput.required = true;
	nameInput.maxLength = 80;
	nameInput.placeholder = "Linear algebra";
	const goal = textarea(4);
	goal.placeholder = "For example: I want to read machine learning papers, so I need the maths behind them.";
	const target = el("fieldset", s.group);
	target.append(el("legend", s.legend, "How far do you want to go?"));
	const radios: [Level, string][] = [
		[4, "Independent (4/5): do it on my own"],
		[5, "Full mastery (5/5): teach it, handle edge cases"],
	];
	for (const [level, label] of radios) {
		const l = target.appendChild(el("label", s.radio));
		const r = l.appendChild(el("input"));
		r.type = "radio";
		r.name = "learn-target";
		r.value = String(level);
		r.checked = level === DEFAULT_TARGET;
		l.append(document.createTextNode(label));
	}
	const error = el("p", s.error);
	error.setAttribute("role", "alert");
	const submit = el("button", `${ui.primary} ${s.primary}`, "Create workspace");
	submit.type = "submit";
	form.append(field("Name", nameInput), field("What do you want to learn, and why?", goal, true), target, error, submit);
	form.addEventListener("submit", (e) => {
		e.preventDefault();
		const name = nameInput.value.trim();
		if (!name) {
			error.textContent = "Give the workspace a name.";
			nameInput.focus();
			return;
		}
		if (creating) return;
		creating = true;
		submit.disabled = true;
		error.textContent = "";
		const chosen = form.querySelector<HTMLInputElement>('input[name="learn-target"]:checked');
		const level = (chosen?.value === "5" ? 5 : DEFAULT_TARGET) as Level;
		ask<Opened>({ type: "learn.create", name, goal: goal.value.trim() || undefined, target: level })
			.then((r) => {
				form.reset();
				openWorkspacePanelOnArrival(r.workspaceId);
				switchSession(r.sessionId);
				panel.close();
			})
			.catch((err) => (error.textContent = failure(err)))
			.finally(() => {
				creating = false;
				submit.disabled = false;
			});
	});
	return details;
}

/** Registers the panel and its auto-open; call once at startup. */
export function initWorkspaces() {
	panel = addPanel({ id: "workspaces", label: "Workspaces", title: "Your learning workspaces", icon: BOOK_ICON, mode: "overlay" });
	const body = panel.body;
	const section = body.appendChild(el("div", s.tabPanel));
	empty = section.appendChild(el("p", s.empty, "No workspaces yet. Create one to start learning."));
	empty.hidden = true;
	list = section.appendChild(el("ul", s.list));
	create = buildForm();
	section.append(create);

	subscribe(() => {
		renderList();
		if (!learn.listed || !learn.cwd) return;
		const lobby = inLobby();
		const none = learn.workspaces.length === 0;
		const enteredLobby = lobby && wasLobby !== true;
		wasLobby = lobby;
		const forNone = none && !openedForNone;
		if (!forNone && !enteredLobby) return;
		if (forNone) openedForNone = true;
		create.open = true;
		if (!panel.isOpen) panel.open();
		nameInput.focus();
	});
}
