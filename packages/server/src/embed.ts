// Embedding API: runs metalearn inside another Bun process. Unlike the CLI (index.ts) this parses no flags, handles no
// keys or signals, prints nothing (warnings go to `onWarning`), never calls process.exit, and has no restart, updater
// or remote control. The host owns the process; call `stop()` to release everything metalearn opened.

import { join } from "node:path";
import {
	type ApiUsage,
	appHome,
	FeedbackStore,
	feedbackPath,
	parseModelSpec,
	sessionsDir as appSessionsDir,
	type SessionManager,
	SettingsStore,
	settingsPath,
} from "@get-ouroboros/ouroboros-core";
import { compiled } from "@get-ouroboros/ouroboros-core/compiled";
import type { Effort, FeedbackEntry, HostLink } from "@get-ouroboros/ouroboros-protocol";
import { startServer, type ServerOptions, WakeLock } from "@get-ouroboros/ouroboros-server";
import pkg from "../package.json" with { type: "json" };
import { metalearnWebDir } from "./web-dir.ts";
import { learnPage, voicePageCsp, type VoiceOptions } from "./page.ts";
import { vmPageCsp, vmPageHeaders } from "@get-ouroboros/metalearn-vm/server";
import {
	AgyToolBridge,
	APP_NAME,
	CallRegistry,
	elevenLabsClient,
	fixedKeyStore,
	secretsKeyStore,
	createSessionManager,
	createTerminalRunner,
	DEFAULTS,
	encodeOwner,
	LearnStore,
	resolveExerciseKnobs,
	deleteWorkspace,
	openWorkspace,
	openStartSessions,
	openPlanner,
	newWorkspaceChat,
	assertCanFork,
	type CodeMode,
	type SessionDeps,
	SessionStores,
	syncTutorFixed,
} from "@get-ouroboros/metalearn-core";


/** Maps a request to a user id (the principal), or undefined to refuse it (401): upstream's `authenticate`. */
export type AuthenticateFn = (req: Request) => string | undefined | Promise<string | undefined>;
/** The links to show a user in the page's sidebar: upstream's `links`. */
export type LinksFn = (owner: string | undefined) => HostLink[] | Promise<HostLink[]>;
/** The page's Content-Security-Policy directives: upstream's `contentSecurityPolicy`. */
export type CspFn = (directives: Record<string, string[]>) => Record<string, string[]>;
/** The page's response headers for a file: upstream's `pageHeaders`. */
export type PageHeadersFn = (headers: Record<string, string>, file: string) => Record<string, string>;
/** A client message and who sent it: upstream's `authorizeMessage`. */
export type AuthorizeMessageFn = (msg: { type: string; [key: string]: unknown }, ctx: { principal?: string; sessionId: string }) => unknown | Promise<unknown>;
/** Added to the environment of every query: a record, or a function of the session's owner. */
export type EnvOption = Record<string, string> | ((owner: string | undefined) => Record<string, string> | undefined);
/** The model and effort the tutor must use for an owner. */
export type TutorFn = (owner: string | undefined) => { model?: string; effort?: Effort } | undefined;
/** Receives each Claude API response's usage with the session's owner. */
export type UsageFn = (owner: string | undefined, usage: ApiUsage) => void;

/** `a` then `b`, each applied to what the one before returned; undefined when neither is given. */
function composed<T, A extends unknown[]>(a: ((x: T, ...rest: A) => T) | undefined, b: ((x: T, ...rest: A) => T) | undefined): ((x: T, ...rest: A) => T) | undefined {
	return a && b ? (x, ...rest) => b(a(x, ...rest), ...rest) : (a ?? b);
}

/** `make(principal)`, made on a principal's first call and returned again after. */
function perUser<T>(make: (principal: string) => T): (principal: string) => T {
	const made = new Map<string, T>();
	return (p) => {
		let v = made.get(p);
		if (v === undefined) made.set(p, (v = make(p)));
		return v;
	};
}

export interface MetalearnOptions {
	/** Where the workspaces, saved sessions, settings and feedback live. Default: $METALEARN_HOME, else ~/.metalearn
	 *  (upstream's appHome). When given, everything goes under it (sessions/, settings.json, feedback.jsonl) and the
	 *  METALEARN_*_DIR/_FILE environment variables are not consulted. */
	home?: string;
	/** Default 0: any free port. */
	port?: number;
	/** The `<label>.localhost` name the page is reached at. Default: a random one. */
	host?: string;
	/** The access token in the URL. Default: a random one. */
	token?: string;
	/** `claude:<model id>` or a bare Claude model id. Default: the CLI's. */
	model?: string;
	/** Default: the CLI's. */
	effort?: Effort;
	/** The tutor's own code running: "sandbox" (default), "open" (no OS sandbox) or "off" (no Bash, Write or Edit, no
	 *  scratch folder, no "Running code" prompt section). It affects nothing else: VM exercises (`vm`) stay available, and
	 *  only host terminal exercises (`terminal`) need it. */
	code?: CodeMode;
	/** Skip the tutor's permission prompts. Throws with `permissionPrompts: false`, which says no call is ever approved. */
	yolo?: boolean;
	/** Whether a tool call of the tutor, its side chats or the lobby Planner that needs approval may be put to the learner
	 *  on the page. Default true. False: no permission prompt ever reaches the page; such a call is denied, and the agent
	 *  is told "Tool calls that need approval are not allowed here.". Combined with `yolo` it throws, and a saved session's
	 *  own /yolo is not restored. (A /yolo typed in the page is upstream's: a host blocks it, e.g. setYolo in its gateway.) */
	permissionPrompts?: boolean;
	/** Whether the claude CLI's user settings and the skills in them load for the tutor, idle queries included. Default
	 *  true. False: none do (`settingSources: []`), so a shared host's own account settings never reach its users. */
	userSettings?: boolean;
	/** Whether `owner` (the principal from `authenticate`; undefined in single-user use) may author courses. Default:
	 *  everyone may. For one who may not: the page refuses learn.createFromPlan, learn.updateFromPlan, learn.openPlanner,
	 *  learn.addDraftFile and learn.removeDraftFile, hides the plan card's attachments and create button, and the lobby chat gets no plan tools
	 *  and no file reading (it tells them courses are given to them and appear in their workspace list). Courses made
	 *  through `store` by the host are unaffected. Choosing the model and effort per owner is `tutor`'s. */
	canAuthor?: (owner: string | undefined) => boolean;
	/** Whether `owner` (the principal from `authenticate`; undefined in single-user use) may leave (delete) a course from
	 *  the page. Default: everyone may. For one who may not: the page refuses learn.deleteWorkspace and hides the "Leave
	 *  course" action. A host that lets only some users leave, e.g. admins, passes `(u) => isAdmin(u)`. The host's own
	 *  `deleteWorkspace` is unaffected. */
	canLeave?: (owner: string | undefined) => boolean;
	/** Whether the page shows `owner`'s lobby Planner's work: its summarized thinking, its narration, and its tool calls
	 *  with their inputs and outputs (plan_get, plan_save, archive_extract, pdf_read, Read/Grep/Glob on the draft files). Default: false. `true`, or
	 *  a function returning true for an owner (the principal from `authenticate`; undefined in single-user use), shows it
	 *  live and when that owner reopens the planning chat; plan_save still shows as the plan card. Only an owner who
	 *  passes `canAuthor` has a Planner. Workspace tutors and /btw side chats are always redacted, so learners never see
	 *  reasoning or answer keys. Asked at each query. A host that shows it to admins only passes
	 *  `(u) => !!u && isAdmin(u)`. */
	showPlannerWork?: boolean | ((owner: string | undefined) => boolean);
	/** The most chats (live sessions) one user may have open in one course (workspace) at a time: a whole number of at
	 *  least 1. Default: no cap. A chat is open while its session is live (a lobby chat is not in a workspace and never
	 *  counts); closing a chat frees its slot, and each user's chats are counted separately. `learn.newChat` and `newChat`
	 *  are refused with a sentence ("You have 3 open chats in "Algebra". Close a chat to start another.") when the user is
	 *  at the cap, and so is a `forkSession` of a chat in a course that is. Opening a course (`learn.open`, `open`,
	 *  `learn.createFromPlan`) reuses a live chat and only starts one when there is none, so it never goes over the cap.
	 *  The cap is sent to the page as `maxPerWorkspace` of `learn.chats`, which also lists each user's open chats per
	 *  course. A cap lower than the chats already open (a lowered setting, or a session restored at start) refuses new ones
	 *  but closes none. */
	maxChatsPerWorkspace?: number;
	/** Adjusts the page's Content-Security-Policy directives, after metalearn's own (the VM's and voice calls', when on): given the
	 *  directives so far, returns the ones to send, e.g. to add a gateway's WebSocket origin to connect-src. Default:
	 *  metalearn's. */
	contentSecurityPolicy?: CspFn;
	/** Adjusts the page's response headers, after metalearn's own (the VM's cross-origin isolation, when it is on): given
	 *  the headers so far, returns the ones to send. Default: metalearn's. */
	pageHeaders?: PageHeadersFn;
	/** Whether host terminal exercises are on: the tutor's `environment: "host"` exercises, the learner's unsandboxed bash
	 *  in its scratch folder (`learn.run`). A function is asked with the owner at every query and every `learn.run`, so a
	 *  change applies from the next one; the tutor's prompt, `workspace_status`, `skill_map_save` and `show_exercise`
	 *  follow it, so while it is off the tutor sets only VM exercises (see `vm`), or none. A chat that already started
	 *  keeps the system prompt it was recorded with, so its tutor is told of a change in a hidden note in front of its
	 *  next turn. Default: true. Always off with
	 *  `code: "off"`, because the tutor prepares and inspects the scratch folder with its own tools (a function is not
	 *  asked). */
	terminal?: boolean | ((owner: string | undefined) => boolean);
	/** Lets the tutor set terminal exercises that run in an Alpine Linux VM in the learner's browser (`environment: "vm"`).
	 *  The server then serves the VM's image and package mirror under /ext/learn/ and its page policy allows WebAssembly
	 *  and blob: workers. Default: true, whatever `code` is: the exercises (setup, verify, vm_features, vm_nodes) run
	 *  entirely in the learner's browser, so they need none of the tutor's own tools. */
	vm?: boolean;
	/** Voice calls with the tutor, through ElevenLabs (speech to text in the learner's browser, text to speech proxied by
	 *  this server). `true`: the user enters their ElevenLabs API key in the page, and it is kept in the secure storage of
	 *  the account metalearn runs under; this throws with `authenticate` or `hosted`, as one keychain can't be shared by
	 *  different users. `{ apiKey }`: the host's key, used for every user and never sent to a page. Default: false. */
	voice?: boolean | { apiKey: string };
	/** Dev only: enables the page's /demo command (example VM exercises). Default: false. */
	demos?: boolean;
	/** Offers Google Antigravity (`agy:<id>`) models for the tutor, next to Claude's. Default: false. agy runs on this
	 *  machine with its own sign-in (the `agy` CLI, 1.5.5 or newer), read-only in its sandbox, so an agy tutor runs no code
	 *  and sets no host terminal exercises, but it can read files outside the workspace. It reaches the tutor's tools at
	 *  /ext/learn/mcp/ on 127.0.0.1, which needs no token or `authenticate` (an unguessable secret per chat is in the URL).
	 *  macOS only for now: on Linux the sandbox has its own loopback. */
	agy?: boolean;
	/** The built web UI. Default: @get-ouroboros/metalearn-web's dist. */
	webDir?: string;
	/** Where non-fatal problems go (a session that could not be saved, a failed background turn). Default: console.warn. */
	onWarning?: (message: string) => void;
	/** Makes the tutor's backends (and its side chats'), given the options metalearn built: a supported way to customise
	 *  them, e.g. `(o) => new ClaudeBackend({ ...tutorBackendOptions(o), configure: wrap(tutorBackendOptions(o).configure) })`,
	 *  or a fake in tests. Default: createTutorBackend (the Claude-backed tutor). */
	createTutor?: SessionDeps["createTutor"];
	/** Writes the title of an author's lobby (course planning) session from its first message, or a fake in tests.
	 *  Default: upstream's generateTitle, with a prompt for the course being planned. */
	generateTitle?: SessionDeps["generateTitle"];
	/** Added to the environment of every query of the tutor and its side chats, idle ones (model list) included, merged
	 *  over process.env. A function is asked at each query with the session's owner (undefined in single-user use). */
	env?: EnvOption;
	/** The model and effort the tutor must use for the owner, read at every real query: they win over the session's own,
	 *  saved or chosen on the page, and over `model` and `effort`. `model` is `claude:<id>` or a bare id.
	 *  The server refuses the page's changes of what is fixed (setModel, setEffort, and a chat or edit carrying another
	 *  model or effort); the pickers show it as fixed. Asked again when a client connects and before each message, so a
	 *  change made while a session lives (an admin's edit) reaches the session's pickers and refusals then; the model and
	 *  effort the tutor runs follow at its next query. */
	tutor?: TutorFn;
	/** Called once per Claude API response of the tutor, its /btw side chats and the lobby Planner (subagent and
	 *  `unattributed` remainders included), with the session's owner: the principal from `authenticate`, undefined in
	 *  single-user use. A throw is ignored. */
	onUsage?: UsageFn;
	/** Signs users in: maps a request to a user id (the principal), or undefined to refuse it (401). With it one process
	 *  serves many users, each seeing only their own workspaces, chats, plans, settings and feedback, and the access token
	 *  is not used. Without it metalearn is single-user. A host that builds courses or reads progress for a user goes
	 *  through `store` with that owner (`savePlan(sessionId, input, owner)` then `createFromPlan(sessionId)`,
	 *  `listWorkspaces(owner)`), opens their session with `open` and pushes messages with `publish`. */
	authenticate?: AuthenticateFn;
	/** With `authenticate`: whether `owner` sees the page's feedback panel (the agents' reports about the harness):
	 *  upstream's `feedbackVisible`, asked once when a client connects. A user who doesn't gets no feedback list, then or
	 *  on later changes, and their deleteFeedback and dismissFeedback are refused; their tutors' reports are still stored
	 *  in their own feedback.jsonl (read them with `listFeedback`). A throw counts as hidden. Default: everyone sees it.
	 *  Ignored without `authenticate`. */
	feedbackVisible?: (owner: string) => boolean;
	/** With `authenticate`: the folder holding a user's settings.json and feedback.jsonl. Default:
	 *  <home>/users/<the user id as a folder name, as under the workspaces root>. */
	userDir?: (principal: string) => string;
	/** For a server many people share (an embedding gateway): upstream's `startServer({ hosted: true })`, so the page can't
	 *  act on the host. The server refuses every host-wide message (restart, updates, remote access, `setSettings`,
	 *  `ntfyTest`, `listDirs`, `newSession` with a `cwd`, `setYolo`) and drops `hostWide` extensions; there are no host
	 *  settings, per-user ones included (no `settings` message, no phone notifications, no settings.json read), and no
	 *  wake lock keeps the host awake while sessions are busy. Feedback stays per user.
	 *  Default false. */
	hosted?: boolean;
	/** The host's own message policy: upstream's `authorizeMessage`, run for every client message after metalearn's (which
	 *  re-reads `tutor`'s fix and never refuses), with the same arguments; its verdict is the server's (undefined or true
	 *  lets the message through, an object with a string `type` replaces it, false or a throw refuses it). It runs before
	 *  the `hosted` refusals, so it sees host-wide messages too. Default: none. */
	authorizeMessage?: AuthorizeMessageFn;
	/** Links to the host's own pages (e.g. "Admin", "Courses", "Sign out"), shown in the page's sidebar: upstream's
	 *  `links`. Called once per connecting client with its principal (undefined in single-user use), so each user can get
	 *  their own; may be async. An `href` must be a same-origin path (`/admin`), others are dropped; `method: "post"`
	 *  makes the link a form POST. Default: none. */
	links?: LinksFn;
	/** The version shown in the sidebar after the app's name ("metalearn v1.2.0"): upstream's `version`. Default: this
	 *  package's version. */
	version?: string;
}

export interface Metalearn {
	/** The page's URL, token included. */
	url: string;
	host: string;
	port: number;
	token: string;
	store: LearnStore;
	/** @deprecated The manager of ouroboros-core; use `open`, `closeUser` and `publish`. */
	sessions: SessionManager;
	/** Opens (or reuses) the session of workspace `workspaceId` for `principal` (undefined in single-user use); throws a
	 *  sentence when the workspace is not theirs. */
	open(workspaceId: string, principal?: string): { sessionId: string };
	/** Opens a fresh chat (a new session) in workspace `workspaceId` for `principal` (undefined in single-user use), next to
	 *  its live ones: the same tutor context, and progress is shared. Throws a sentence when the workspace is not theirs
	 *  or `maxChatsPerWorkspace` is reached (what `learn.newChat` does). */
	newChat(workspaceId: string, principal?: string): { sessionId: string };
	/** Opens the planner chat of course `workspaceId` for `principal` (undefined in single-user use): a lobby session, its
	 *  live one, else the saved one, else a new one (what `learn.openPlanner` does, without its `canAuthor` check). Throws
	 *  a sentence when the workspace is not theirs. */
	openPlanner(workspaceId: string, principal?: string): { sessionId: string };
	/** Deletes workspace `workspaceId` of `principal` (undefined in single-user use): closes and saves that user's chats
	 *  in it, without opening a replacement (with `authenticate`; single-user use keeps a session), then removes the
	 *  workspace, its folder, progress, references and widgets. Connected pages get the updated learn.workspaces and
	 *  learn.chats, so the course drops out of the sidebar. Throws a sentence when the workspace is not theirs. It
	 *  ignores `canLeave`, which only limits the page. */
	deleteWorkspace(workspaceId: string, principal?: string): Promise<void>;
	/** Sends a message to every connected client, or with `principal` to that user's clients only. */
	publish(msg: { type: string }, principal?: string): void;
	/** The newest `limit` (default 100) feedback reports of `principal`'s agents, oldest first, whether or not
	 *  `feedbackVisible` shows them the panel; without `principal` (single-user use), the home store's. With
	 *  `authenticate` every user has their own store, so a principal is needed to read theirs. */
	listFeedback(principal?: string, limit?: number): FeedbackEntry[];
	/** Closes and saves every live session of `principal` and closes their open sockets, without opening a replacement;
	 *  the user's next connection starts afresh (their newest workspace's session, else a new lobby; the planning chats closed
	 *  here don't come back). To shut a user out,
	 *  make `authenticate` refuse them first, then call this: a connection already past `authenticate` may still open a
	 *  new session. */
	closeUser(principal: string): Promise<void>;
	/** Closes the server, the learner's shells and every session, saves the transcripts and releases the wake lock and
	 *  the store. Safe to call more than once. */
	stop(): Promise<void>;
}

/** Starts metalearn: opens the store, the first sessions (the newest workspace's and the planning chats left open, the
 *  one being viewed first; else a new lobby) and the server. With `authenticate` no session is opened at start: each
 *  user's first connection opens their own the same way. */
export async function startMetalearn(options: MetalearnOptions = {}): Promise<Metalearn> {
	const warn = options.onWarning ?? ((m: string) => console.warn(m));
	const maxChats = options.maxChatsPerWorkspace;
	if (maxChats !== undefined && (!Number.isSafeInteger(maxChats) || maxChats < 1)) throw new Error(`maxChatsPerWorkspace: ${String(maxChats)} is not a whole number of at least 1`);
	if (options.permissionPrompts === false && options.yolo) throw new Error("yolo: can't be combined with permissionPrompts: false; yolo approves every tool call, which that option exists to prevent");
	const voiceOption = options.voice ?? false;
	if (voiceOption === true && (options.authenticate || options.hosted)) throw new Error("voice: true keeps one ElevenLabs API key in this account's secure storage, which users can't share; with authenticate or hosted, pass voice: { apiKey } instead");
	if (typeof voiceOption === "object" && !voiceOption.apiKey?.trim()) throw new Error("voice: apiKey is empty");
	// vm is independent of code and on by default here, where its routes and headers are served; host terminals need code.
	const { code, vm, hostTerminal: hostTerminalOption } = resolveExerciseKnobs({ code: options.code, vm: options.vm ?? true, terminal: options.terminal });
	let spec = DEFAULTS.tutor.model;
	if (options.model !== undefined) {
		const { kind, model } = parseModelSpec(options.model.trim());
		if (kind !== "claude" || !model) throw new Error(`model: "${options.model}" is not a Claude model; use claude:<model id> or a bare Claude model id`);
		spec = model;
	}
	const home = options.home ?? appHome(APP_NAME);
	const paths = options.home
		? { sessionsDir: join(home, "sessions"), settings: join(home, "settings.json"), feedback: join(home, "feedback.jsonl") }
		: { sessionsDir: appSessionsDir(APP_NAME), settings: settingsPath(APP_NAME), feedback: feedbackPath(APP_NAME) };

	const store = new LearnStore(home);
	const stores = new SessionStores((e) => warn(`could not save the session: ${e.message}`));
	// The runner exists whenever host terminals could be on; a function decides per owner (and per call) whether they are,
	// and false (or code "off") tells the tutor they are off.
	const terminal = hostTerminalOption !== false ? createTerminalRunner() : undefined;
	const hostTerminal = typeof hostTerminalOption === "function" ? hostTerminalOption : hostTerminalOption ? undefined : () => false;
	const authenticate = options.authenticate;
	// A hosted server has no host settings and must not keep the host awake for its users' sessions.
	const hosted = options.hosted ?? false;
	const settings = hosted ? undefined : new SettingsStore(paths.settings);
	const wakeLock = settings && new WakeLock(settings.get());
	if (settings && wakeLock) settings.subscribe((s) => wakeLock.setSettings(s));
	let sessions: SessionManager | undefined;
	let server: ReturnType<typeof startServer> | undefined;
	let unpublish: (() => void) | undefined;
	let stopping: Promise<void> | undefined;
	const stop = () =>
		(stopping ??= (async () => {
			unpublish?.();
			server?.stop();
			terminal?.closeAll();
			await sessions?.closeAll();
			stores.flushHistory();
			wakeLock?.dispose();
			store.close();
		})());

	try {
		const feedback = new FeedbackStore(paths.feedback);
		// One settings and one feedback store per user, each made on first use: the server's and the tutor's feedback must
		// be the same instance, so a report is listed back at once. A hosted server has no settings, so none are made.
		const userDir = options.userDir ?? ((p: string) => join(home, "users", encodeOwner(p)));
		const settingsOf = perUser((p) => new SettingsStore(join(userDir(p), "settings.json")));
		const feedbackOf = perUser((p) => new FeedbackStore(join(userDir(p), "feedback.jsonl")));
		// agy reaches the tutor's tools over HTTP MCP on this server; the base is set once it is listening.
		const agy = options.agy ? new AgyToolBridge() : undefined;
		// The owner's attachment limit from their settings (the host's without authenticate), for the files of messages and
		// of courses. A hosted server has no settings, so both keep their defaults.
		const maxFileBytes = settings && ((owner: string | undefined) => (authenticate && owner !== undefined ? settingsOf(owner) : settings).get().maxUploadMB * 1024 * 1024);
		const voice: VoiceOptions | undefined = voiceOption
			? { keys: voiceOption === true ? secretsKeyStore() : fixedKeyStore(voiceOption.apiKey.trim()), client: elevenLabsClient(), calls: new CallRegistry() }
			: undefined;
		const deps: SessionDeps = {
			...(agy && { agy }),
			...(voice && { voiceCalls: voice.calls }),
			store,
			tutor: { spec: `claude:${spec}`, effort: options.effort ?? DEFAULTS.tutor.effort },
			yolo: options.yolo ?? false,
			permissionPrompts: options.permissionPrompts,
			userSettings: options.userSettings,
			canAuthor: options.canAuthor,
			...(options.showPlannerWork && { showPlannerWork: options.showPlannerWork === true ? () => true : options.showPlannerWork }),
			...(hostTerminal && { hostTerminal }),
			code,
			vm,
			sessionsDir: paths.sessionsDir,
			stores,
			onNotice: warn,
			onSaveError: (e) => warn(`could not save the session: ${e.message}`),
			feedback,
			...(authenticate && { feedbackFor: feedbackOf }),
			createTutor: options.createTutor,
			generateTitle: options.generateTitle,
			env: options.env,
			forceTutor: options.tutor,
			onUsage: options.onUsage,
			...(maxChats !== undefined && { maxChatsPerWorkspace: maxChats }),
			...(maxFileBytes && { maxFileBytes }),
		};
		// metalearn's own policy and headers (the VM's, voice calls'), then the host's.
		const csp = composed(composed(vm ? vmPageCsp : undefined, voice ? voicePageCsp : undefined), options.contentSecurityPolicy);
		const headers = composed<Record<string, string>, [file: string]>(vm ? vmPageHeaders : undefined, options.pageHeaders);
		const manager = (sessions = createSessionManager(deps));
		// metalearn's part never refuses: it re-reads the tutor's fix so the Session's own refusals use the current one.
		// The host's policy then decides.
		const hostAuthorize = options.authorizeMessage;
		const authorize: ServerOptions["authorizeMessage"] =
			options.tutor || hostAuthorize || maxChats !== undefined
				? (msg, ctx) => {
						if (options.tutor) syncTutorFixed(deps, manager, ctx.sessionId);
						// A fork is a new chat in the same course: refused at the cap before it copies its source (a throw refuses the
						// message); the session builder checks again when it is added, for forks sent together.
						if (maxChats !== undefined && msg.type === "forkSession") assertCanFork(deps, manager, ctx.sessionId);
						return hostAuthorize?.(msg, ctx);
					}
				: undefined;
		if (wakeLock) manager.subscribe(() => wakeLock.setBusy(manager.busy));
		// A user's first sessions: their newest workspace's and the planning chats they had open, else a new chat in their
		// own lobby.
		const openFirst = (principal?: string) => openStartSessions(deps, manager, { owner: principal });
		if (!authenticate) openFirst();
		const page = learnPage(store, { sessions: manager, terminal, ...(hostTerminal && { hostTerminal }), vm, demos: options.demos ?? false, openWorkspace: (id, principal) => openWorkspace(deps, manager, id, principal), newChat: (id, principal) => newWorkspaceChat(deps, manager, id, principal), openPlanner: (id, principal) => openPlanner(deps, manager, id, principal), ...(maxChats !== undefined && { maxChatsPerWorkspace: maxChats }), multiUser: !!authenticate, deleteWorkspace: (id, principal) => deleteWorkspace(deps, manager, id, principal, { replace: true }), canAuthor: options.canAuthor, canLeave: options.canLeave, ...(maxFileBytes && { maxFileBytes }), ...(agy && { agyTools: agy }), ...(voice && { voice }), onError: (e) => warn(e.message) });
		const s = (server = startServer({
			sessions: manager,
			port: options.port ?? 0,
			host: options.host,
			token: options.token,
			...(settings && wakeLock && { settings, wakeLock }),
			feedback,
			...(authenticate && { authenticate, onFirstSession: (p: string) => openFirst(p), ...(!hosted && { settingsFor: settingsOf }), feedbackFor: feedbackOf, ...(options.feedbackVisible && { feedbackVisible: options.feedbackVisible }) }),
			// The compiled executable serves the page it embeds, and startServer ignores webDir then.
			webDir: options.webDir ?? (compiled ? undefined : metalearnWebDir()),
			appName: APP_NAME,
			version: options.version ?? pkg.version,
			extensions: [page.extension],
			...(csp && { contentSecurityPolicy: csp }),
			...(headers && { pageHeaders: headers }),
			// The tutor's fix is re-read when a client connects and before each message is handled, so a change the host
			// made while the session lived reaches the pickers and the refusals (Session.setFixed).
			onConnect: (send, ctx) => {
				// The connecting socket got the old state already and isn't subscribed yet, so it misses setFixed's broadcast.
				if (syncTutorFixed(deps, manager, ctx.sessionId)) send({ type: "state", state: ctx.session.snapshot() });
				page.onConnect(send, ctx);
			},
			onMessage: page.onMessage,
			...(authorize && { authorizeMessage: authorize }),
			...(hosted && { hosted: true }),
			...(options.links && { links: options.links }),
		}));
		// agy runs on this machine: it reaches the tools on the server's 127.0.0.1 origin, without a token (public routes).
		agy?.setBase(`http://127.0.0.1:${s.port}`);
		unpublish = page.publishTo((msg, principal) => s.publish(msg, principal));
		return {
			url: s.url,
			host: s.host,
			port: s.port,
			token: s.token,
			store,
			sessions: manager,
			open: (workspaceId, principal) => openWorkspace(deps, manager, workspaceId, principal),
			newChat: (workspaceId, principal) => newWorkspaceChat(deps, manager, workspaceId, principal),
			openPlanner: (workspaceId, principal) => openPlanner(deps, manager, workspaceId, principal),
			deleteWorkspace: (workspaceId, principal) => deleteWorkspace(deps, manager, workspaceId, principal, { replace: !authenticate }),
			publish: (msg, principal) => s.publish(msg, principal),
			listFeedback: (principal, limit) => (authenticate && principal !== undefined ? feedbackOf(principal) : feedback).list(limit),
			closeUser: async (principal) => void (await manager.closeOwner(principal)),
			stop,
		};
	} catch (e) {
		await stop();
		throw e;
	}
}
