// The lobby card: a session in the workspaces root itself (the lobby) has nothing to learn in, so the chat shows a
// card above its transcript with the form that creates a workspace (name, goal, attachments, target) and the list of
// existing workspaces to open. The card is built once, so a half-typed form survives re-renders; only the list is
// refreshed. Creating switches to the new workspace's chat, uploads the attachments as references (progress in its
// References tab) and starts the placement quiz by itself; the Workspace panel stays closed.
//
// The pane's log is rebuilt by upstream on every session switch and replay, so a MutationObserver puts the card back
// as the log's first child while the session is the lobby, and takes it out otherwise. Entering the lobby scrolls the
// log to its top, so a tall card is not scrolled out of sight by the pane's stick-to-bottom.

import { el, icon, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import type { Level, LearnServerMessage, WorkspaceSummary } from "../src/types.ts";
import { DEFAULT_TARGET } from "../src/types.ts";
import { chooseAttachments, excerpt, formatSize, timeAgo } from "./learn.ts";
import { failure, field, fileDropZone, input, phaseBadge, progressBar, textarea } from "./parts.ts";
import { ask, inLobby, learn, openSession, subscribe } from "./state.ts";
import { enterCreatedWorkspace } from "./workspace.ts";
import { primaryPane } from "@get-ouroboros/ouroboros-web/src/panes.ts";
import s from "./workspace.module.css";

type Opened = LearnServerMessage & { type: "learn.opened" };

let card: HTMLElement;
let list: HTMLUListElement;
let section: HTMLElement;
let nameInput: HTMLInputElement;
let creating = false;
/** Set on entering the lobby; the name field takes focus once the card is first in the log. */
let needFocus = false;
let wasLobby = false;
const watched = new WeakSet<HTMLElement>();
let queued = false;
let shownSignature = "";

/** Opens the workspace's session (its live or latest one, else a new one) and switches the page to it. */
async function openWorkspace(w: WorkspaceSummary, button: HTMLButtonElement) {
	button.disabled = true;
	try {
		const r = await ask<Opened>({ type: "learn.open", workspaceId: w.id });
		await openSession(r.sessionId);
	} catch (e) {
		failure(e);
	} finally {
		button.disabled = false;
	}
}

function workspaceItem(w: WorkspaceSummary): HTMLLIElement {
	const li = el("li", s.ws);
	const top = li.appendChild(el("div", s.row));
	top.append(el("h3", s.wsName, w.name), phaseBadge(w.phase), el("span", s.spacer));
	const open = top.appendChild(el("button", ui.primary, "Open"));
	open.type = "button";
	open.setAttribute("aria-label", `Open ${w.name}`);
	open.addEventListener("click", () => void openWorkspace(w, open));
	if (w.goal) li.append(el("p", s.goal, excerpt(w.goal)));
	li.append(progressBar(w.progress, `${w.name} progress`));
	const refs = `${w.referenceCount} ${w.referenceCount === 1 ? "reference" : "references"}`;
	li.append(el("p", s.meta, `${Math.round(w.progress * 100)}% · ${refs} · updated ${timeAgo(w.updatedAt)}`));
	return li;
}

function renderList() {
	const sig = JSON.stringify(learn.workspaces);
	if (sig === shownSignature) return;
	shownSignature = sig;
	list.replaceChildren(...learn.workspaces.map(workspaceItem));
	section.hidden = learn.workspaces.length === 0;
}

function buildForm(): HTMLFormElement {
	const form = el("form", s.form);
	form.noValidate = true;
	nameInput = input();
	nameInput.autocomplete = "off";
	nameInput.required = true;
	nameInput.maxLength = 80;
	nameInput.placeholder = "Linear algebra";
	const goal = textarea(4);
	goal.placeholder = "For example: I want to read machine learning papers, so I need the maths behind them.";

	// Attachments: chosen now, uploaded once the workspace exists.
	let chosenFiles: File[] = [];
	const error = el("p", s.error);
	error.setAttribute("role", "alert");
	const attachList = el("ul", s.attachments);
	attachList.setAttribute("aria-live", "polite");
	const renderFiles = () => {
		attachList.replaceChildren(
			...chosenFiles.map((file) => {
				const li = el("li", s.attachment);
				const text = li.appendChild(el("span", s.refText));
				text.append(el("span", s.refName, file.name), el("span", s.meta, formatSize(file.size)));
				text.firstElementChild!.setAttribute("title", file.name);
				const rm = li.appendChild(el("button", `${ui.ghost} ${ui.round}`));
				rm.type = "button";
				rm.title = "Remove";
				rm.setAttribute("aria-label", `Remove ${file.name}`);
				rm.append(icon("cross"));
				rm.addEventListener("click", () => {
					chosenFiles = chosenFiles.filter((f) => f !== file);
					error.textContent = "";
					renderFiles();
				});
				return li;
			}),
		);
	};
	const addFiles = (files: File[]) => {
		const r = chooseAttachments(chosenFiles, files);
		chosenFiles = r.chosen;
		error.textContent = r.problems.join(" ");
		renderFiles();
	};
	const drop = fileDropZone({ hint: "Optional. PDFs, Markdown, text, code and images work best. Up to 25 MB each.", compact: true, isolate: true, onFiles: addFiles });
	const attachments = el("div", s.field);
	const attachLabel = attachments.appendChild(el("span", null, "Attachments"));
	attachLabel.append(el("span", s.opt, " (optional)"));
	attachments.append(drop, attachList);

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
	const submit = el("button", `${ui.primary} ${s.primary}`, "Create and start");
	submit.type = "submit";
	form.append(field("Name", nameInput), field("What do you want to learn, and why?", goal, true), attachments, target, error, el("p", s.muted, "The tutor reads your attachments and starts with a short placement quiz in the chat. You can add more references later in the Workspace panel."), submit);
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
				const files = chosenFiles;
				chosenFiles = [];
				renderFiles();
				form.reset();
				enterCreatedWorkspace(r.workspaceId, r.sessionId, files);
			})
			.catch((err) => (error.textContent = failure(err)))
			.finally(() => {
				creating = false;
				submit.disabled = false;
			});
	});
	return form;
}

/** Keeps the card first in the primary pane's log while in the lobby, and out of it otherwise. */
function place() {
	const pane = primaryPane();
	const log = pane?.log;
	if (log && !watched.has(log)) {
		watched.add(log);
		new MutationObserver(() => {
			// Only act when the card is not where it should be (so its own moves do not loop).
			if (queued || (inLobby() ? log.firstChild === card : !card.isConnected)) return;
			queued = true;
			requestAnimationFrame(() => {
				queued = false;
				place();
			});
		}).observe(log, { childList: true });
	}
	if (!inLobby()) {
		wasLobby = false;
		card.remove();
		return;
	}
	const entering = !wasLobby;
	if (entering) needFocus = true;
	wasLobby = true;
	if (!pane || !log) return;
	const alone = log.firstChild === null;
	if (log.firstChild !== card) log.insertBefore(card, log.firstChild);
	if (entering || alone) {
		// The pane sticks to the bottom by default, which would scroll a tall card away.
		pane.stick = false;
		log.scrollTop = 0;
	}
	if (needFocus) {
		needFocus = false;
		nameInput.focus();
	}
}

/** Builds the lobby card and starts keeping it in the lobby's chat; call once at startup. */
export function initWorkspaces() {
	card = el("section", s.lobby);
	card.dataset.metalearnLobby = "";
	card.setAttribute("aria-label", "New workspace");
	card.append(el("h2", s.lobbyTitle, "New workspace"));
	card.append(el("p", s.text, "A workspace is one subject you want to learn: its references, a skill map and your progress live together, and so do your chats with the tutor."));
	card.append(buildForm());
	section = card.appendChild(el("div", s.lobbyList));
	section.hidden = true;
	section.append(el("h3", s.h, "Your workspaces"));
	list = section.appendChild(el("ul", s.list));
	subscribe(() => {
		renderList();
		place();
	});
}
