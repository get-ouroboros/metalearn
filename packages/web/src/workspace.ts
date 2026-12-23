// The Workspace panel: the current learning workspace in tabs, docked beside the chat (upstream's extend API gives the
// header button with its badge, the heading, Escape, focus handling and the fixed header around the scrolling body).
//
// Progress: the phase, the goal and the skill map. References: what the tutor teaches from (files, notes, links). Both
// offer an author "Revise the course with the Planner" (the Progress tab under the skill map).
// Activity: recent checks and open misconceptions. Everything the tutor or the learner wrote reaches the page as
// textContent; the page builds the DOM from the snapshot and replaces a tab's content when the snapshot changes
// (the reference forms are built once, so a half-written note survives). Files upload one by one through
// uploadFilesTo; a workspace created from a lobby plan (plan.ts) starts its placement quiz by itself
// (enterCreatedWorkspace, with the panel left closed so the chat stays first); while a workspace's uploads or automatic
// start are in flight its Start button is disabled.

import { confirmDialog, el, icon, ui } from "@get-ouroboros/ouroboros-web/ui";
import { type ActionButton, addComposerButton, addPanel, type Panel } from "@get-ouroboros/ouroboros-web/extend";
import { MAX_NOTE_CHARS, MAX_REFERENCES, type Reference, type WorkspaceSnapshot, openClosedBook } from "@get-ouroboros/metalearn-protocol";
import {
	formatSize,
	groupByBranch,
	isHttpUrl,
	levelLabel,
	levelSegments,
	openMisconceptions,
	PHASE_INFO,
	percent,
	placementStalled,
	recentAttempts,
	subskillName,
	targetLabel,
	timeAgo,
	ask,
	currentSessionId,
	currentSnapshot,
	currentWorkspaceBusy,
	learn,
	openSession,
	subscribe,
} from "@get-ouroboros/metalearn-client";
import { failure, field, fileDropZone, input, isRevising, LINK_ICON, phaseBadge, progressBar, readBase64, reviseCourse, sizeHint, textarea, verdictChip } from "./parts.ts";
import { onOpenCount } from "./widgets.ts";
import s from "./workspace.module.css";

const TABS = ["progress", "references", "activity"] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { progress: "Progress", references: "References", activity: "Activity" };

let panel: Panel;
let tab: Tab = "progress";
const tabButtons = {} as Record<Tab, HTMLButtonElement>;
const tabPanels = {} as Record<Tab, HTMLElement>;
let activityCount: HTMLElement;
let refList: HTMLElement;
let refEmpty: HTMLElement;
let uploads: HTMLElement;
/** Under the References tab's forms: that the tutor hears of changes, and the way to the Planner. Built once, shown by `render`. */
let toldNote: HTMLElement;
let reviseRefs: ReturnType<typeof reviseBlock>;
/** What each tab was last drawn from, so an unchanged tab is left alone (an expanded skill stays expanded). */
const drawn: { progress?: string; references?: WorkspaceSnapshot; activity?: WorkspaceSnapshot } = {};
const snapshotIds = new WeakMap<WorkspaceSnapshot, number>();
let snapshotCounter = 0;
const idOf = (snap: WorkspaceSnapshot) => {
	let id = snapshotIds.get(snap);
	if (!id) snapshotIds.set(snap, (id = ++snapshotCounter));
	return id;
};
/** The "Start placement quiz" button in the composer bar, present while the workspace is in setup, or stalled in placement ("Retry placement quiz"). */
let composerStart: ActionButton | undefined;
/** Uploads in flight by workspace id; the placement quiz of a workspace waits for its own. */
const uploading = new Map<string, number>();
const uploadingHere = () => uploading.get(learn.currentId ?? "") ?? 0;
/** Placement starts in flight by workspace id (by hand, or automatic after creating a course from a plan). */
const startState = new Set<string>();
/** What keeps the current workspace's quiz from starting by hand right now, as the start button's label. */
function busyLabel(): string | undefined {
	if (startState.has(learn.currentId ?? "")) return "Starting…";
	if (uploadingHere() > 0) return "Uploading files…";
}

/** Switches to a just-created workspace's session (the chat stays first, the panel closed) and starts it at once: once
 *  the new socket is open, asks for the placement quiz in the session the create reply named, so it does not depend on
 *  which session the page shows later. The plan's files are already the workspace's references (the server moved them
 *  in). On failure the composer's Start button stays as the manual fallback. */
export function enterCreatedWorkspace(workspaceId: string, sessionId: string) {
	startState.add(workspaceId);
	render();
	void (async () => {
		try {
			// Requests sent before the switched socket opens would be dropped.
			await openSession(sessionId);
			await ask({ type: "learn.startPlacement", workspaceId, sessionId });
		} catch (e) {
			failure(e);
		} finally {
			startState.delete(workspaceId);
			render();
		}
	})();
}

function selectTab(next: Tab, focus = false) {
	tab = next;
	for (const t of TABS) {
		const on = t === next;
		tabButtons[t].setAttribute("aria-selected", String(on));
		tabButtons[t].tabIndex = on ? 0 : -1;
		tabPanels[t].hidden = !on;
	}
	if (focus) tabButtons[next].focus();
	render();
}

// --- starting the placement quiz ---

/** Whether the current workspace's placement stalled (its first turn failed): a start in flight counts as busy, since
 *  the placement phase reaches the page before the turn's busy state does. */
function stalledNow(snap: WorkspaceSnapshot | undefined): boolean {
	return !!snap && placementStalled(snap, currentWorkspaceBusy() || startState.has(snap.workspace.id));
}

/** Starts the placement quiz from setup, or resends the request of a stalled one (no references prompt then). */
async function startPlacement() {
	const snap = currentSnapshot();
	const sessionId = currentSessionId();
	if (!snap || busyLabel()) return;
	if (!sessionId) {
		failure(new Error("No session to start the quiz in yet."));
		return;
	}
	if (snap.workspace.phase === "setup" && snap.references.length === 0) {
		const ok = await confirmDialog({
			title: "Start without references?",
			body: "You haven't added anything for the tutor to teach from. It will build the skill map from your goal alone. Add references first for a better match.",
			confirmLabel: "Start anyway",
		});
		if (!ok) return;
	}
	const id = snap.workspace.id;
	startState.add(id);
	render();
	try {
		await ask({ type: "learn.startPlacement", workspaceId: id, sessionId });
		panel.close();
	} catch (e) {
		failure(e);
	} finally {
		startState.delete(id);
		render();
	}
}

const RETRY_TITLE = "The tutor's first turn didn't finish; send the placement request again";

function startButton(retry = false): HTMLButtonElement {
	const b = el("button", `${ui.primary} ${s.primary}`, busyLabel() ?? (retry ? "Retry placement quiz" : "Start placement quiz"));
	b.type = "button";
	if (retry) b.title = RETRY_TITLE;
	b.disabled = !!busyLabel() || !learn.online;
	b.addEventListener("click", () => void startPlacement());
	return b;
}

// --- revising the course ---

/** The "Revise the course with the Planner" button and a line on when to use it. */
function reviseBlock() {
	const root = el("div", s.section);
	const button = root.appendChild(el("button", `${ui.ghost} ${s.secondary}`, "Revise the course with the Planner"));
	button.type = "button";
	button.addEventListener("click", () => {
		const id = learn.currentId;
		if (id) void reviseCourse(id, render);
	});
	root.append(el("p", s.muted, "Use it when new material or a new aim should change what you study."));
	/** Shows the block to an author, with the button's state. */
	const update = () => {
		root.hidden = !learn.canAuthor;
		button.disabled = isRevising(learn.currentId ?? "") || !learn.online;
	};
	update();
	return { root, update };
}

// --- Progress ---

function checklist(snap: WorkspaceSnapshot): HTMLElement {
	const steps: [string, boolean, string?][] = [
		["Add references", snap.references.length > 0, snap.references.length ? `${snap.references.length} added` : "files, notes or links the tutor teaches from; optional but better"],
		["Start the placement quiz", snap.workspace.phase !== "setup", "a short quiz so the tutor knows where you start"],
	];
	const ol = el("ol", s.steps);
	for (const [label, done, hint] of steps) {
		const li = ol.appendChild(el("li"));
		if (done) li.dataset.done = "";
		const tick = li.appendChild(el("span", s.tick));
		tick.setAttribute("aria-hidden", "true");
		if (done) tick.append(icon("check"));
		li.appendChild(el("span", s.stepText, label));
		if (hint) li.append(el("span", s.muted, ` ${hint}`));
		li.setAttribute("aria-label", `${label}${done ? ", done" : ""}`);
	}
	return ol;
}

function skillMap(snap: WorkspaceSnapshot): HTMLElement {
	const closed = !!openClosedBook(snap.widgets);
	const map = snap.skillMap!;
	const root = el("div", s.section);
	const target = snap.workspace.target;
	const head = root.appendChild(el("div", s.row));
	head.append(el("h3", s.h, `Skill map · ${map.topic}`));
	root.append(progressBar(snap.workspace.progress, "Overall progress"));
	root.append(el("p", s.muted, `Overall ${percent(snap.workspace.progress)}% toward level ${target}/5 on every skill. The mark under a bar is the target.`));
	for (const group of groupByBranch(map.subskills)) {
		if (group.branch) root.append(el("p", s.branch, group.branch));
		const ul = root.appendChild(el("ul", s.skills));
		for (const sub of group.items) {
			const li = ul.appendChild(el("li"));
			const d = li.appendChild(el("details", s.skill));
			if (map.focus === sub.id) d.dataset.focus = "";
			const sum = d.appendChild(el("summary"));
			const headBox = sum.appendChild(el("div", s.skillHead));
			const top = headBox.appendChild(el("div", s.skillTop));
			top.append(el("span", s.skillName, sub.name));
			if (map.focus === sub.id) top.append(el("span", s.focusTag, "Focus"));
			top.append(el("span", s.levelText, `${sub.level}/5 · ${levelLabel(sub.level)}`));
			const segs = headBox.appendChild(el("div", s.segs));
			segs.setAttribute("role", "img");
			segs.setAttribute("aria-label", `${sub.name}: level ${sub.level} of 5, ${levelLabel(sub.level)}; target ${target}`);
			for (const seg of levelSegments(sub.level, target)) {
				const x = segs.appendChild(el("span", s.seg));
				if (seg.filled) x.dataset.filled = "";
				if (seg.target) x.dataset.target = "";
			}
			if (sub.levelReason && !closed) sum.title = sub.levelReason;
			const body = d.appendChild(el("div", s.skillBody));
			if (sub.description) body.append(el("p", null, sub.description));
			if (closed) {
				// Closed book: the reasons for level changes would give the earlier checks away.
			} else if (sub.levelReason) body.append(el("p", s.muted, `Last change: ${sub.levelReason}${sub.levelChangedAt ? ` (${timeAgo(sub.levelChangedAt)})` : ""}`));
			else body.append(el("p", s.muted, "No evidence yet."));
		}
	}
	return root;
}

function renderProgress(snap: WorkspaceSnapshot, stalled: boolean) {
	const w = snap.workspace;
	const root = tabPanels.progress;
	const children: HTMLElement[] = [];
	const phase = el("div", s.card);
	const top = phase.appendChild(el("div", s.row));
	top.append(el("h3", s.h, "Where you are"), el("span", s.spacer));
	if (w.technical) {
		const tag = top.appendChild(el("span", s.badge, "Technical preparation"));
		tag.title = "Hands-on with a shell: the tutor may give you terminal exercises";
	}
	top.append(phaseBadge(w.phase));
	phase.append(el("p", s.text, PHASE_INFO[w.phase]));
	if (w.phase === "setup") {
		phase.append(checklist(snap), startButton());
	} else if (stalled) {
		const p = el("p", s.muted, "The tutor stopped before the placement quiz was ready. Check the error in the chat, fix it, then try again.");
		p.setAttribute("role", "status");
		phase.append(p, startButton(true));
	} else if (w.phase === "placement" && !snap.skillMap) {
		const p = el("p", s.muted, "The tutor is building your skill map…");
		p.setAttribute("role", "status");
		phase.append(p);
	}
	children.push(phase);
	const goal = el("div", s.section);
	goal.append(el("h3", s.h, "Goal"), el("p", s.text, w.goal || "No goal written yet."));
	goal.append(el("p", s.muted, `Target: ${targetLabel(w.target)}`));
	children.push(goal);
	if (snap.skillMap) children.push(skillMap(snap), reviseBlock().root);
	root.replaceChildren(...children);
}

// --- References ---

function iconFor(r: Reference): SVGElement {
	return r.kind === "link" ? icon(LINK_ICON) : r.kind === "note" ? icon("edit") : icon("file");
}

async function removeReference(snap: WorkspaceSnapshot, r: Reference, button: HTMLButtonElement) {
	const ok = await confirmDialog({ title: "Remove this reference?", body: `"${r.name}" will no longer be available to the tutor.`, confirmLabel: "Remove" });
	if (!ok) return;
	button.disabled = true;
	try {
		await ask({ type: "learn.removeReference", workspaceId: snap.workspace.id, referenceId: r.id });
	} catch (e) {
		failure(e);
		button.disabled = false;
	}
}

function renderReferences(snap: WorkspaceSnapshot) {
	const items = snap.references.map((r) => {
		const li = el("li", s.ref);
		const ic = li.appendChild(el("span", s.refIcon));
		ic.setAttribute("aria-hidden", "true");
		ic.append(iconFor(r));
		const text = li.appendChild(el("div", s.refText));
		if (r.kind === "link" && isHttpUrl(r.url)) {
			const a = text.appendChild(el("a", s.refName, r.name));
			a.href = r.url!;
			a.target = "_blank";
			a.rel = "noopener noreferrer";
		} else text.append(el("span", s.refName, r.name));
		text.firstElementChild!.setAttribute("title", r.kind === "link" ? (r.url ?? r.name) : r.name);
		const meta = [r.kind === "file" ? formatSize(r.size) : r.kind === "note" ? "Note" : "Link", `added ${timeAgo(r.addedAt)}`].filter(Boolean).join(" · ");
		text.append(el("span", s.meta, meta));
		const rm = li.appendChild(el("button", `${ui.ghost} ${ui.round}`));
		rm.type = "button";
		rm.title = "Remove";
		rm.setAttribute("aria-label", `Remove ${r.name}`);
		rm.append(icon("cross"));
		rm.addEventListener("click", () => void removeReference(snap, r, rm));
		return li;
	});
	refList.replaceChildren(...items);
	refEmpty.hidden = items.length > 0;
}

/** Uploads files one after another, each with its own progress row. */
async function uploadFilesTo(workspaceId: string, files: File[]) {
	if (files.length === 0) return;
	const snap = currentSnapshot();
	let count = snap?.workspace.id === workspaceId ? snap.references.length : 0;
	uploading.set(workspaceId, (uploading.get(workspaceId) ?? 0) + 1);
	render();
	try {
		await uploadEach(workspaceId, files, count);
	} finally {
		const left = (uploading.get(workspaceId) ?? 1) - 1;
		if (left > 0) uploading.set(workspaceId, left);
		else uploading.delete(workspaceId);
		render();
	}
}

async function uploadEach(workspaceId: string, files: File[], count: number) {
	for (const file of files) {
		const row = uploads.appendChild(el("li", s.upload));
		row.dataset.workspaceId = workspaceId;
		row.hidden = workspaceId !== learn.currentId;
		row.append(el("span", null, `${file.name} (${formatSize(file.size)})`));
		const bar = row.appendChild(el("progress"));
		bar.max = 1;
		bar.value = 0;
		bar.setAttribute("aria-label", `Uploading ${file.name}`);
		const status = row.appendChild(el("span", s.muted, "Reading…"));
		const fail = (message: string) => {
			bar.remove();
			row.dataset.error = "";
			status.textContent = message;
			status.className = s.error!;
			const dismiss = row.appendChild(el("button", ui.ghost, "Dismiss"));
			dismiss.type = "button";
			dismiss.addEventListener("click", () => row.remove());
		};
		if (file.size > learn.maxFileBytes) {
			fail(`Too large: files can be up to ${formatSize(learn.maxFileBytes)}.`);
			continue;
		}
		if (count >= MAX_REFERENCES) {
			fail(`A workspace holds at most ${MAX_REFERENCES} references.`);
			continue;
		}
		if (file.size === 0) {
			fail("The file is empty.");
			continue;
		}
		try {
			const data = await readBase64(file, (f) => (bar.value = f * 0.5));
			status.textContent = "Uploading…";
			bar.value = 0.5;
			await ask({ type: "learn.addFile", workspaceId, name: file.name, mimeType: file.type || undefined, data }, { timeoutMs: 180_000 });
			count++;
			row.remove();
		} catch (e) {
			fail(failure(e));
		}
	}
}

/** Uploads into the workspace the page is in. */
function uploadHere(files: File[]) {
	const id = currentSnapshot()?.workspace.id;
	if (id) void uploadFilesTo(id, files);
}

function buildReferences(): HTMLElement {
	const root = tabPanels.references;
	const drop = fileDropZone({ heading: "Drop files here", hint: () => `PDFs, Markdown, text, code and images work best.${sizeHint()}`, onFiles: uploadHere });
	uploads = el("ul", s.uploads);
	uploads.setAttribute("aria-live", "polite");

	// A note
	const noteBox = el("details", s.disclosure);
	noteBox.append(el("summary", null, "Add note"));
	const noteForm = noteBox.appendChild(el("form", s.form));
	const noteTitle = input();
	noteTitle.required = true;
	const noteText = textarea(6);
	noteText.maxLength = MAX_NOTE_CHARS;
	const noteError = el("p", s.error);
	noteError.setAttribute("role", "alert");
	const noteSubmit = el("button", `${ui.primary} ${s.primary}`, "Add note");
	noteSubmit.type = "submit";
	noteForm.append(field("Title", noteTitle), field("Text", noteText), noteError, noteSubmit);
	noteForm.addEventListener("submit", (e) => {
		e.preventDefault();
		const snap = currentSnapshot();
		const title = noteTitle.value.trim();
		const text = noteText.value.trim();
		if (!snap) return;
		if (!title || !text) {
			noteError.textContent = "A note needs a title and some text.";
			return;
		}
		noteSubmit.disabled = true;
		noteError.textContent = "";
		ask({ type: "learn.addNote", workspaceId: snap.workspace.id, title, text })
			.then(() => {
				noteForm.reset();
				noteBox.open = false;
			})
			.catch((err) => (noteError.textContent = failure(err)))
			.finally(() => (noteSubmit.disabled = false));
	});

	// A link
	const linkBox = el("details", s.disclosure);
	linkBox.append(el("summary", null, "Add link"));
	const linkForm = linkBox.appendChild(el("form", s.form));
	const url = input("url");
	url.required = true;
	url.placeholder = "https://";
	const linkTitle = input();
	const linkError = el("p", s.error);
	linkError.setAttribute("role", "alert");
	const linkSubmit = el("button", `${ui.primary} ${s.primary}`, "Add link");
	linkSubmit.type = "submit";
	linkForm.append(field("URL", url), field("Title", linkTitle, true), linkError, linkSubmit);
	linkForm.addEventListener("submit", (e) => {
		e.preventDefault();
		const snap = currentSnapshot();
		const value = url.value.trim();
		if (!snap) return;
		if (!isHttpUrl(value)) {
			linkError.textContent = "Enter a web address starting with http:// or https://.";
			return;
		}
		linkSubmit.disabled = true;
		linkError.textContent = "";
		ask({ type: "learn.addLink", workspaceId: snap.workspace.id, url: value, title: linkTitle.value.trim() || undefined })
			.then(() => {
				linkForm.reset();
				linkBox.open = false;
			})
			.catch((err) => (linkError.textContent = failure(err)))
			.finally(() => (linkSubmit.disabled = false));
	});

	refEmpty = el("p", s.empty, "Nothing added yet. The tutor teaches from what you add here.");
	refList = el("ul", s.refs);
	const added = el("div", s.section);
	added.append(el("h3", s.h, "Added"), refEmpty, refList);
	toldNote = el("p", s.muted, "The tutor is told about what you add before its next turn.");
	reviseRefs = reviseBlock();
	root.append(drop, uploads, noteBox, linkBox, toldNote, added, reviseRefs.root);
	return root;
}

// --- Activity ---

function renderActivity(snap: WorkspaceSnapshot) {
	const root = tabPanels.activity;
	if (openClosedBook(snap.widgets)) {
		root.replaceChildren(el("p", s.muted, "Hidden during the closed-book test."));
		return;
	}
	const subs = snap.skillMap?.subskills;
	const attempts = recentAttempts(snap.attempts);
	const open = openMisconceptions(snap.misconceptions);
	const children: HTMLElement[] = [];
	const mis = el("div", s.section);
	mis.append(el("h3", s.h, "Open misconceptions"));
	if (!open.length) mis.append(el("p", s.muted, "None. Ideas the tutor spots that need fixing will show up here."));
	else {
		const ul = mis.appendChild(el("ul", s.list));
		for (const m of open) {
			const li = ul.appendChild(el("li", s.attempt));
			if (m.subskillId) li.append(el("span", s.attemptName, subskillName(subs, m.subskillId)));
			li.append(el("p", s.note, m.text));
		}
	}
	const rec = el("div", s.section);
	rec.append(el("h3", s.h, "Recent checks"));
	if (!attempts.length) rec.append(el("p", s.empty, "No checks yet. Your answers will be listed here."));
	else {
		const ul = rec.appendChild(el("ul", s.list));
		for (const a of attempts) {
			const li = ul.appendChild(el("li", s.attempt));
			const top = li.appendChild(el("div", s.attemptTop));
			top.append(el("span", s.attemptName, subskillName(subs, a.subskillId)), el("span", s.check, a.check.replace(/_/g, " ")), verdictChip(a.verdict), el("span", s.time, timeAgo(a.createdAt)));
			if (a.note) li.append(el("p", s.note, a.note));
		}
	}
	children.push(mis, rec);
	root.replaceChildren(...children);
}

// --- the panel ---

/** Draws the visible tab from the current snapshot, and the panel button, badge and composer button. */
function render() {
	const snap = currentSnapshot();
	const inWorkspace = !!learn.currentId;
	panel.button.hidden = !inWorkspace;
	if (!inWorkspace && panel.isOpen) panel.close();

	// The composer's Start button follows the phase.
	const inSetup = snap?.workspace.phase === "setup";
	const stalled = stalledNow(snap);
	const label = stalled ? "Retry placement quiz" : "Start placement quiz";
	const title = stalled ? RETRY_TITLE : "Take a short quiz so the tutor knows where you start";
	if ((inSetup || stalled) && !composerStart) {
		composerStart = addComposerButton({ id: "start-placement", label, title, primary: true, onClick: () => void startPlacement() });
	} else if (!inSetup && !stalled && composerStart) {
		composerStart.remove();
		composerStart = undefined;
	}
	if (composerStart) {
		const busy = busyLabel();
		composerStart.setLabel(busy ?? label, busy ? undefined : title);
		composerStart.button.disabled = !!busy || !learn.online;
	}

	for (const row of uploads.children) (row as HTMLElement).hidden = (row as HTMLElement).dataset.workspaceId !== learn.currentId;
	toldNote.hidden = !snap || inSetup;
	reviseRefs.update();
	if (!snap) return;
	const misconceptions = openMisconceptions(snap.misconceptions).length;
	activityCount.hidden = !misconceptions;
	activityCount.textContent = String(misconceptions);
	if (tab === "progress") {
		// The Progress tab holds the start button, so it is also redrawn when the connection or the request changes.
		const key = `${idOf(snap)}|${busyLabel()}|${learn.online}|${stalled}|${learn.canAuthor}|${isRevising(snap.workspace.id)}`;
		if (drawn.progress !== key) {
			drawn.progress = key;
			renderProgress(snap, stalled);
		}
	} else if (tab === "references" && drawn.references !== snap) {
		drawn.references = snap;
		renderReferences(snap);
	} else if (tab === "activity" && drawn.activity !== snap) {
		drawn.activity = snap;
		renderActivity(snap);
	}
}

/** Registers the panel; call once at startup. */
export function initWorkspace() {
	panel = addPanel({
		id: "workspace",
		label: "Workspace",
		title: "The current workspace: your progress, references and activity",
		icon: "folder",
		mode: "docked",
		onOpen: () => render(),
	});
	panel.button.hidden = true;
	const bar = el("div", s.tabs);
	bar.setAttribute("role", "tablist");
	bar.setAttribute("aria-label", "Workspace");
	for (const t of TABS) {
		const b = bar.appendChild(el("button", s.tab));
		b.type = "button";
		b.id = `workspace-tab-${t}`;
		b.setAttribute("role", "tab");
		b.setAttribute("aria-controls", `workspace-panel-${t}`);
		b.append(el("span", null, TAB_LABEL[t]));
		if (t === "activity") {
			activityCount = b.appendChild(el("span", s.count));
			activityCount.hidden = true;
		}
		b.addEventListener("click", () => selectTab(t));
		b.addEventListener("keydown", (e) => {
			const i = TABS.indexOf(t);
			const next = e.key === "ArrowRight" ? TABS[(i + 1) % TABS.length] : e.key === "ArrowLeft" ? TABS[(i + TABS.length - 1) % TABS.length] : e.key === "Home" ? TABS[0] : e.key === "End" ? TABS.at(-1) : undefined;
			if (!next) return;
			e.preventDefault();
			selectTab(next, true);
		});
		tabButtons[t] = b;
		const p = panel.body.appendChild(el("div", s.tabPanel));
		p.id = `workspace-panel-${t}`;
		p.setAttribute("role", "tabpanel");
		p.setAttribute("aria-labelledby", b.id);
		p.tabIndex = 0;
		tabPanels[t] = p;
	}
	panel.header.append(bar);
	buildReferences();

	// The open count on the header button.
	onOpenCount((n) => panel.setBadge(n ? String(n) : undefined, `${n} open ${n === 1 ? "question" : "questions"}`));

	subscribe(render);
	selectTab("progress");
}
