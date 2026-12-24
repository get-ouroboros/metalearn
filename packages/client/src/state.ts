// The client store: the workspaces list, the snapshots by workspace id, and which workspace the viewed session is in.
// Fed by the server's learn.* messages and upstream's session state (its cwd). Components subscribe and re-render.

import type { SessionEvent, SessionState, SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import { MAX_ATTACHMENTS_BYTES } from "@get-ouroboros/ouroboros-protocol/types";
import { isOnline, onConnection, onServerMessage, onSessionEvent, onSessionSwitch, onState, request, sessionId, switchSession } from "@get-ouroboros/ouroboros-client";
import { DEFAULT_REFERENCE_BYTES, type LearnClientMessage, type LearnServerMessage, type PlanSnapshot, TUTOR, type WorkspaceSnapshot, type WorkspaceSummary } from "@get-ouroboros/metalearn-protocol";
import { isLobby, workspaceForCwd } from "./learn.ts";
import { spokenTracker } from "./voice-call.ts";

type Listener = () => void;

export const learn = {
	workspaces: [] as WorkspaceSummary[],
	/** The workspaces root, from the last learn.workspaces. */
	root: undefined as string | undefined,
	/** Whether this user may author courses, from the last learn.workspaces (absent there: true). */
	canAuthor: true,
	/** Whether this user may leave (delete) their courses, from the last learn.workspaces (absent there: true). */
	canLeave: true,
	/** Whether the composer's /demo command is enabled (dev mode), from learn.config. */
	demos: false,
	/** Whether voice calls are offered, from learn.config. */
	voice: false,
	/** The largest course file this user may upload, from upstream's `settings` message (their maxUploadMB; a server
	 *  without settings sends none) or its `uploadLimit` message (the host's own limit, which wins). */
	maxFileBytes: DEFAULT_REFERENCE_BYTES,
	snapshots: new Map<string, WorkspaceSnapshot>(),
	/** The viewed session's working directory, once the first state arrived. */
	cwd: undefined as string | undefined,
	online: false,
	/** The viewed session's workspace, if it runs in one. */
	currentId: undefined as string | undefined,
	/** Whether the workspaces list has arrived (so "no workspaces" is known rather than assumed). */
	listed: false,
	/** Every session from upstream's `sessions` message: the first is the fallback while the URL names none. */
	sessions: [] as { id: string; cwd: string; busy: boolean }[],
	/** The viewed lobby session's course planning (its plan and attached files), once the server sent it. */
	plan: undefined as PlanSnapshot | undefined,
	/** The user's live sessions that belong to a course, by session id (workspace id as value), from learn.chats. */
	chats: new Map<string, string>(),
	/** The live planner chats of courses (lobby sessions), by session id (workspace id as value), from learn.chats. */
	planners: new Map<string, string>(),
	/** How many chats a course may have open at once, from learn.chats (absent: no cap). */
	maxChatsPerWorkspace: undefined as number | undefined,
};
/** The lobby session whose plan was last requested (and is held in `learn.plan`). */
let planSession: string | undefined;
/** Whether the viewed session is running a turn, from upstream's state (it can arrive before the next `sessions`). */
let viewedBusy = false;

const listeners = new Set<Listener>();
/** Calls `fn` whenever the store changes; returns the unsubscribe function. */
export function subscribe(fn: Listener): () => void {
	listeners.add(fn);
	return () => void listeners.delete(fn);
}
function notify(to = listeners) {
	for (const fn of Array.from(to)) {
		try {
			fn();
		} catch (e) {
			console.error(e);
		}
	}
}

/** The current workspace's summary and snapshot (the snapshot may not have arrived yet). */
export const currentSummary = () => learn.workspaces.find((w) => w.id === learn.currentId);
export const currentSnapshot = () => (learn.currentId ? learn.snapshots.get(learn.currentId) : undefined);
/** Whether the viewed session runs in the workspaces root itself. */
export const inLobby = () => isLobby(learn.cwd, learn.root);

/** The session the page shows: the URL's, else the first one the server listed (what it picks when the URL names none). */
export const currentSessionId = () => sessionId ?? learn.sessions[0]?.id;

const speech = spokenTracker(TUTOR);
/** The chat the spoken lines are of. */
let speechSession: string | undefined;
/** The snapshots held when the chat's history arrived. */
let heldAtReplay = new WeakSet<WorkspaceSnapshot>();
const speechListeners = new Set<Listener>();

/**
 * What the learner said in the shown chat's voice calls, and that chat (undefined while its history has not arrived).
 * `fresh`: the current snapshot came after the history. One held before may miss a closed-book test opened since (the
 * server sends a new one after the history).
 */
export function spoken() {
	const snapshot = currentSnapshot();
	return { lines: speech.lines, sessionId: speechSession, fresh: !!snapshot && !heldAtReplay.has(snapshot) };
}

/** Calls `fn` when the spoken lines may have changed; `subscribe` does not report them. Returns the unsubscribe function. */
export function onSpokenChange(fn: Listener): () => void {
	speechListeners.add(fn);
	return () => void speechListeners.delete(fn);
}

/** Opens the workspace's session (its live or latest one, else a new one) and switches the page to it. */
export async function openWorkspace(workspaceId: string): Promise<void> {
	const r = await ask<LearnServerMessage & { type: "learn.opened" }>({ type: "learn.open", workspaceId });
	await openSession(r.sessionId);
}

/** Starts another chat in the workspace and switches the page to it (rejects when the course is at its cap). */
export async function newChat(workspaceId: string): Promise<void> {
	const r = await ask<LearnServerMessage & { type: "learn.opened" }>({ type: "learn.newChat", workspaceId });
	await openSession(r.sessionId);
}

/** Opens the course's Planner chat and switches the page to it. */
export async function openPlanner(workspaceId: string): Promise<void> {
	const r = await ask<LearnServerMessage & { type: "learn.opened" }>({ type: "learn.openPlanner", workspaceId });
	await openSession(r.sessionId);
}

/**
 * Leaves the course: the server deletes it with the learner's chats and progress (rejects when the host does not allow
 * it). Leaving the course on show closes the chat this socket is on before the reply is sent: with a session in the URL
 * upstream's sidebar switches to another at once and the reply is lost, so the course leaving the list counts as done;
 * without one upstream stays on the closed chat, so the page moves to the first session itself.
 */
export async function leaveCourse(workspaceId: string): Promise<void> {
	const wasCurrent = learn.currentId === workspaceId;
	const gone = () => learn.listed && !learn.workspaces.some((w) => w.id === workspaceId);
	const abort = new AbortController();
	const off = subscribe(() => {
		if (gone()) abort.abort();
	});
	try {
		await ask({ type: "learn.deleteWorkspace", workspaceId }, { signal: abort.signal });
	} catch (e) {
		if (!gone()) throw e;
	} finally {
		off();
	}
	const first = learn.sessions[0]?.id;
	if (wasCurrent && sessionId === undefined && first) switchSession(first);
}

/** Draft-file uploads in flight by lobby session id; creating a course from a plan waits for its session's. */
const draftUploads = new Map<string, number>();
/** How many draft-file uploads of the lobby session are in flight. */
export const draftUploading = (id: string) => draftUploads.get(id) ?? 0;
/** Runs one draft-file upload (reading and sending) and counts it as in flight meanwhile, notifying on each change. */
export async function trackDraftUpload<T>(id: string, work: () => Promise<T>): Promise<T> {
	draftUploads.set(id, draftUploading(id) + 1);
	notify();
	try {
		return await work();
	} finally {
		const left = draftUploading(id) - 1;
		if (left > 0) draftUploads.set(id, left);
		else draftUploads.delete(id);
		notify();
	}
}

/** Whether the viewed session is running a turn. */
export const viewedSessionBusy = () => viewedBusy;

/** Keeps `learn.plan` for the viewed lobby session: clears it and asks for the new one when the session changes. */
function syncPlan() {
	const sid = inLobby() ? currentSessionId() : undefined;
	if (sid === planSession) return;
	planSession = sid;
	if (learn.plan?.sessionId !== sid) learn.plan = undefined;
	if (sid) ask({ type: "learn.getPlan", sessionId: sid }).catch(() => {
		// The server also pushes it on connect and on every change; a failed ask only leaves the card empty until then.
		if (planSession === sid) planSession = undefined;
	});
}

/** Whether any chat of the current workspace (not only the viewed one) is running a turn. */
export function currentWorkspaceBusy(): boolean {
	const id = learn.currentId;
	if (!id) return false;
	return viewedBusy || learn.sessions.some((s) => s.busy && workspaceForCwd(s.cwd, learn.workspaces, learn.root, learn.snapshots) === id);
}

/** Re-derives the current workspace; asks for its snapshot when it has none. Returns whether it changed. */
function recompute(): boolean {
	const id = workspaceForCwd(learn.cwd, learn.workspaces, learn.root, learn.snapshots);
	const changed = id !== learn.currentId;
	learn.currentId = id;
	if (id && !learn.snapshots.has(id)) requestSnapshot(id);
	return changed;
}

/**
 * Sends a learn.* request and resolves with the server's reply (rejects with upstream's RequestRejected on a refusal).
 * Fails at once when the socket is not open: upstream's send then drops the message, and the request would only time out.
 */
export function ask<R extends { type: string } = LearnServerMessage>(msg: LearnClientMessage, opts?: { timeoutMs?: number; signal?: AbortSignal }) {
	if (!isOnline()) return Promise.reject(new Error("Not connected."));
	return request<R>(msg, opts);
}

/**
 * Shows a session and resolves once its socket is open; rejects if that socket closes first. switchSession reconnects
 * without reporting the old socket's close, so `learn.online` stays true meanwhile: only isOnline() tells.
 */
export function openSession(id: string): Promise<void> {
	switchSession(id);
	if (isOnline()) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const off = onConnection((online) => {
			off();
			if (online) resolve();
			else reject(new Error("Not connected."));
		});
	});
}

const asked = new Set<string>();
function requestSnapshot(id: string) {
	if (asked.has(id)) return;
	asked.add(id);
	// The reply (learn.workspace) also reaches the handler below; a failure just leaves the page without it until the next publish.
	ask({ type: "learn.get", workspaceId: id }).catch(() => asked.delete(id));
}

/** What `learn.maxFileBytes` comes from: the user's setting, unless the host sent its own limit. */
let settingBytes = DEFAULT_REFERENCE_BYTES;
let hostLimit: number | "unlimited" | undefined;
function applyFileLimit() {
	// A file is sent in one message, so even without a limit it can't be larger than upstream lets a message carry.
	learn.maxFileBytes = hostLimit === undefined ? settingBytes : hostLimit === "unlimited" ? MAX_ATTACHMENTS_BYTES : Math.min(hostLimit, MAX_ATTACHMENTS_BYTES);
	notify();
}

/** Registers the handlers; call once at startup. */
export function initState() {
	onServerMessage<LearnServerMessage & { type: "learn.workspaces" }>("learn.workspaces", (m) => {
		learn.workspaces = m.workspaces;
		learn.root = m.root;
		learn.canAuthor = m.canAuthor !== false;
		learn.canLeave = m.canLeave !== false;
		learn.listed = true;
		// A workspace that is gone loses its snapshot.
		for (const id of learn.snapshots.keys()) if (!m.workspaces.some((w) => w.id === id)) learn.snapshots.delete(id);
		// ...and may be asked for again: a new workspace can reuse its id (the same slug).
		for (const id of asked) if (!m.workspaces.some((w) => w.id === id)) asked.delete(id);
		recompute();
		notify();
	});
	onServerMessage<LearnServerMessage & { type: "learn.workspace" }>("learn.workspace", (m) => {
		const { snapshot } = m;
		learn.snapshots.set(snapshot.workspace.id, snapshot);
		const i = learn.workspaces.findIndex((w) => w.id === snapshot.workspace.id);
		if (i >= 0) learn.workspaces[i] = snapshot.workspace;
		recompute();
		notify();
	});
	onServerMessage<LearnServerMessage & { type: "learn.plan" }>("learn.plan", (m) => {
		// Every client gets every lobby chat's changes; only the viewed session's matters.
		if (m.snapshot.sessionId !== currentSessionId()) return;
		learn.plan = m.snapshot;
		notify();
	});
	onServerMessage<LearnServerMessage & { type: "learn.chats" }>("learn.chats", (m) => {
		learn.chats = new Map(m.chats.map((c) => [c.sessionId, c.workspaceId]));
		learn.planners = new Map((m.planners ?? []).map((c) => [c.sessionId, c.workspaceId]));
		learn.maxChatsPerWorkspace = m.maxPerWorkspace;
		notify();
	});
	// Replies to requests: upstream settles the promise itself; these only keep the transcript from handling them.
	onServerMessage("learn.opened", () => {});
	onServerMessage("learn.ok", () => {});
	onServerMessage("learn.ran", () => {});
	onServerMessage("learn.voiceStatus", () => {});
	onServerMessage("learn.voices", () => {});
	onServerMessage("learn.call", () => {});
	onServerMessage("learn.resumed", () => {});
	onServerMessage<{ type: "sessions"; sessions: SessionSummary[] }>("sessions", (m) => {
		learn.sessions = m.sessions.map(({ id, cwd, busy }) => ({ id, cwd, busy }));
		syncPlan();
		notify();
	});
	onServerMessage<{ type: "settings"; settings: { maxUploadMB?: number } }>("settings", (m) => {
		const mb = m.settings.maxUploadMB;
		if (mb === undefined) return;
		settingBytes = mb * 1024 * 1024;
		applyFileLimit();
	});
	onServerMessage<{ type: "uploadLimit"; maxFileBytes: number | "unlimited" }>("uploadLimit", (m) => {
		hostLimit = m.maxFileBytes;
		applyFileLimit();
	});
	// Upstream runs only the last handler registered for a learn.* type: read `learn` elsewhere, don't register another.
	onServerMessage<LearnServerMessage & { type: "learn.config" }>("learn.config", (m) => {
		learn.demos = m.demos;
		learn.voice = m.voice === true;
		notify();
	});
	onServerMessage<{ type: "replay"; events: SessionEvent[]; sessionId: string }>("replay", (m) => {
		speechSession = m.sessionId;
		heldAtReplay = new WeakSet(learn.snapshots.values());
		speech.reset(m.events);
		notify(speechListeners);
	});
	onSessionEvent((e) => {
		if (speech.event(e)) notify(speechListeners);
	});
	// The previous chat's lines go at once.
	onSessionSwitch(() => {
		speechSession = undefined;
		speech.reset();
		notify(speechListeners);
	});
	onState((state: SessionState) => {
		learn.cwd = state.cwd;
		viewedBusy = state.busy;
		recompute();
		syncPlan();
		notify();
	});
	onConnection((online) => {
		learn.online = online;
		// The server sends its limit again on connect, if it still has one.
		if (online) hostLimit = undefined;
		// A reconnect brings fresh snapshots; allow a new learn.get meanwhile.
		if (!online) {
			asked.clear();
			planSession = undefined;
		}
		applyFileLimit();
	});
}
