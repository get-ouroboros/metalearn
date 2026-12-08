// The client store: the workspaces list, the snapshots by workspace id, and which workspace the viewed session is in.
// Fed by the server's learn.* messages and upstream's session state (its cwd). Components subscribe and re-render.

import type { SessionState, SessionSummary } from "@get-ouroboros/ouroboros-protocol";
import { isOnline, onConnection, onServerMessage, onState, request, sessionId, switchSession } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import type { LearnClientMessage, LearnServerMessage, WorkspaceSnapshot, WorkspaceSummary } from "../src/types.ts";
import { isLobby, workspaceForCwd } from "./learn.ts";

type Listener = () => void;

export const learn = {
	workspaces: [] as WorkspaceSummary[],
	/** The workspaces root, from the last learn.workspaces. */
	root: undefined as string | undefined,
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
};
/** Whether the viewed session is running a turn, from upstream's state (it can arrive before the next `sessions`). */
let viewedBusy = false;

const listeners = new Set<Listener>();
/** Calls `fn` whenever the store changes; returns the unsubscribe function. */
export function subscribe(fn: Listener): () => void {
	listeners.add(fn);
	return () => void listeners.delete(fn);
}
function notify() {
	for (const fn of Array.from(listeners)) {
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
export function ask<R extends { type: string } = LearnServerMessage>(msg: LearnClientMessage, opts?: { timeoutMs?: number }) {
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

/** Registers the handlers; call once at startup. */
export function initState() {
	onServerMessage<LearnServerMessage & { type: "learn.workspaces" }>("learn.workspaces", (m) => {
		learn.workspaces = m.workspaces;
		learn.root = m.root;
		learn.listed = true;
		// A workspace that is gone loses its snapshot.
		for (const id of learn.snapshots.keys()) if (!m.workspaces.some((w) => w.id === id)) learn.snapshots.delete(id);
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
	// Replies to requests: upstream settles the promise itself; these only keep the transcript from handling them.
	onServerMessage("learn.opened", () => {});
	onServerMessage("learn.ok", () => {});
	onServerMessage("learn.ran", () => {});
	onServerMessage<{ type: "sessions"; sessions: SessionSummary[] }>("sessions", (m) => {
		learn.sessions = m.sessions.map(({ id, cwd, busy }) => ({ id, cwd, busy }));
		notify();
	});
	onState((state: SessionState) => {
		learn.cwd = state.cwd;
		viewedBusy = state.busy;
		recompute();
		notify();
	});
	onConnection((online) => {
		learn.online = online;
		// A reconnect brings fresh snapshots; allow a new learn.get meanwhile.
		if (!online) asked.clear();
		notify();
	});
}
