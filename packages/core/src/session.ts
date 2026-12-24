// How a metalearn session is put together from upstream's parts: one role (the Tutor) on upstream's Session with the
// loop turned off, the backend factory, the saved-session store and transcript saving, and opening a workspace's session.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	type BackendFactory,
	type FeedbackStore,
	loadHistory,
	loadSaved,
	type ManagedSession,
	newSessionId,
	parseModelSpec,
	type RoleOption,
	type SavedHistory,
	type SavedSession,
	Session,
	type SessionFork,
	SessionManager,
	SessionStore,
	type ApiUsage,
	generateTitle as upstreamGenerateTitle,
} from "@get-ouroboros/ouroboros-core";
import type { Backend, Effort, FixedRole } from "@get-ouroboros/ouroboros-protocol";
import { noteCourseChanges } from "./course-note.ts";
import { TUTOR } from "./defaults.ts";
import { noteExerciseSettings } from "./exercise-note.ts";
import { type AgyToolBridge, agyKey } from "./agy-tools.ts";
import { redactHistory, redacting } from "./redact.ts";
import { type AgyTutorBackendOptions, type CodeMode, createAgyTutorBackend, createTutorBackend, forcedModelId, isOpenCodeModel, noOpenCode, OPENCODE_REFUSED, scratchDir, type TutorBackendOptions } from "./tutor-backend.ts";
import { type LearnStoreApi, openClosedBook } from "@get-ouroboros/metalearn-protocol";
import { type CallRegistry, noteVoiceCall } from "./voice.ts";

/** The title of a session outside any workspace. */
export const LOBBY_TITLE = "Welcome";

/** The title of a lobby chat that is a course's planner (LearnStoreApi.linkPlanner, createFromPlan). */
export const PLANNER_TITLE = "Planner";

/** The system prompt for a lobby session's title: the first message is a learner's to the course Planner. Like
 *  upstream's TITLE_PROMPT, but the title names the course being planned. */
export const PLAN_TITLE_PROMPT =
	"Write a 2–6 word title for the course being planned, from the message in <task> tags. The message is addressed to a course Planner: " +
	"do not answer it or comment on it. The title names the subject of the course, such as \"Linear algebra basics\". " +
	"Images sent with the message are part of it: use them to tell what the course is about. Files attached to it are listed by name. " +
	"If the message names no subject (a greeting such as \"hi\"), reply with \"New course\". " +
	"Reply with the title only, no quotes or trailing punctuation.";

export interface TutorConfig {
	/** `claude:<model id>` (or a bare id), or `agy:<model id>` where the host sets `SessionDeps.agy`. */
	spec: string;
	effort: Effort;
}

export interface SessionDeps {
	store: LearnStoreApi;
	tutor: TutorConfig;
	yolo: boolean;
	/** Whether tool calls that need approval may be put to the learner; default true. False: none is ever shown, such a
	 *  call is denied, and a saved session's own /yolo is not restored. */
	permissionPrompts?: boolean;
	/** Whether the claude CLI's user settings and skills load for the tutor; default true. */
	userSettings?: boolean;
	/** Whether `owner` (undefined in single-user use) may author courses, asked at each query; default: everyone may. */
	canAuthor?: (owner: string | undefined) => boolean;
	/** Whether the lobby Planner's work shows for `owner`: its summarized thinking, narration and full tool calls (inputs and
	 *  outputs) on the page and in its replayed transcript. Asked at each query; only for an owner who may author (canAuthor);
	 *  default: off. Workspace tutors and side chats are always redacted. The Planner has no answer keys. */
	showPlannerWork?: (owner: string | undefined) => boolean;
	/** Whether host terminal exercises are on for the owner, asked at each query (default: yes). A chat that is already
	 *  running keeps the system prompt it started with, so its tutor learns of a change through a note in front of its next turn. */
	hostTerminal?: (owner: string | undefined) => boolean;
	/** Whether the tutor runs code (default "sandbox"). */
	code?: CodeMode;
	/** Whether terminal exercises may run in the learner's browser VM (default false; independent of `code`). */
	vm?: boolean;
	/** The chats in a voice call: a workspace tutor is told about its own call (voice.ts, noteVoiceCall). */
	voiceCalls?: Pick<CallRegistry, "active">;
	/** Where sessions are saved (<home>/sessions). */
	sessionsDir: string;
	/** Every session's saved-session store, filled as sessions are built, so all of them can be flushed on exit. */
	stores: SessionStores;
	onNotice?: (text: string) => void;
	onSaveError?: (e: Error) => void;
	/** Where the tutor's feedback about the harness goes, and where list_feedback reads it back. Without it the tutor
	 *  gets no feedback tool. */
	feedback?: Pick<FeedbackStore, "add" | "list">;
	/** The feedback store of a user, used instead of `feedback` for the sessions they own (multi-user hosts). */
	feedbackFor?: (owner: string) => Pick<FeedbackStore, "add" | "list">;
	/** Makes the tutor's backends (tests). Default: createTutorBackend. */
	createTutor?: (opts: TutorBackendOptions) => Backend;
	/** Serves the tutor's tools to agy over HTTP (the server sets its base once it listens). When set, `agy:<id>` models
	 *  may run the tutor, its /btw side chats and the lobby Planner; without it only Claude models can. */
	agy?: AgyToolBridge;
	/** Makes the tutor's agy backends (tests). Default: createAgyTutorBackend. */
	createAgyTutor?: (opts: AgyTutorBackendOptions) => Backend;
	/** Added to the environment of every query of the tutor and its side chats. A function is asked at each query, with
	 *  the session's owner (undefined in single-user use). */
	env?: Record<string, string> | ((owner: string | undefined) => Record<string, string> | undefined);
	/** The model and effort the tutor must use for `owner`, read at every real query: they win over the session's own
	 *  (saved or chosen on the page). `model` is `claude:<id>` or a bare id. (`tutor` above is the default config.) */
	forceTutor?: (owner: string | undefined) => { model?: string; effort?: Effort } | undefined;
	/** Called once per Claude API response of the tutor, its side chats and the lobby Planner, with the session's owner. */
	onUsage?: (owner: string | undefined, usage: ApiUsage) => void;
	/** The most live sessions one owner may have in one workspace (lobby sessions never count); default: no cap.
	 *  newWorkspaceChat and forks (sessionBuilder, assertCanFork) are refused at it; opening a workspace never exceeds it. */
	maxChatsPerWorkspace?: number;
	/** Writes a lobby planning session's title (tests). Default: upstream's generateTitle. */
	generateTitle?: typeof upstreamGenerateTitle;
	/** The largest non-image file a message may attach for `owner`, in bytes, asked at each message so a changed setting
	 *  applies at once (the Settings page's maxUploadMB). Default: upstream's MAX_FILE_BYTES. */
	maxFileBytes?: (owner: string | undefined) => number;
}

/** Makes live session `id`'s tutor fix what `forceTutor` says for its owner now (Session.setFixed), so a host that
 *  changes a member's tutor while their session lives (an admin's edit) reaches the pickers and the refusals at once.
 *  Cheap and idempotent: setFixed does nothing when the fix is unchanged. Call it where a session is used (a client
 *  connects, a message arrives). Does nothing without `forceTutor` or for a session that is gone. True when the fix
 *  changed (setFixed then broadcast the new state to the session's subscribed sockets). */
export function syncTutorFixed(deps: Pick<SessionDeps, "forceTutor">, sessions: Pick<SessionManager, "all">, id: string): boolean {
	if (!deps.forceTutor) return false;
	const e = sessions.all().find((x) => x.id === id);
	if (!e) return false;
	const was = JSON.stringify(e.session.snapshot().roles[TUTOR]?.fixed);
	e.session.setFixed(TUTOR, tutorFixed(deps.forceTutor(e.owner)));
	return JSON.stringify(e.session.snapshot().roles[TUTOR]?.fixed) !== was;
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

/** The tutor role from the config, or from a saved session's role when it is a Claude model (or an agy one, with
 *  `agy`: the host serves agy models); a forced model or effort (Claude only) wins over both, so the page shows what the
 *  tutor will use. */
export function tutorRole(config: TutorConfig, saved?: ResumeState["role"], forced?: { model?: string; effort?: Effort }, agy = false): RoleOption {
	const savedKind = saved && parseModelSpec(saved.spec).kind;
	const useSaved = saved && (savedKind === "claude" || (agy && savedKind === "agy" && !isOpenCodeModel(saved.spec)));
	const model = forcedModelId(forced?.model);
	const fixed = tutorFixed(forced);
	return {
		...(fixed && { fixed }),
		id: TUTOR,
		label: "Tutor",
		spec: model ? `claude:${model}` : useSaved ? saved.spec : config.spec,
		effort: forced?.effort ?? (useSaved ? saved.effort : undefined) ?? config.effort,
	};
}

/** RoleOption.fixed for a tutor whose model and/or effort the host fixes (as the backend applies it, so a blank or
 *  non-Claude model fixes nothing); undefined when neither is. */
function tutorFixed(forced?: { model?: string; effort?: Effort }): FixedRole | undefined {
	const model = !!forcedModelId(forced?.model);
	const effort = !!forced?.effort;
	if (model && effort) return { model: true, effort: true, reason: "The tutor's model and effort are set by your administrator." };
	if (model) return { model: true, reason: "The tutor's model is set by your administrator." };
	if (effort) return { effort: true, reason: "The tutor's effort is set by your administrator." };
	return undefined;
}

/** Sent as the error of a /btw question asked during a closed-book test. */
export const SIDE_REFUSED = 'Side questions are paused during a closed-book test. Submit it (or choose "I don\'t know") and ask again.';

/** Whether the Planner's work shows for this owner: the lobby only (no workspace), when the host asks for it and the owner may author. */
function showsPlannerWork(deps: Pick<SessionDeps, "showPlannerWork" | "canAuthor">, owner: string | undefined, workspaceId: string | undefined): boolean {
	return !workspaceId && !!deps.showPlannerWork?.(owner) && (deps.canAuthor?.(owner) ?? true);
}

/** The backend factory upstream's Session calls for the tutor and its side chats. The resumed session (id and cost) goes to the first
 *  tutor backend only; the tutor's cumulative cost is saved as it changes (a side chat's is not). Claude models run on
 *  createTutorBackend. With `deps.agy`, agy models run on createAgyTutorBackend: read-only, with the tutor's tools served
 *  through the bridge (key `<id>:tutor`, or `<id>:side` for a side chat); the session then declares kinds ["claude", "agy"],
 *  and upstream's model list probes agy with a side backend. Without it other kinds are refused, and the session declares
 *  kinds: ["claude"], so the model list never asks. */
export function backendFactory(deps: SessionDeps, id: string, cwd: string, store: SessionStore, resume?: Pick<ResumeState, "sessionId" | "costUsd">, owner?: string): BackendFactory {
	const make = deps.createTutor ?? createTutorBackend;
	const makeAgy = deps.createAgyTutor ?? createAgyTutorBackend;
	// A workspace session's tutor runs in <workspace>/scratch (the sandbox makes its cwd writable), whatever the code
	// mode, so the Claude transcript folder stays the same when flags change. The lobby keeps the session's cwd.
	const workspaceId = deps.store.workspaceByDir(cwd)?.id;
	const backendCwd = workspaceId ? scratchDir(cwd) : cwd;
	const feedback = owner !== undefined && deps.feedbackFor ? deps.feedbackFor(owner) : deps.feedback;
	// Tutor turns only, not side chats. A failed save throws, so the agent is told its feedback was not recorded.
	const onFeedback: TutorBackendOptions["onFeedback"] = feedback && ((report) => void feedback.add({ ...report, sessionId: id, cwd }));
	const listFeedback: TutorBackendOptions["listFeedback"] = feedback && (() => feedback.list());
	const { env, forceTutor } = deps;
	// Asked at each query, so the owner's current values apply from the next one.
	const { permissionPrompts, userSettings, canAuthor, hostTerminal, onUsage } = deps;
	const host: Pick<TutorBackendOptions, "env" | "forced" | "permissionPrompts" | "userSettings" | "canAuthor" | "hostTerminal" | "onApiUsage"> = {
		...(permissionPrompts !== undefined && { permissionPrompts }),
		...(userSettings !== undefined && { userSettings }),
		...(canAuthor && { canAuthor: () => canAuthor(owner) }),
		...(hostTerminal && { hostTerminal: () => hostTerminal(owner) }),
		...(env && { env: typeof env === "function" ? () => env(owner) : env }),
		...(forceTutor && { forced: () => forceTutor(owner) }),
		...(onUsage && { onApiUsage: (u: ApiUsage) => onUsage(owner, u) }),
	};
	// The lobby Planner only, asked at each query.
	const plannerWork = deps.showPlannerWork && !workspaceId ? () => showsPlannerWork(deps, owner, workspaceId) : undefined;
	let first = true;
	return (kind, { side, ...o }) => {
		const bridge = deps.agy;
		if (kind !== "claude" && !(kind === "agy" && bridge)) throw new Error(`metalearn runs Claude${deps.agy ? " and agy" : ""} models only, so "${kind}:${o.model}" can't be used for the tutor.`);
		// Upstream treats host MCP tools for agy only, so OpenCode can't call the tutor's tools. (The model list's probe uses
		// an agy model, so it is not affected.)
		if (kind === "agy" && isOpenCodeModel(o.model)) throw new Error(OPENCODE_REFUSED);
		if (workspaceId) mkdirSync(backendCwd, { recursive: true });
		const common = { ...o, cwd: backendCwd, workspaceId, owner, store: deps.store, sessionId: id, onNotice: deps.onNotice, ...host };
		// agy has no Claude-only options (env, forced, userSettings, onApiUsage), so it gets the shared ones only.
		const agyCommon = () => {
			const { env: _env, forced: _forced, userSettings: _userSettings, onApiUsage: _onApiUsage, hostTerminal: _hostTerminal, ...agyHost } = host;
			return { ...o, cwd: backendCwd, workspaceId, owner, store: deps.store, sessionId: id, onNotice: deps.onNotice, ...agyHost, bridge: bridge! };
		};
		if (side) {
			if (kind === "agy" && bridge) return redacting(noOpenCode(makeAgy({ ...agyCommon(), side: true, key: agyKey(id, true) })));
			return redacting(make({ ...common, side: true }));
		}
		const resumed = first ? resume : undefined;
		first = false;
		const isAgy = kind === "agy" && !!bridge;
		// A workspace's tutor learns of a change in the exercise settings through a note before its next turn. The tutor on
		// agy has no code and no host terminal, so its noter sees code off and hostTerminal false.
		const noter = workspaceId ? noteExerciseSettings({ store: deps.store, workspaceId, code: isAgy ? "off" : deps.code, vm: deps.vm, hostTerminal: isAgy ? () => false : host.hostTerminal }, resumed?.sessionId, deps.onNotice) : undefined;
		// It is also told of changes made to the course outside its chat.
		const course = workspaceId ? noteCourseChanges({ store: deps.store, workspaceId }, resumed?.sessionId, deps.onNotice) : undefined;
		// And that the learner is talking to it, while the chat is in a voice call.
		const voice = workspaceId && deps.voiceCalls ? noteVoiceCall(deps.voiceCalls, id) : undefined;
		const tutor = {
			vm: deps.vm,
			resumeSessionId: resumed?.sessionId,
			resumeCostUsd: resumed?.costUsd,
			onSessionCost: (usd: number) => save(deps, () => store.setSessionCost(TUTOR, usd)),
			onSessionId: (sid: string | undefined) => {
				noter?.onSessionId(sid);
				course?.onSessionId(sid);
				voice?.onSessionId(sid);
				save(deps, () => store.setSessionId(TUTOR, sid));
				// A workspace session that has a conversation is the one to reopen.
				if (sid) save(deps, () => ((w) => w && deps.store.setLastSession(w.id, id))(deps.store.workspaceByDir(cwd)));
			},
		};
		const backend = isAgy ? noOpenCode(makeAgy({ ...agyCommon(), ...tutor, key: agyKey(id, false) })) : make({ ...common, ...tutor, code: deps.code, ...(plannerWork && { showWork: plannerWork }), ...(onFeedback && { onFeedback }), ...(listFeedback && { listFeedback }) });
		const noted = noter ? noter.wrap(backend) : backend;
		const informed = course ? course.wrap(noted) : noted;
		return redacting(voice ? voice.wrap(informed) : informed, { show: plannerWork });
	};
}

/**
 * A session with its saved-session store (written as it changes) and transcript saving. `cwd` is the workspace folder
 * (default: the owner's lobby, the workspaces root without an owner). `resume` only to continue a saved session or a fork.
 * Its builder signature is upstream's SessionBuilder with the resume state in place of a fork.
 */
export function buildSession(deps: SessionDeps, id: string, peers: () => string | undefined, cwd?: string, resume?: ResumeState, owner?: string): Session {
	// The lobby is the owner's own folder, so users never share a cwd.
	cwd ??= deps.store.rootOf(owner);
	const role = tutorRole(deps.tutor, resume?.role, deps.forceTutor?.(owner), !!deps.agy);
	// A saved backend conversation continues only on the kind that made it: across kinds it starts afresh (the transcript,
	// yolo and the page's history stay).
	if (resume?.role && parseModelSpec(resume.role.spec).kind !== parseModelSpec(role.spec).kind) resume = { ...resume, sessionId: undefined, costUsd: undefined };
	// --yolo for every session, or a resumed session's own /yolo.
	const yolo = deps.permissionPrompts === false ? false : deps.yolo || !!resume?.yolo;
	const store = new SessionStore({ id, cwd, yolo, roles: { [TUTOR]: { spec: role.spec, effort: role.effort, sessionId: resume?.sessionId, costUsd: resume?.costUsd } } }, deps.sessionsDir);
	const session = new Session({
		create: backendFactory(deps, id, cwd, store, resume, owner),
		parseSpec: parseModelSpec,
		cwd,
		roles: [role],
		features: { loop: false, questions: false, suggestions: false, notifications: false, research: false, pullRequests: false },
		kinds: deps.agy ? ["claude", "agy"] : ["claude"],
		yolo,
		// A workspace's chat is titled with the workspace's name, with no model call. A lobby chat of an author is titled
		// for the course being planned, from its first message; a learner's lobby (no planning) stays "Welcome".
		generateTitle: async (text, dir, images, files) => {
			const workspace = deps.store.workspaceByDir(dir);
			if (workspace) return workspace.name;
			if (!(deps.canAuthor?.(owner) ?? true)) return LOBBY_TITLE;
			// Upstream's title query can't take the host's env or settingSources yet: a host that routes the tutor through
			// `env` or keeps user settings out gets no title model call, so it isn't bypassed. A test's generateTitle runs anyway.
			if (!deps.generateTitle && (deps.env || deps.userSettings === false)) return LOBBY_TITLE;
			const title = await (deps.generateTitle ?? upstreamGenerateTitle)(
				text,
				{ prompt: PLAN_TITLE_PROMPT, ...(deps.onUsage && { onApiUsage: (u: ApiUsage) => deps.onUsage?.(owner, u) }) },
				images,
				files,
			);
			return title ?? LOBBY_TITLE;
		},
		restore: resume?.restore && { ...resume.restore, events: redactHistory(resume.restore.events, { show: showsPlannerWork(deps, owner, deps.store.workspaceByDir(cwd)?.id) }) },
		peers,
		...(deps.maxFileBytes && { maxFileBytes: () => deps.maxFileBytes!(owner) }),
	});
	const savedHistory = () => session.transcript();
	session.subscribe((e) => {
		// Files sent in a planner chat join its draft files, before the message's turn starts.
		if (e.type === "user" && (e.source === "chat" || e.source === "steer") && e.files) addChatFiles(deps, id, cwd, e.files, owner);
		// A hidden harness message (placement start, a widget submission, a failed VM setup) never titles the session
		// upstream, so a workspace chat started by one would stay untitled, and its notifications would name no course.
		// Its title is the workspace's name anyway: set it when the first turn starts, before it can notify.
		if (e.type === "turn-start" && !session.title) {
			const workspace = deps.store.workspaceByDir(cwd);
			if (workspace) session.rename(workspace.name);
		}
		if (e.type === "state")
			save(deps, () => {
				store.setYolo(e.state.yolo);
				store.update(e.state.roles);
			});
		store.scheduleHistory(savedHistory);
	});
	deps.stores.add(store);
	// A course's planner chat without a title yet is named for what it is, not from its next message.
	if (!session.title && deps.store.lobbyOwner(cwd) && plannedCourse(deps.store, id)) session.rename(PLANNER_TITLE);
	// A session built (or restored) while a closed-book test is open starts with the side chat off.
	const workspaceId = deps.store.workspaceByDir(cwd)?.id;
	if (workspaceId && openClosedBook(deps.store.listWidgets(workspaceId, { status: "open" }))) void session.setSideChat(TUTOR, false, SIDE_REFUSED).catch(() => {});
	return session;
}

/** Adds a message's files to the draft files of lobby session `id`, for an owner who may author. Never throws. */
function addChatFiles(deps: SessionDeps, id: string, cwd: string, files: readonly { name: string; path: string }[], owner: string | undefined): void {
	try {
		if (deps.store.workspaceByDir(cwd) || !(deps.canAuthor?.(owner) ?? true)) return;
		for (const { name, path } of files) deps.store.addChatFile(id, { name, path }, owner);
	} catch (e) {
		deps.onNotice?.(`The attached files could not be added to the course plan: ${(e as Error).message}`);
	}
}

/** The course lobby session `id` is the planner of. A host's session id may be one that no plan can have. */
function plannedCourse(store: Pick<LearnStoreApi, "plan">, id: string): string | undefined {
	try {
		return store.plan(id)?.workspaceId;
	} catch {
		return undefined;
	}
}

/**
 * What session `id`'s tutor is told about other sessions of the same workspace; undefined when there are none (and in
 * the lobby). Replaces SessionManager.peerNote, whose wording is about coding agents editing and committing files.
 * Every session of a workspace has its name as title, so the peers are told apart by whether they are busy.
 */
export function peerNote(sessions: Pick<SessionManager, "all">, store: Pick<LearnStoreApi, "lobbyOwner">, id: string): string | undefined {
	const self = sessions.all().find((e) => e.id === id);
	if (!self || store.lobbyOwner(self.session.cwd) !== undefined) return undefined;
	const peers = sessions.all().filter((e) => e.id !== id && e.owner === self.owner && e.session.cwd === self.session.cwd && (e.session.busy || e.session.title));
	if (!peers.length) return undefined;
	const busy = peers.filter((e) => e.session.busy).length;
	return (
		`<system-reminder>\nOther metalearn sessions of this same workspace are open (${peers.length}${busy ? `, ${busy} busy` : ""}) and share its progress: skill map, levels, widgets, attempts. ` +
		"Call `workspace_status` before you act so you build on what they recorded, and do not repeat a widget that is already open or was just graded.\n</system-reminder>"
	);
}

/** upstream's SessionBuilder for a manager: forks continue the source's conversation. */
export function sessionBuilder(deps: SessionDeps, sessions: () => SessionManager) {
	return (id: string, _peers: () => string | undefined, cwd?: string, fork?: SessionFork, owner?: string) => {
		// Checked again here, synchronously before the manager adds the session: a fork awaits its source first, so two
		// forks (or a fork and a new chat) sent together would both pass a check made before that await.
		if (fork && cwd !== undefined) checkChatCap(deps, sessions(), deps.store.workspaceByDir(cwd)?.id, owner);
		const resume: ResumeState | undefined = fork && { sessionId: fork.resume[TUTOR], restore: fork.restore, role: fork.roles[TUTOR] };
		return buildSession(deps, id, () => peerNote(sessions(), deps.store, id), cwd, resume, owner);
	};
}

/** The process's session manager. It has no workspace root, so the page shows no folder groups, "Open folder…" or
 *  /open: sessions go into a learning workspace's folder only through openWorkspace and resumeSession. */
export function createSessionManager(deps: SessionDeps): SessionManager {
	const sessions: SessionManager = new SessionManager(sessionBuilder(deps, () => sessions), newSessionId);
	sessions.subscribe((e) => {
		// The open lobby chats are recorded to reopen them at the next launch (openStartSessions). closeAll emits no
		// "removed", so shutting down keeps them.
		if (e.type === "added") {
			const cwd = sessions.all().find((x) => x.id === e.id)?.session.cwd;
			if (cwd !== undefined && deps.store.lobbyOwner(cwd)) save(deps, () => deps.store.addLobbyChat(e.id, e.owner));
		}
		if (e.type === "removed") {
			save(deps, () => deps.store.removeLobbyChat(e.id));
			deps.stores.flushHistory(e.id);
			// A closed session's tool URLs stop working.
			deps.agy?.remove(agyKey(e.id, false));
			deps.agy?.remove(agyKey(e.id, true));
		}
	});
	pauseSideChatsOnClosedBook(deps.store, sessions);
	return sessions;
}

/**
 * Keeps the /btw side chat of a workspace's live sessions off (Session.setSideChat) while a closed-book test is open,
 * and on again once none is: the page drops /btw, an open side chat closes, and an answer in progress ends. Sessions
 * built while a test is open are set at build time (buildSession).
 */
export function pauseSideChatsOnClosedBook(store: LearnStoreApi, sessions: Pick<SessionManager, "all">): () => void {
	return store.subscribe((workspaceId) => {
		if (!workspaceId) return;
		const open = !!openClosedBook(store.listWidgets(workspaceId, { status: "open" }));
		for (const e of sessions.all()) if (store.workspaceByDir(e.session.cwd)?.id === workspaceId) void e.session.setSideChat(TUTOR, !open, open ? SIDE_REFUSED : undefined).catch(() => {});
	});
}

type Sessions = Pick<SessionManager, "all" | "add">;
type DeleteSessions = Pick<SessionManager, "all" | "add" | "close" | "closeOwner">;

/** Re-adds saved session `id` for `owner` under `dir` (undefined: the owner's lobby) with its tutor's conversation and transcript restored. */
function addSaved(deps: SessionDeps, sessions: Sessions, id: string, saved: SavedSession, dir: string | undefined, owner: string | undefined): { sessionId: string } {
	const resume: ResumeState = { sessionId: saved.roles[TUTOR]?.sessionId, costUsd: saved.roles[TUTOR]?.costUsd, restore: loadHistory(id, deps.sessionsDir), role: saved.roles[TUTOR], yolo: saved.yolo };
	const entry = sessions.add(id, (sid, _peers, cwd, _fork, o) => buildSession(deps, sid, () => peerNote(sessions, deps.store, sid), cwd, resume, o), dir, undefined, owner);
	return { sessionId: entry.id };
}

/**
 * Resumes saved session `id`, which must have run in a workspace's folder or in the lobby (its tutor's conversation
 * and transcript restored). Throws a sentence when it is already live, cannot be loaded or belongs elsewhere.
 */
export function resumeSession(deps: SessionDeps, sessions: Sessions, id: string): { sessionId: string } {
	if (sessions.all().some((e) => e.id === id)) throw new Error(`session ${id} is already open`);
	const saved = loadSaved(id, deps.sessionsDir, [TUTOR]);
	// Any owner's lobby: the owner is the one whose folder it is.
	const lobby = deps.store.lobbyOwner(saved.cwd);
	if (lobby) return addSaved(deps, sessions, id, saved, undefined, lobby.owner);
	const ws = deps.store.workspaceByDir(saved.cwd);
	if (!ws) throw new Error(`saved session ${id} belongs to ${saved.cwd}, which is not a workspace`);
	return addSaved(deps, sessions, id, saved, deps.store.dirOf(ws.id), ws.owner);
}

/** Reopens a recorded lobby chat of `owner` under its id: its saved session, or, when it never had a conversation, a
 *  blank one if it was the viewed chat or has files attached. Otherwise, and when its saved session can't be resumed
 *  (a blank one would overwrite it), it is forgotten. Never throws. */
function reopenLobbyChat(deps: SessionDeps, sessions: Sessions, { sessionId: id, viewed }: { sessionId: string; viewed: boolean }, owner: string | undefined): void {
	try {
		if (existsSync(join(deps.sessionsDir, `${id}.json`))) {
			const saved = loadSaved(id, deps.sessionsDir, [TUTOR]);
			// The folder must exist to be told apart from others (lobbyOwner).
			deps.store.rootOf(owner);
			const lobby = deps.store.lobbyOwner(saved.cwd);
			if (!lobby || lobby.owner !== owner) throw new Error(`saved session ${id} belongs to ${saved.cwd}`);
			addSaved(deps, sessions, id, saved, undefined, owner);
		} else if (viewed || deps.store.listDraftFiles(id).length) sessions.add(id, undefined, undefined, undefined, owner);
		else save(deps, () => deps.store.removeLobbyChat(id));
	} catch (e) {
		deps.onNotice?.(`could not resume session ${id}: ${(e as Error).message}`);
		save(deps, () => deps.store.removeLobbyChat(id));
	}
}

/**
 * Opens `owner`'s sessions at a launch, or at their first connection: the `resume` ids in order (after a /restart),
 * else their newest workspace's session; their open lobby chats, the viewed one first (the page shows the first session
 * when its URL names none); and a new lobby chat when that leaves them none. `resume` is for single-user use only.
 */
export function openStartSessions(deps: SessionDeps, sessions: Sessions, opts: { owner?: string; resume?: never } | { owner?: undefined; resume?: string[] } = {}): void {
	const { owner, resume = [] } = opts;
	const chats = deps.store.lobbyChats(owner);
	const live = (id: string) => sessions.all().some((e) => e.id === id);
	const first = chats.find((c) => c.viewed && !resume.includes(c.sessionId));
	if (first && !live(first.sessionId)) reopenLobbyChat(deps, sessions, first, owner);
	let resumed = 0;
	for (const id of resume) {
		if (live(id)) continue;
		try {
			resumeSession(deps, sessions, id);
			resumed++;
		} catch (e) {
			deps.onNotice?.(`could not resume session ${id}: ${(e as Error).message}`);
			// Forgotten if it is a recorded lobby chat, as in reopenLobbyChat.
			save(deps, () => deps.store.removeLobbyChat(id));
		}
	}
	if (!resumed) {
		// listWorkspaces is newest first.
		const latest = deps.store.listWorkspaces(owner)[0];
		if (latest) openWorkspace(deps, sessions, latest.id, owner);
	}
	for (const chat of chats) if (chat !== first && !resume.includes(chat.sessionId) && !live(chat.sessionId)) reopenLobbyChat(deps, sessions, chat, owner);
	if (!sessions.all(owner).length) sessions.add(newSessionId(), undefined, undefined, undefined, owner);
}

/** The live sessions of `owner` that are in workspace `workspaceId`'s folder, in the manager's order. */
export function workspaceChats(store: LearnStoreApi, sessions: Pick<SessionManager, "all">, workspaceId: string, owner: string | undefined): ManagedSession[] {
	return sessions.all().filter((e) => e.owner === owner && store.workspaceByDir(e.session.cwd)?.id === workspaceId);
}

/**
 * Opens a workspace's session: its live one, else the latest saved one (its tutor's conversation and transcript
 * restored), else a new one in the workspace folder. Throws a sentence when the workspace does not exist (or, with `principal`, is not theirs).
 */
export function openWorkspace(deps: SessionDeps, sessions: Sessions, workspaceId: string, principal?: string): { sessionId: string } {
	const ws = deps.store.workspace(workspaceId);
	// Someone else's workspace is reported like a missing one, so ids can't be probed.
	if (!ws || (principal !== undefined && ws.owner !== principal)) throw new Error(`There is no workspace "${workspaceId}".`);
	const dir = deps.store.dirOf(workspaceId);
	// A deleted folder comes back empty, so the session is recognised as the workspace's (workspaceByDir needs it).
	mkdirSync(dir, { recursive: true });
	const live = workspaceChats(deps.store, sessions, workspaceId, ws.owner)[0];
	if (live) return { sessionId: live.id };

	const last = deps.store.lastSession(workspaceId);
	if (last && !sessions.all().some((e) => e.id === last)) {
		try {
			const saved = loadSaved(last, deps.sessionsDir, [TUTOR]);
			if (deps.store.workspaceByDir(saved.cwd)?.id !== workspaceId) throw new Error(`saved session ${last} belongs to ${saved.cwd}`);
			return addSaved(deps, sessions, last, saved, dir, ws.owner);
		} catch (e) {
			// An unreadable or mismatched saved session must not stop the workspace from opening.
			deps.onNotice?.(`could not resume the saved session of ${workspaceId}: ${(e as Error).message}`);
		}
	}
	return { sessionId: sessions.add(newSessionId(), undefined, dir, undefined, ws.owner).id };
}

/**
 * Opens the planner chat of a workspace: a live one, else the latest saved one (resumed in the owner's lobby), else a
 * linked chat that never had a conversation (under its id), else a new one linked to the course. Throws a sentence when
 * the workspace does not exist (or, with `principal`, is not theirs).
 */
export function openPlanner(deps: SessionDeps, sessions: Sessions, workspaceId: string, principal?: string): { sessionId: string } {
	const ws = deps.store.workspace(workspaceId);
	if (!ws || (principal !== undefined && ws.owner !== principal)) throw new Error(`There is no workspace "${workspaceId}".`);
	// The folder must exist to be told apart from others (lobbyOwner).
	deps.store.rootOf(ws.owner);
	const planners = deps.store.plannersOf(workspaceId);
	const open = sessions.all();
	for (const id of planners) {
		const live = open.find((e) => e.id === id && e.owner === ws.owner);
		if (live && deps.store.lobbyOwner(live.session.cwd)) return { sessionId: id };
	}
	const closed = planners.filter((id) => !open.some((e) => e.id === id));
	const saved = (id: string) => existsSync(join(deps.sessionsDir, `${id}.json`));
	for (const id of closed.filter(saved)) {
		try {
			const session = loadSaved(id, deps.sessionsDir, [TUTOR]);
			const lobby = deps.store.lobbyOwner(session.cwd);
			if (!lobby || lobby.owner !== ws.owner) throw new Error(`saved session ${id} belongs to ${session.cwd}`);
			return addSaved(deps, sessions, id, session, undefined, ws.owner);
		} catch (e) {
			// An unreadable saved session is left as it is; the course still gets a planner.
			deps.onNotice?.(`could not resume the planner chat of ${workspaceId}: ${(e as Error).message}`);
		}
	}
	const blank = closed.find((id) => !saved(id));
	if (blank) return { sessionId: sessions.add(blank, undefined, undefined, undefined, ws.owner).id };
	const id = newSessionId();
	// Linked first, so whoever hears of the new session already sees it as a planner.
	deps.store.linkPlanner(id, workspaceId);
	return { sessionId: sessions.add(id, undefined, undefined, undefined, ws.owner).id };
}

/**
 * Deletes workspace `workspaceId` of `principal`: closes the owner's live chats in its folder (their transcripts are
 * saved as on any close and stay in sessions/), then removes the workspace, its folder and its progress. Its planner
 * chats stay open as ordinary planning chats. Throws a
 * sentence when the workspace does not exist (or, with `principal`, is not theirs).
 *
 * `replace: true` keeps the owner a session (for a page that stays connected): when these chats are all they have, a
 * fresh one opens in their lobby first. `replace: false` opens none: closeOwner closes all their sessions (and their
 * sockets; their next connection starts afresh through onFirstSession).
 *
 * Chats are closed by session id, not with SessionManager.closeFolder: that needs a workspace root, which metalearn's
 * manager does not have (it throws "Workspaces are not available."), and it would match the folder by cwd string
 * while workspaceChats matches by realpath. Without a root the manager lists no folders, so there is none to drop.
 */
export async function deleteWorkspace(deps: SessionDeps, sessions: DeleteSessions, workspaceId: string, principal: string | undefined, opts: { replace: boolean }): Promise<void> {
	const ws = deps.store.workspace(workspaceId);
	if (!ws || (principal !== undefined && ws.owner !== principal)) throw new Error(`There is no workspace "${workspaceId}".`);
	const dir = deps.store.dirOf(workspaceId);
	const closeAll = async (chats: ManagedSession[]) => {
		if (!chats.length) return;
		if (chats.length === sessions.all().filter((e) => e.owner === ws.owner).length) {
			// Everything they have is in this folder: close() would reopen one there, so end all or open a lobby one first.
			if (!opts.replace && ws.owner !== undefined) {
				await sessions.closeOwner(ws.owner);
				return;
			}
			sessions.add(newSessionId(), undefined, undefined, undefined, ws.owner);
		}
		for (const e of chats) {
			// Closed meanwhile (the learner closed it, or another delete did): close() would throw "No session".
			if (!sessions.all().some((x) => x.id === e.id)) continue;
			await sessions.close(e.id, ws.owner);
		}
	};
	await closeAll(workspaceChats(deps.store, sessions, workspaceId, ws.owner));
	const planners = deps.store.plannersOf(workspaceId);
	deps.store.deleteWorkspace(workspaceId, ws.owner);
	// "Planner" names a course's planner; a chat without one is titled with its plan again.
	for (const e of sessions.all()) if (e.owner === ws.owner && planners.includes(e.id) && e.session.title === PLANNER_TITLE) e.session.rename(deps.store.plan(e.id)?.name ?? "");
	// A chat added during the awaits above is left in a folder that is gone: the row is gone too, so match by cwd.
	await closeAll(sessions.all().filter((e) => e.owner === ws.owner && e.session.cwd.replace(/\/+$/, "") === dir));
	rmSync(dir, { recursive: true, force: true });
}

/**
 * Opens a fresh session in a workspace's folder, next to its live ones (same tutor context; progress is per workspace).
 * Throws a sentence when the owner already has `deps.maxChatsPerWorkspace` live chats in the workspace, or when the
 * workspace does not exist (or, with `principal`, is not theirs).
 */
export function newWorkspaceChat(deps: SessionDeps, sessions: Sessions, workspaceId: string, principal?: string): { sessionId: string } {
	const ws = deps.store.workspace(workspaceId);
	if (!ws || (principal !== undefined && ws.owner !== principal)) throw new Error(`There is no workspace "${workspaceId}".`);
	const dir = deps.store.dirOf(workspaceId);
	mkdirSync(dir, { recursive: true });
	checkChatCap(deps, sessions, workspaceId, ws.owner);
	return { sessionId: sessions.add(newSessionId(), undefined, dir, undefined, ws.owner).id };
}

/** Throws the cap's sentence when a fork of live session `sessionId` would go over `deps.maxChatsPerWorkspace` (for a
 *  fast refusal before the fork copies its source; sessionBuilder checks again when it is added). */
export function assertCanFork(deps: Pick<SessionDeps, "store" | "maxChatsPerWorkspace">, sessions: Pick<SessionManager, "all">, sessionId: string): void {
	const from = sessions.all().find((e) => e.id === sessionId);
	if (from) checkChatCap(deps, sessions, deps.store.workspaceByDir(from.session.cwd)?.id, from.owner);
}

/** Throws a sentence when `owner` already has `deps.maxChatsPerWorkspace` live chats in workspace `workspaceId` (one
 *  they own); does nothing without a cap or a workspace. */
function checkChatCap(deps: Pick<SessionDeps, "store" | "maxChatsPerWorkspace">, sessions: Pick<SessionManager, "all">, workspaceId: string | undefined, owner: string | undefined): void {
	const max = deps.maxChatsPerWorkspace;
	if (max === undefined || workspaceId === undefined) return;
	const ws = deps.store.workspace(workspaceId);
	if (!ws || ws.owner !== owner || workspaceChats(deps.store, sessions, workspaceId, owner).length < max) return;
	throw new Error(`You have ${max} open ${max === 1 ? "chat" : "chats"} in "${ws.name}". Close a chat to start another.`);
}
