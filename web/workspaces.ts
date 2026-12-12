// The lobby card: a session in the workspaces root itself (the lobby) has nothing to learn in, so it is where a course
// is planned. The chat shows a card above its transcript with a short intro, the attachments area (each file uploads
// at once as a draft file of this chat, for the Planner to read and for the course's references; the list comes from
// the plan snapshot) and the list of existing workspaces to open. The plan itself is drafted in the chat and shown as
// a card there (plan.ts). The card is built once; only the file list and the workspace list are refreshed.
//
// The pane's log is rebuilt by upstream on every session switch and replay, so a MutationObserver puts the card back
// as the log's first child while the session is the lobby, and takes it out otherwise. Entering a lobby chat with no
// conversation yet scrolls the log to its top, so a tall card is not scrolled out of sight by the pane's
// stick-to-bottom; once there is a conversation, upstream's stick-to-bottom applies. Entering the lobby puts the cursor
// in the composer.
//
// The attachments block is shared by every lobby chat, so its upload messages are cleared when the shown plan snapshot
// is another session's, and the whole block (heading included) is hidden once the plan has become a course. Uploads in
// flight are counted per session in state.ts (`trackDraftUpload`), so the plan card can hold Create course back.

import { el, icon, ui } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { focusPrimaryPane, primaryPane } from "@get-ouroboros/ouroboros-web/src/panes.ts";
import { MAX_REFERENCE_BYTES, MAX_REFERENCES, type WorkspaceSummary } from "../src/types.ts";
import { chooseAttachments, excerpt, formatSize, timeAgo } from "./learn.ts";
import { failure, fileDropZone, phaseBadge, progressBar, readBase64 } from "./parts.ts";
import { ask, currentSessionId, draftUploading, inLobby, learn, LOBBY_ATTR, openWorkspace, subscribe, trackDraftUpload } from "./state.ts";
import s from "./workspace.module.css";

let card: HTMLElement;
let list: HTMLUListElement;
let section: HTMLElement;
/** Set on entering the lobby; the composer takes focus once the card is first in the log. */
let needFocus = false;
let wasLobby = false;
const watched = new WeakSet<HTMLElement>();
let queued = false;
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
	box.append(fileDropZone({ hint: "Optional. PDFs, Markdown, text, code and images work best. Up to 25 MB each. The Planner reads them, and they become the course's references.", compact: true, isolate: true, onFiles: (files) => void upload(files) }));
	fileList = el("ul", s.attachments);
	fileList.setAttribute("aria-live", "polite");
	box.append(fileList, status, error);
	return box;
}

let box: HTMLElement;
let error: HTMLElement;
let status: HTMLElement;
let fileList: HTMLUListElement;
let shownFiles = "";
let shownSession: string | undefined;

/** Lists the plan snapshot's draft files; the drop zone and the remove buttons go once the course is created. */
function renderFiles() {
	const snap = learn.plan;
	const created = !!snap?.plan?.workspaceId;
	const sig = JSON.stringify([snap?.sessionId, snap?.files, created]);
	if (sig === shownFiles) return;
	if (created || snap?.sessionId !== shownSession) {
		error.textContent = "";
		status.textContent = "";
	}
	shownSession = snap?.sessionId;
	shownFiles = sig;
	box.hidden = created;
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
	if (log.firstChild !== card) log.insertBefore(card, log.firstChild);
	// Nothing but the card in the log: no conversation yet.
	if (log.children.length === 1) {
		// The pane sticks to the bottom by default, which would scroll a tall card away.
		pane.stick = false;
		log.scrollTop = 0;
	}
	if (needFocus) {
		needFocus = false;
		focusPrimaryPane();
	}
}

/** Builds the lobby card and starts keeping it in the lobby's chat; call once at startup. */
export function initWorkspaces() {
	card = el("section", s.lobby);
	card.setAttribute(LOBBY_ATTR, "");
	card.setAttribute("aria-label", "Plan a new course");
	card.append(el("h2", s.lobbyTitle, "Plan a new course"));
	card.append(el("p", s.text, "Tell the Planner below what you want to learn and why. It drafts a course plan you can reshape in the chat, then you create the course from it."));
	card.append(buildAttachments());
	section = card.appendChild(el("div", s.lobbyList));
	section.hidden = true;
	section.append(el("h3", s.h, "Your workspaces"));
	list = section.appendChild(el("ul", s.list));
	subscribe(() => {
		renderList();
		renderFiles();
		place();
	});
}
