// Embedding API: runs metalearn inside another Bun process. Unlike the CLI (index.ts) this parses no flags, handles no
// keys or signals, prints nothing (warnings go to `onWarning`), never calls process.exit, and has no restart, updater
// or remote control. The host owns the process; call `stop()` to release everything metalearn opened.

import { join } from "node:path";
import {
	appHome,
	type Effort,
	FeedbackStore,
	feedbackPath,
	parseModelSpec,
	sessionsDir as appSessionsDir,
	type SessionManager,
	SettingsStore,
	settingsPath,
	startServer,
	type ServerOptions,
	WakeLock,
} from "@get-ouroboros/ouroboros-server";
import { APP_NAME, DEFAULTS } from "./defaults.ts";
import { encodeOwner, LearnStore } from "./db.ts";
import { learnPage } from "./page.ts";
import { vmPageCsp, vmPageHeaders } from "./vm-host.ts";
import { createSessionManager, openWorkspace, type SessionDeps, SessionStores } from "./session.ts";
import { createTerminalRunner } from "./terminal.ts";
import type { CodeMode } from "./tutor-backend.ts";

export { APP_NAME, DEFAULTS } from "./defaults.ts";
export { LearnStore } from "./db.ts";
export { learnPage, type LearnPage, type LearnPageOptions } from "./page.ts";
export { backendFactory, buildSession, createSessionManager, openWorkspace, resumeSession, type SessionDeps, SessionStores, type TutorConfig } from "./session.ts";
export { createTerminalRunner, type TerminalRunner } from "./terminal.ts";
export { type CodeMode, createTutorBackend, type TutorBackendConfig, type TutorBackendOptions, tutorBackendOptions } from "./tutor-backend.ts";
export * from "./types.ts";

/** The built page (`bun run build`) inside this package. */
const defaultWebDir = join(import.meta.dir, "..", "web", "dist");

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
	/** The tutor's code running: "sandbox" (default), "open" (no OS sandbox) or "off". */
	code?: CodeMode;
	/** Skip the tutor's permission prompts. */
	yolo?: boolean;
	/** The learner's shells for terminal exercises. Default: code !== "off". */
	terminal?: boolean;
	/** Lets the tutor set terminal exercises that run in an Alpine Linux VM in the learner's browser (`environment: "vm"`).
	 *  The server then serves the VM's image and package mirror under /ext/learn/ and its page policy allows WebAssembly
	 *  and blob: workers. Default: true; always off with `code: "off"` (the tutor can't set terminal exercises then). */
	vm?: boolean;
	/** The built web UI. Default: this package's web/dist. */
	webDir?: string;
	/** Where non-fatal problems go (a session that could not be saved, a failed background turn). Default: console.warn. */
	onWarning?: (message: string) => void;
	/** Makes the tutor's backends (and its side chats'), given the options metalearn built: a supported way to customise
	 *  them, e.g. `(o) => new ClaudeBackend({ ...tutorBackendOptions(o), configure: wrap(tutorBackendOptions(o).configure) })`,
	 *  or a fake in tests. Default: createTutorBackend (the Claude-backed tutor). */
	createTutor?: SessionDeps["createTutor"];
	/** Added to the environment of every query of the tutor and its side chats, idle ones (model list) included, merged
	 *  over process.env. A function is asked at each query with the session's owner (undefined in single-user use). */
	env?: SessionDeps["env"];
	/** The model and effort the tutor must use for the owner, read at every real query: they win over the session's own,
	 *  saved or chosen on the page, and over `model` and `effort`. `model` is `claude:<id>` or a bare id. */
	tutor?: SessionDeps["forceTutor"];
	/** Signs users in: maps a request to a user id (the principal), or undefined to refuse it (401). With it one process
	 *  serves many users, each seeing only their own workspaces, chats, plans, settings and feedback, and the access token
	 *  is not used. Without it metalearn is single-user. A host that builds courses or reads progress for a user goes
	 *  through `store` with that owner (`savePlan(sessionId, input, owner)` then `createFromPlan(sessionId)`,
	 *  `listWorkspaces(owner)`), opens their session with `open` and pushes messages with `publish`. */
	authenticate?: ServerOptions["authenticate"];
	/** With `authenticate`: the folder holding a user's settings.json and feedback.jsonl. Default:
	 *  <home>/users/<the user id as a folder name, as under the workspaces root>. */
	userDir?: (principal: string) => string;
}

export interface Metalearn {
	/** The page's URL, token included. */
	url: string;
	host: string;
	port: number;
	token: string;
	store: LearnStore;
	sessions: SessionManager;
	/** Opens (or reuses) the session of workspace `workspaceId` for `principal` (undefined in single-user use); throws a
	 *  sentence when the workspace is not theirs. */
	open(workspaceId: string, principal?: string): { sessionId: string };
	/** Sends a message to every connected client, or with `principal` to that user's clients only. */
	publish(msg: { type: string }, principal?: string): void;
	/** Closes the server, the learner's shells and every session, saves the transcripts and releases the wake lock and
	 *  the store. Safe to call more than once. */
	stop(): Promise<void>;
}

/** Starts metalearn: opens the store, the first session (the newest workspace's, else a new lobby) and the server. With
 *  `authenticate` no session is opened at start: each user's first connection opens their own the same way. */
export async function startMetalearn(options: MetalearnOptions = {}): Promise<Metalearn> {
	const warn = options.onWarning ?? ((m: string) => console.warn(m));
	const code = options.code ?? "sandbox";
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
	const vm = code !== "off" && (options.vm ?? true);
	const terminal = (options.terminal ?? code !== "off") ? createTerminalRunner() : undefined;
	const authenticate = options.authenticate;
	const settings = new SettingsStore(paths.settings);
	const wakeLock = new WakeLock(settings.get());
	settings.subscribe((s) => wakeLock.setSettings(s));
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
			wakeLock.dispose();
			store.close();
		})());

	try {
		const feedback = new FeedbackStore(paths.feedback);
		// One settings and one feedback store per user, made on first use: the server's and the tutor's feedback must be
		// the same instance, so a report is listed back at once.
		const userDir = options.userDir ?? ((p: string) => join(home, "users", encodeOwner(p)));
		const users = new Map<string, { settings: SettingsStore; feedback: FeedbackStore }>();
		const userOf = (p: string) => {
			let u = users.get(p);
			if (!u) users.set(p, (u = { settings: new SettingsStore(join(userDir(p), "settings.json")), feedback: new FeedbackStore(join(userDir(p), "feedback.jsonl")) }));
			return u;
		};
		const deps: SessionDeps = {
			store,
			tutor: { spec: `claude:${spec}`, effort: options.effort ?? DEFAULTS.tutor.effort },
			yolo: options.yolo ?? false,
			code,
			vm,
			sessionsDir: paths.sessionsDir,
			stores,
			onNotice: warn,
			onSaveError: (e) => warn(`could not save the session: ${e.message}`),
			feedback,
			...(authenticate && { feedbackFor: (p: string) => userOf(p).feedback }),
			createTutor: options.createTutor,
			env: options.env,
			forceTutor: options.tutor,
		};
		const manager = (sessions = createSessionManager(deps));
		manager.subscribe(() => wakeLock.setBusy(manager.busy));
		// A user's first session: their newest workspace's, else a new chat in their own lobby.
		const openFirst = (principal?: string) => {
			const latest = store.listWorkspaces(principal)[0];
			if (latest) openWorkspace(deps, manager, latest.id, principal);
			else manager.create(undefined, principal);
		};
		if (!authenticate) openFirst();
		const page = learnPage(store, { sessions: manager, terminal, vm, openWorkspace: (id, principal) => openWorkspace(deps, manager, id, principal), multiUser: !!authenticate, onError: (e) => warn(e.message) });
		const s = (server = startServer({
			sessions: manager,
			port: options.port ?? 0,
			host: options.host,
			token: options.token,
			settings,
			wakeLock,
			feedback,
			...(authenticate && { authenticate, onFirstSession: (p: string) => openFirst(p), settingsFor: (p: string) => userOf(p).settings, feedbackFor: (p: string) => userOf(p).feedback }),
			webDir: options.webDir ?? defaultWebDir,
			appName: APP_NAME,
			extensions: [page.extension],
			...(vm && { contentSecurityPolicy: vmPageCsp, pageHeaders: vmPageHeaders }),
			onConnect: page.onConnect,
			onMessage: page.onMessage,
		}));
		unpublish = page.publishTo((msg, principal) => s.publish(msg, principal));
		return {
			url: s.url,
			host: s.host,
			port: s.port,
			token: s.token,
			store,
			sessions: manager,
			open: (workspaceId, principal) => openWorkspace(deps, manager, workspaceId, principal),
			publish: (msg, principal) => s.publish(msg, principal),
			stop,
		};
	} catch (e) {
		await stop();
		throw e;
	}
}
