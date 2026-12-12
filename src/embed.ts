// Embedding API: runs metalearn inside another Bun process. Unlike the CLI (index.ts) this parses no flags, handles no
// keys or signals, prints nothing (warnings go to `onWarning`), never calls process.exit, and has no restart, updater
// or remote control. The host owns the process; call `stop()` to release everything metalearn opened.

import { join } from "node:path";
import {
	appHome,
	type Effort,
	FeedbackStore,
	feedbackPath,
	newSessionId,
	parseModelSpec,
	sessionsDir as appSessionsDir,
	type SessionManager,
	SettingsStore,
	settingsPath,
	startServer,
	WakeLock,
} from "@get-ouroboros/ouroboros-server";
import { APP_NAME, DEFAULTS } from "./defaults.ts";
import { LearnStore } from "./db.ts";
import { learnPage } from "./page.ts";
import { createSessionManager, openWorkspace, type SessionDeps, SessionStores } from "./session.ts";
import { createTerminalRunner } from "./terminal.ts";
import type { CodeMode } from "./tutor-backend.ts";

export { APP_NAME, DEFAULTS } from "./defaults.ts";
export { LearnStore } from "./db.ts";
export { learnPage, type LearnPage, type LearnPageOptions } from "./page.ts";
export { backendFactory, buildSession, createSessionManager, openWorkspace, resumeSession, type SessionDeps, SessionStores, type TutorConfig } from "./session.ts";
export { createTerminalRunner, type TerminalRunner } from "./terminal.ts";
export type { CodeMode, TutorBackendOptions } from "./tutor-backend.ts";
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
	/** The built web UI. Default: this package's web/dist. */
	webDir?: string;
	/** Where non-fatal problems go (a session that could not be saved, a failed background turn). Default: console.warn. */
	onWarning?: (message: string) => void;
	/** Makes the tutor's backends. For tests; default: the Claude-backed tutor. */
	createTutor?: SessionDeps["createTutor"];
}

export interface Metalearn {
	/** The page's URL, token included. */
	url: string;
	host: string;
	port: number;
	token: string;
	store: LearnStore;
	sessions: SessionManager;
	/** Closes the server, the learner's shells and every session, saves the transcripts and releases the wake lock and
	 *  the store. Safe to call more than once. */
	stop(): Promise<void>;
}

/** Starts metalearn: opens the store, the first session (the newest workspace's, else a new lobby) and the server. */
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
	const terminal = (options.terminal ?? code !== "off") ? createTerminalRunner() : undefined;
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
		const deps: SessionDeps = {
			store,
			tutor: { spec: `claude:${spec}`, effort: options.effort ?? DEFAULTS.tutor.effort },
			yolo: options.yolo ?? false,
			code,
			sessionsDir: paths.sessionsDir,
			stores,
			onNotice: warn,
			onSaveError: (e) => warn(`could not save the session: ${e.message}`),
			feedback,
			createTutor: options.createTutor,
		};
		const manager = (sessions = createSessionManager(deps));
		manager.subscribe(() => wakeLock.setBusy(manager.busy));
		const latest = store.listWorkspaces()[0];
		if (latest) openWorkspace(deps, manager, latest.id);
		else manager.add(newSessionId());
		const page = learnPage(store, { sessions: manager, terminal, openWorkspace: (id) => openWorkspace(deps, manager, id), onError: (e) => warn(e.message) });
		const s = (server = startServer({
			sessions: manager,
			port: options.port ?? 0,
			host: options.host,
			token: options.token,
			settings,
			wakeLock,
			feedback,
			webDir: options.webDir ?? defaultWebDir,
			appName: APP_NAME,
			onConnect: page.onConnect,
			onMessage: page.onMessage,
		}));
		unpublish = page.publishTo((msg) => s.publish(msg));
		return { url: s.url, host: s.host, port: s.port, token: s.token, store, sessions: manager, stop };
	} catch (e) {
		await stop();
		throw e;
	}
}
