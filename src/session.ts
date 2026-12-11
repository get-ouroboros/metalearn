// How a metalearn session is put together from upstream's parts: one role (the Tutor) on upstream's Session with the
// loop turned off, the backend factory, the saved-session store and transcript saving, and opening a workspace's session.

import { mkdirSync } from "node:fs";
import {
	type Backend,
	type BackendFactory,
	type Effort,
	type FeedbackStore,
	loadHistory,
	loadSaved,
	newSessionId,
	parseModelSpec,
	type RoleOption,
	type SavedHistory,
	type SavedSession,
	Session,
	type SessionFork,
	SessionManager,
	SessionStore,
} from "@get-ouroboros/ouroboros-server";
import { TUTOR } from "./defaults.ts";
import { redactHistory, redacting, withSend } from "./redact.ts";
import { type CodeMode, createTutorBackend, scratchDir, type TutorBackendOptions } from "./tutor-backend.ts";
import { type LearnStoreApi, openClosedBook } from "./types.ts";

/** The title of a session outside any workspace. */
export const LOBBY_TITLE = "Welcome";

export interface TutorConfig {
	/** `claude:<model id>`. */
	spec: string;
	effort: Effort;
}

export interface SessionDeps {
	store: LearnStoreApi;
	tutor: TutorConfig;
	yolo: boolean;
	/** Whether the tutor runs code (default "sandbox"). */
	code?: CodeMode;
	/** Where sessions are saved (<home>/sessions). */
	sessionsDir: string;
	/** Every session's saved-session store, filled as sessions are built, so all of them can be flushed on exit. */
	stores: SessionStores;
	onNotice?: (text: string) => void;
	onSaveError?: (e: Error) => void;
	/** Where the tutor's feedback about the harness goes, and where list_feedback reads it back. Without it the tutor
	 *  gets no feedback tool. */
	feedback?: Pick<FeedbackStore, "add" | "list">;
	/** Makes the tutor's backends (tests). Default: createTutorBackend. */
	createTutor?: (opts: TutorBackendOptions) => Backend;
}

/** The saved-session stores of every session built (closed ones too), so their transcripts can be flushed on removal,
 *  on a crash and on shutdown. The map stays inside. */
export class SessionStores {
	private readonly stores = new Map<string, SessionStore>();
	constructor(private readonly onSaveError?: (e: Error) => void) {}

	add(store: SessionStore) {
		this.stores.set(store.id, store);
	}

	get(id: string): SessionStore | undefined {
		return this.stores.get(id);
	}

	/** Writes one session's transcript, or every session's. A failed write goes to onSaveError, never throws. */
	flushHistory(id?: string) {
		for (const s of id === undefined ? this.stores.values() : [this.stores.get(id)]) save({ onSaveError: this.onSaveError }, () => s?.flushHistory());
	}

	/** The ids of the sessions that have a conversation worth resuming. */
	startedSessionIds(): string[] {
		return [...this.stores.values()].filter((s) => s.started).map((s) => s.id);
	}
}

/** What a resumed (or forked) session continues from. */
export interface ResumeState {
	/** The tutor's backend session to continue. */
	sessionId?: string;
	/** That session's cumulative cost in USD as of its last result: the baseline that makes the first resumed turn's cost
	 *  known. Absent for a fork, whose cost is unknown. */
	costUsd?: number;
	/** The saved transcript the page shows as before. */
	restore?: SavedHistory;
	/** The model and effort the tutor ran with. */
	role?: { spec: string; effort?: Effort };
	/** Whether the session had permission prompts off (/yolo). Absent for a fork, which does not inherit it. */
	yolo?: boolean;
}

/** Runs a save and reports a failure through onSaveError instead of throwing: a full disk must not end a turn. */
export function save(deps: Pick<SessionDeps, "onSaveError">, fn: () => void) {
	try {
		fn();
	} catch (e) {
		deps.onSaveError?.(e as Error);
	}
}

/** The tutor role from the config, or from a saved session's role when it is a Claude model. */
export function tutorRole(config: TutorConfig, saved?: ResumeState["role"]): RoleOption {
	const useSaved = saved && parseModelSpec(saved.spec).kind === "claude";
	return { id: TUTOR, label: "Tutor", spec: useSaved ? saved.spec : config.spec, effort: (useSaved ? saved.effort : undefined) ?? config.effort };
}

/** Sent as the error of a /btw question asked during a closed-book test. */
export const SIDE_REFUSED = 'Side questions are paused during a closed-book test. Submit it (or choose "I don\'t know") and ask again.';

/** A side chat backend whose `send` throws while the workspace has an open closed-book widget. Creating it never throws:
 *  upstream also creates side backends to probe models. */
function pausedDuringClosedBook<B extends Backend>(backend: B, closedBookOpen: () => boolean): B {
	return withSend(backend, async (prompt, onEvent, images) => {
		if (closedBookOpen()) throw new Error(SIDE_REFUSED);
		return backend.send(prompt, onEvent, images);
	});
}

/** The backend factory upstream's Session calls for the tutor and its side chats. The resumed session (id and cost) goes to the first
 *  tutor backend only; the tutor's cumulative cost is saved as it changes (a side chat's is not). Other kinds are refused; the session declares kinds: ["claude"], so the model list never asks. */
export function backendFactory(deps: SessionDeps, id: string, cwd: string, store: SessionStore, resume?: Pick<ResumeState, "sessionId" | "costUsd">): BackendFactory {
	const make = deps.createTutor ?? createTutorBackend;
	// A workspace session's tutor runs in <workspace>/scratch (the sandbox makes its cwd writable), whatever the code
	// mode, so the Claude transcript folder stays the same when flags change. The lobby keeps the session's cwd.
	const workspaceId = deps.store.workspaceByDir(cwd)?.id;
	const backendCwd = workspaceId ? scratchDir(cwd) : cwd;
	const { feedback } = deps;
	// Tutor turns only, not side chats. A failed save throws, so the agent is told its feedback was not recorded.
	const onFeedback: TutorBackendOptions["onFeedback"] = feedback && ((report) => void feedback.add({ ...report, sessionId: id, cwd }));
	const listFeedback: TutorBackendOptions["listFeedback"] = feedback && (() => feedback.list());
	let first = true;
	return (kind, { side, ...o }) => {
		if (kind !== "claude") throw new Error(`metalearn runs Claude models only, so "${kind}:${o.model}" can't be used for the tutor.`);
		if (workspaceId) mkdirSync(backendCwd, { recursive: true });
		const common = { ...o, cwd: backendCwd, workspaceId, store: deps.store, sessionId: id, onNotice: deps.onNotice };
		if (side) return pausedDuringClosedBook(redacting(make({ ...common, side: true })), () => !!workspaceId && !!openClosedBook(deps.store.listWidgets(workspaceId, { status: "open" })));
		const resumed = first ? resume : undefined;
		first = false;
		return redacting(make({
			...common,
			code: deps.code,
			resumeSessionId: resumed?.sessionId,
			resumeCostUsd: resumed?.costUsd,
			onSessionCost: (usd) => save(deps, () => store.setSessionCost(TUTOR, usd)),
			onSessionId: (sid) => {
				save(deps, () => store.setSessionId(TUTOR, sid));
				// A workspace session that has a conversation is the one to reopen.
				if (sid) save(deps, () => ((w) => w && deps.store.setLastSession(w.id, id))(deps.store.workspaceByDir(cwd)));
			},
			...(onFeedback && { onFeedback }),
			...(listFeedback && { listFeedback }),
		}));
	};
}

/**
 * A session with its saved-session store (written as it changes) and transcript saving. `cwd` is the workspace folder
 * (default: the workspaces root, the lobby). `resume` only to continue a saved session or a fork.
 * Its builder signature is upstream's SessionBuilder with the resume state in place of a fork.
 */
export function buildSession(deps: SessionDeps, id: string, peers: () => string | undefined, cwd: string = deps.store.workspacesRoot, resume?: ResumeState): Session {
	const role = tutorRole(deps.tutor, resume?.role);
	// --yolo for every session, or a resumed session's own /yolo.
	const yolo = deps.yolo || !!resume?.yolo;
	const store = new SessionStore({ id, cwd, yolo, roles: { [TUTOR]: { spec: role.spec, effort: role.effort, sessionId: resume?.sessionId, costUsd: resume?.costUsd } } }, deps.sessionsDir);
	const session = new Session({
		create: backendFactory(deps, id, cwd, store, resume),
		parseSpec: parseModelSpec,
		cwd,
		roles: [role],
		features: { loop: false },
		kinds: ["claude"],
		yolo,
		// The workspace's name, with no model call; the lobby is "Welcome".
		generateTitle: async (_text, dir) => deps.store.workspaceByDir(dir)?.name ?? LOBBY_TITLE,
		restore: resume?.restore && { ...resume.restore, events: redactHistory(resume.restore.events) },
		peers,
	});
	const savedHistory = () => ({ title: session.title, lastTask: session.lastTask, events: session.history() });
	session.subscribe((e) => {
		if (e.type === "state")
			save(deps, () => {
				store.setYolo(e.state.yolo);
				store.update(e.state.roles);
			});
		store.scheduleHistory(savedHistory);
	});
	deps.stores.add(store);
	return session;
}

/**
 * What session `id`'s tutor is told about other sessions of the same workspace; undefined when there are none (and in
 * the lobby). Replaces SessionManager.peerNote, whose wording is about coding agents editing and committing files.
 * Every session of a workspace has its name as title, so the peers are told apart by whether they are busy.
 */
export function peerNote(sessions: Pick<SessionManager, "all">, lobby: string, id: string): string | undefined {
	const self = sessions.all().find((e) => e.id === id);
	if (!self || self.session.cwd === lobby) return undefined;
	const peers = sessions.all().filter((e) => e.id !== id && e.session.cwd === self.session.cwd && (e.session.busy || e.session.title));
	if (!peers.length) return undefined;
	const busy = peers.filter((e) => e.session.busy).length;
	return (
		`<system-reminder>\nOther metalearn sessions of this same workspace are open (${peers.length}${busy ? `, ${busy} busy` : ""}) and share its progress: skill map, levels, widgets, attempts. ` +
		"Call `workspace_status` before you act so you build on what they recorded, and do not repeat a widget that is already open or was just graded.\n</system-reminder>"
	);
}

/** upstream's SessionBuilder for a manager: forks continue the source's conversation. */
export function sessionBuilder(deps: SessionDeps, sessions: () => SessionManager) {
	return (id: string, _peers: () => string | undefined, cwd?: string, fork?: SessionFork) => {
		const resume: ResumeState | undefined = fork && { sessionId: fork.resume[TUTOR], restore: fork.restore, role: fork.roles[TUTOR] };
		return buildSession(deps, id, () => peerNote(sessions(), deps.store.workspacesRoot, id), cwd, resume);
	};
}

/** The process's session manager. It has no workspace root, so the page shows no folder groups or "Open folder…"
 *  (/open only flashes an error; see HANDOFF.md): sessions go into a learning workspace's folder only through openWorkspace and resumeSession. */
export function createSessionManager(deps: SessionDeps): SessionManager {
	const sessions: SessionManager = new SessionManager(sessionBuilder(deps, () => sessions), newSessionId);
	sessions.subscribe((e) => {
		if (e.type === "removed") deps.stores.flushHistory(e.id);
	});
	closeSideChatsOnClosedBook(deps.store, sessions);
	return sessions;
}

/**
 * When a closed-book test opens in a workspace, closes the /btw side chats of its live sessions: an open side chat's
 * drawer still shows its earlier answers, and one already answering would keep going. Tracks the open test's id, so a
 * later write while the same test is open leaves a side chat's refusal on screen.
 */
export function closeSideChatsOnClosedBook(store: LearnStoreApi, sessions: Pick<SessionManager, "all">): () => void {
	const openTest = new Map<string, number>();
	return store.subscribe((workspaceId) => {
		if (!workspaceId) return;
		const id = openClosedBook(store.listWidgets(workspaceId, { status: "open" }))?.id;
		if (id === undefined) {
			openTest.delete(workspaceId);
			return;
		}
		if (openTest.get(workspaceId) === id) return;
		openTest.set(workspaceId, id);
		for (const e of sessions.all()) if (store.workspaceByDir(e.session.cwd)?.id === workspaceId) void e.session.btwClose(TUTOR).catch(() => {});
	});
}

type Sessions = Pick<SessionManager, "all" | "add">;

/** Re-adds saved session `id` under `dir` (undefined: the lobby) with its tutor's conversation and transcript restored. */
function addSaved(deps: SessionDeps, sessions: Sessions, id: string, saved: SavedSession, dir: string | undefined): { sessionId: string } {
	const resume: ResumeState = { sessionId: saved.roles[TUTOR]?.sessionId, costUsd: saved.roles[TUTOR]?.costUsd, restore: loadHistory(id, deps.sessionsDir), role: saved.roles[TUTOR], yolo: saved.yolo };
	const entry = sessions.add(id, (sid, _peers, cwd) => buildSession(deps, sid, () => peerNote(sessions, deps.store.workspacesRoot, sid), cwd, resume), dir);
	return { sessionId: entry.id };
}

/**
 * Resumes saved session `id`, which must have run in a workspace's folder or in the lobby (its tutor's conversation
 * and transcript restored). Throws a sentence when it is already live, cannot be loaded or belongs elsewhere.
 */
export function resumeSession(deps: SessionDeps, sessions: Sessions, id: string): { sessionId: string } {
	if (sessions.all().some((e) => e.id === id)) throw new Error(`session ${id} is already open`);
	const saved = loadSaved(id, deps.sessionsDir, [TUTOR]);
	if (saved.cwd === deps.store.workspacesRoot) return addSaved(deps, sessions, id, saved, undefined);
	const ws = deps.store.workspaceByDir(saved.cwd);
	if (!ws) throw new Error(`saved session ${id} belongs to ${saved.cwd}, which is not a workspace`);
	return addSaved(deps, sessions, id, saved, deps.store.dirOf(ws.id));
}

/**
 * Opens a workspace's session: its live one, else the latest saved one (its tutor's conversation and transcript
 * restored), else a new one in the workspace folder. Throws a sentence when the workspace does not exist.
 */
export function openWorkspace(deps: SessionDeps, sessions: Sessions, workspaceId: string): { sessionId: string } {
	if (!deps.store.workspace(workspaceId)) throw new Error(`There is no workspace "${workspaceId}".`);
	const dir = deps.store.dirOf(workspaceId);
	// A deleted folder comes back empty, so the session is recognised as the workspace's (workspaceByDir needs it).
	mkdirSync(dir, { recursive: true });
	const live = sessions.all().find((e) => deps.store.workspaceByDir(e.session.cwd)?.id === workspaceId);
	if (live) return { sessionId: live.id };

	const last = deps.store.lastSession(workspaceId);
	if (last && !sessions.all().some((e) => e.id === last)) {
		try {
			const saved = loadSaved(last, deps.sessionsDir, [TUTOR]);
			if (deps.store.workspaceByDir(saved.cwd)?.id !== workspaceId) throw new Error(`saved session ${last} belongs to ${saved.cwd}`);
			return addSaved(deps, sessions, last, saved, dir);
		} catch (e) {
			// An unreadable or mismatched saved session must not stop the workspace from opening.
			deps.onNotice?.(`could not resume the saved session of ${workspaceId}: ${(e as Error).message}`);
		}
	}
	return { sessionId: sessions.add(newSessionId(), undefined, dir).id };
}
