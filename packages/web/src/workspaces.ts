// The lobby card: a session in the workspaces root itself (the lobby) has nothing to learn in, so it is where a course
// is planned, and where one is revised: a course's planner chat is a lobby session too. The chat shows a card above its
// transcript with a short intro, the attachments area (each file uploads at once as a draft file of this chat, for the
// Planner to read and for the course's references; the list comes from the plan snapshot) and the list of existing
// workspaces to open. In a planner chat of a course (the plan has a workspaceId, or learn.chats lists it until the plan
// arrives) the card is about that course, the attachments wait to be added to it and the list is left out. The plan
// itself is drafted in the chat and shown as a card there (plan.ts). The card is built once; only its texts, the file
// list and the workspace list are refreshed.
//
// The card is the primary pane's banner (upstream's `setPaneBanner`) while the session is the lobby, and is removed as
// the banner otherwise. Upstream keeps it as the log's first child across every session switch, replay and rebuild,
// and keeps a lobby chat with no conversation yet scrolled to the top, so a tall card is not scrolled out of sight;
// once there is a conversation, the usual stick-to-bottom applies. Entering the lobby puts the cursor in the composer.
//
// The attachments block is shared by every lobby chat, so its upload messages are cleared when the viewed session
// changes, and the file list is only ever the viewed session's. Uploads in flight are counted per session in state.ts
// (`trackDraftUpload`), so the plan card can hold its button back.

import { setPaneBanner, focusPrimaryPane, primaryPane } from "@get-ouroboros/ouroboros-web/extend";
import { el, icon, ui } from "@get-ouroboros/ouroboros-web/ui";
import { MAX_REFERENCES, type WorkspaceSummary } from "@get-ouroboros/metalearn-protocol";
import { ask, chooseAttachments, currentSessionId, draftUploading, excerpt, formatSize, inLobby, learn, openWorkspace, subscribe, timeAgo, trackDraftUpload } from "@get-ouroboros/metalearn-client";
import { failure, fileDropZone, phaseBadge, progressBar, readBase64, sizeHint } from "./parts.ts";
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
	// A planner chat is about its own course, so the list of courses to open stays out of it.
	section.hidden = !!linkedCourse() || learn.workspaces.length === 0;
	const sig = JSON.stringify(learn.workspaces);
	if (sig === shownSignature) return;
	shownSignature = sig;
	list.replaceChildren(...learn.workspaces.map(workspaceItem));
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
		if (!sessionId) return;
		// A course's references count against the limit too: the attached files become references.
		const snap = viewedPlan();
		const existing = (snap?.files.length ?? 0) + (linkedCourse()?.referenceCount ?? 0);
		const r = chooseAttachments([], files, { maxBytes: learn.maxFileBytes, maxFiles: MAX_REFERENCES, existing });
		const problems = [...r.problems];
		error.textContent = problems.join(" ");
		if (r.chosen.length === 0) return;
		// The whole batch counts as one upload in flight (per chat), so the plan card's button stays held back between its files.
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
	box.append(fileDropZone({ hint: () => `Optional. PDFs, Markdown, text, code and images work best, and a .zip of them works too.${sizeHint()} The Planner reads them, and ${linkedCourse() ? "they become references when you update the course" : "they become the course's references"}.`, compact: true, onFiles: (files) => void upload(files) }));
	fileList = el("ul", s.attachments);
	fileList.setAttribute("aria-live", "polite");
	box.append(fileList, status, error);
	return box;
}

const PLAN_TITLE = "Plan a new course";
const PLAN_INTRO = "Tell the Planner below what you want to learn and why. It drafts a course plan you can reshape in the chat, then you create the course from it.";
const REVISE_INTRO = "Tell the Planner below what to change, or attach new material. Nothing changes until you press Update course or Add to course on the plan card.";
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

/** The viewed chat's plan snapshot, once it arrived (`learn.plan` can still be the previous chat's). */
const viewedPlan = () => (learn.plan?.sessionId === currentSessionId() ? learn.plan : undefined);

/** The course the viewed lobby chat is the planner of. Until its plan arrives, learn.chats already tells. */
function linkedCourse(): { name?: string; referenceCount: number } | undefined {
	if (!learn.canAuthor) return undefined;
	const snap = viewedPlan();
	const id = snap ? snap.plan?.workspaceId : learn.planners.get(currentSessionId() ?? "");
	if (!id) return undefined;
	const summary = learn.workspaces.find((w) => w.id === id);
	return { name: summary?.name ?? snap?.course?.name, referenceCount: snap?.course?.referenceCount ?? summary?.referenceCount ?? 0 };
}

/** The card's title and intro: revising a course in its planner chat, else planning for an author, or a welcome for a user who can't author courses. */
function renderIntro() {
	const course = linkedCourse();
	const heading = course ? (course.name ? `Revise "${course.name}"` : "Revise your course") : learn.canAuthor ? PLAN_TITLE : LEARNER_TITLE;
	title.textContent = heading;
	intro.textContent = course ? REVISE_INTRO : learn.canAuthor ? PLAN_INTRO : LEARNER_INTRO;
	card.setAttribute("aria-label", course || learn.canAuthor ? heading : "Your workspaces");
}

/** Lists the draft files of the viewed chat's plan, those a course has not taken over yet. */
function renderFiles() {
	const sessionId = currentSessionId();
	const snap = viewedPlan();
	const sig = JSON.stringify([sessionId, snap?.files, learn.canAuthor]);
	if (sig === shownFiles) return;
	if (sessionId !== shownSession) {
		error.textContent = "";
		status.textContent = "";
	}
	shownSession = sessionId;
	shownFiles = sig;
	box.hidden = !learn.canAuthor;
	fileList.replaceChildren(
		...(snap?.files ?? []).map((file) => {
			const li = el("li", s.attachment);
			const text = li.appendChild(el("span", s.refText));
			const name = text.appendChild(el("span", s.refName, file.name));
			name.setAttribute("title", file.name);
			text.append(el("span", s.meta, formatSize(file.size)));
			const rm = li.appendChild(el("button", `${ui.ghost} ${ui.round}`));
			rm.type = "button";
			rm.title = "Remove";
			rm.setAttribute("aria-label", `Remove ${file.name}`);
			rm.append(icon("cross"));
			rm.addEventListener("click", () => {
				rm.disabled = true;
				ask({ type: "learn.removeDraftFile", sessionId: snap!.sessionId, name: file.name }).catch((e) => failure(e)).finally(() => (rm.disabled = false));
			});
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
