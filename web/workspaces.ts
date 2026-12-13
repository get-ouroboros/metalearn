// The lobby card: a session in the workspaces root itself (the lobby) has nothing to learn in, so it is where a course
// is planned. The chat shows a card above its transcript with a short intro, the attachments area (each file uploads
// at once as a draft file of this chat, for the Planner to read and for the course's references; the list comes from
// the plan snapshot) and the list of existing workspaces to open. The plan itself is drafted in the chat and shown as
// a card there (plan.ts). The card is built once; only the file list and the workspace list are refreshed.
//
// The card is the primary pane's banner (upstream's `setPaneBanner`) while the session is the lobby, and is removed as
// the banner otherwise. Upstream keeps it as the log's first child across every session switch, replay and rebuild,
// and keeps a lobby chat with no conversation yet scrolled to the top, so a tall card is not scrolled out of sight;
// once there is a conversation, the usual stick-to-bottom applies. Entering the lobby puts the cursor in the composer.
//
// The attachments block is shared by every lobby chat, so its upload messages are cleared when the shown plan snapshot
// is another session's, and the whole block (heading included) is hidden once the plan has become a course. Uploads in
// flight are counted per session in state.ts (`trackDraftUpload`), so the plan card can hold Create course back.

import { el, icon, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { setPaneBanner } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import { focusPrimaryPane, primaryPane } from "@get-ouroboros/ouroboros-web/src/panes.ts";
import { MAX_REFERENCE_BYTES, MAX_REFERENCES, type WorkspaceSummary } from "../src/types.ts";
import { chooseAttachments, excerpt, formatSize, timeAgo } from "./learn.ts";
import { failure, fileDropZone, phaseBadge, progressBar, readBase64 } from "./parts.ts";
import { ask, currentSessionId, draftUploading, inLobby, learn, openWorkspace, subscribe, trackDraftUpload } from "./state.ts";
import s from "./workspace.module.css";

let card: HTMLElement;
let list: HTMLUListElement;
let section: HTMLElement;
let wasLobby = false;
let shownSignature = "";

/** Opens the workspace's session; the button is disabled meanwhile. */
async function openFromList(w: WorkspaceSummary, button: HTMLButtonElement) {
	button.disabled = true;
	try {
		await openWorkspace(w.id);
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
	open.addEventListener("click", () => void openFromList(w, open));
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

/** Attaches files to the lobby chat's plan: each is uploaded at once (base64), then listed from the plan snapshot. */
function buildAttachments(): HTMLElement {
	box = el("div", s.field);
	box.append(el("span", null, "Attachments"));
	error = el("p", s.error);
	error.setAttribute("role", "alert");
	status = el("p", s.muted);
	status.setAttribute("aria-live", "polite");
	const upload = async (files: File[]) => {
		const sessionId = currentSessionId();
		if (!sessionId || learn.plan?.plan?.workspaceId) return;
		const r = chooseAttachments([], files, { maxBytes: MAX_REFERENCE_BYTES, maxFiles: MAX_REFERENCES, existing: learn.plan?.files.length ?? 0 });
		const problems = [...r.problems];
		error.textContent = problems.join(" ");
		if (r.chosen.length === 0) return;
		// The whole batch counts as one upload in flight (per chat), so Create course stays held back between its files.
		await trackDraftUpload(sessionId, async () => {
			for (const file of r.chosen) {
				if (currentSessionId() === sessionId) status.textContent = `Uploading ${file.name}…`;
				try {
					const data = await readBase64(file);
					await ask({ type: "learn.addDraftFile", sessionId, name: file.name, data }, { timeoutMs: 180_000 });
				} catch (e) {
					problems.push(`${file.name}: ${failure(e)}`);
					if (currentSessionId() === sessionId) error.textContent = problems.join(" ");
				}
			}
		});
		// Another batch of the same chat may still be running; it keeps its own status line.
		if (currentSessionId() === sessionId && draftUploading(sessionId) === 0) status.textContent = "";
	};
	box.append(fileDropZone({ hint: "Optional. PDFs, Markdown, text, code and images work best. Up to 25 MB each. The Planner reads them, and they become the course's references.", compact: true, onFiles: (files) => void upload(files) }));
	fileList = el("ul", s.attachments);
	fileList.setAttribute("aria-live", "polite");
	box.append(fileList, status, error);
	return box;
}

const PLAN_TITLE = "Plan a new course";
const PLAN_INTRO = "Tell the Planner below what you want to learn and why. It drafts a course plan you can reshape in the chat, then you create the course from it.";
const LEARNER_TITLE = "Welcome";
const LEARNER_INTRO = "Courses are given to you and appear in your workspaces below. Open one to start learning, or ask here what metalearn is.";
let title: HTMLElement;
let intro: HTMLElement;
let box: HTMLElement;
let error: HTMLElement;
let status: HTMLElement;
let fileList: HTMLUListElement;
let shownFiles = "";
let shownSession: string | undefined;

/** The card's title and intro: planning for an author, a welcome for a user who can't author courses. */
function renderIntro() {
	title.textContent = learn.canAuthor ? PLAN_TITLE : LEARNER_TITLE;
	intro.textContent = learn.canAuthor ? PLAN_INTRO : LEARNER_INTRO;
	card.setAttribute("aria-label", learn.canAuthor ? "Plan a new course" : "Your workspaces");
}

/** Lists the plan snapshot's draft files; the drop zone and the remove buttons go once the course is created. */
function renderFiles() {
	const snap = learn.plan;
	const created = !!snap?.plan?.workspaceId;
	const sig = JSON.stringify([snap?.sessionId, snap?.files, created, learn.canAuthor]);
	if (sig === shownFiles) return;
	if (created || snap?.sessionId !== shownSession) {
		error.textContent = "";
		status.textContent = "";
	}
	shownSession = snap?.sessionId;
	shownFiles = sig;
	box.hidden = created || !learn.canAuthor;
	fileList.replaceChildren(
		...(snap?.files ?? []).map((file) => {
			const li = el("li", s.attachment);
			const text = li.appendChild(el("span", s.refText));
			const name = text.appendChild(el("span", s.refName, file.name));
			name.setAttribute("title", file.name);
			text.append(el("span", s.meta, formatSize(file.size)));
			if (!created) {
				const rm = li.appendChild(el("button", `${ui.ghost} ${ui.round}`));
				rm.type = "button";
				rm.title = "Remove";
				rm.setAttribute("aria-label", `Remove ${file.name}`);
				rm.append(icon("cross"));
				rm.addEventListener("click", () => {
					rm.disabled = true;
					ask({ type: "learn.removeDraftFile", sessionId: snap!.sessionId, name: file.name }).catch((e) => failure(e)).finally(() => (rm.disabled = false));
				});
			}
			return li;
		}),
	);
}

/** Makes the card the primary pane's banner while in the lobby, and removes it otherwise. */
function place() {
	const pane = primaryPane();
	const lobby = !!pane && inLobby();
	if (pane) setPaneBanner(pane.role, lobby ? card : undefined);
	// Entering the lobby puts the cursor in the composer.
	if (lobby && !wasLobby) focusPrimaryPane();
	wasLobby = lobby;
}

/** Builds the lobby card and starts keeping it in the lobby's chat; call once at startup. */
export function initWorkspaces() {
	card = el("section", s.lobby);
	card.setAttribute("aria-label", "Plan a new course");
	title = card.appendChild(el("h2", s.lobbyTitle, PLAN_TITLE));
	intro = card.appendChild(el("p", s.text, PLAN_INTRO));
	card.append(buildAttachments());
	section = card.appendChild(el("div", s.lobbyList));
	section.hidden = true;
	section.append(el("h3", s.h, "Your workspaces"));
	list = section.appendChild(el("ul", s.list));
	subscribe(() => {
		renderList();
		renderIntro();
		renderFiles();
		place();
	});
}
