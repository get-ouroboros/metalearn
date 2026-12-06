#!/usr/bin/env bun
// Entry point: parse flags, open the learning store, create the first session and serve the page (web/dist) on
// 127.0.0.1, printed under upstream's random <name>.localhost host.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	appHome,
	FeedbackStore,
	feedbackPath,
	newSessionId,
	sessionsDir as appSessionsDir,
	SettingsStore,
	settingsPath,
	startServer,
	WakeLock,
} from "@get-ouroboros/ouroboros-server";
import { CliError, HELP, parseCli } from "./cli.ts";
import { APP_NAME } from "./defaults.ts";
import { LearnStore } from "./db.ts";
import { learnPage } from "./page.ts";
import { createSessionManager, openWorkspace, SessionStores, type SessionDeps } from "./session.ts";

/** The built page (`bun run build`). Without it the server answers that the web UI is not built. */
const webDir = join(import.meta.dir, "..", "web", "dist");

const say = (text: string) => console.log(`metalearn: ${text}`);
const warn = (text: string) => console.error(`metalearn: warning: ${text}`);
function fail(msg: string): never {
	console.error(`metalearn: ${msg}`);
	process.exit(2);
}

// Upstream's paths for the app: $METALEARN_HOME (else ~/.metalearn) holds the workspaces, the saved sessions, the
// global settings and the tutor's feedback about the harness; $METALEARN_SESSIONS_DIR, $METALEARN_SETTINGS_FILE and
// $METALEARN_FEEDBACK_FILE move the last three.
const home = appHome(APP_NAME);
const sessionsDir = appSessionsDir(APP_NAME);

let cfg: Extract<ReturnType<typeof parseCli>, { help: false }>;
try {
	const parsed = parseCli(Bun.argv.slice(2));
	if (parsed.help) {
		console.log(HELP);
		process.exit(0);
	}
	cfg = parsed;
} catch (e) {
	fail(e instanceof CliError ? e.message : (e as Error).message);
}

let store: LearnStore;
try {
	store = new LearnStore(home);
	mkdirSync(store.workspacesRoot, { recursive: true });
} catch (e) {
	fail(`could not open the learning store in ${home}: ${(e as Error).message}`);
}
process.on("exit", () => store.close());

if (cfg.code === "open") warn("--no-sandbox: the tutor's commands run without the OS sandbox, limited only by permission prompts and the write guard on Write and Edit.");

const feedback = new FeedbackStore(feedbackPath(APP_NAME));
// Every session's store, including closed sessions', so all of them are flushed and listed on exit.
const onSaveError = (e: Error) => warn(`could not save the session: ${e.message}`);
const stores = new SessionStores(onSaveError);
const deps: SessionDeps = {
	store,
	tutor: { spec: cfg.model, effort: cfg.effort },
	yolo: cfg.yolo,
	code: cfg.code,
	sessionsDir,
	stores,
	onNotice: warn,
	onSaveError,
	feedback,
};

const settings = new SettingsStore(settingsPath(APP_NAME));
const wakeLock = new WakeLock(settings.get());
settings.subscribe((s) => wakeLock.setSettings(s));
process.on("exit", () => wakeLock.dispose());

// The folders of the existing workspaces are listed first in the page's folder picker.
const workspaces = store.listWorkspaces();
const sessions = createSessionManager(
	deps,
	workspaces.map((w) => store.dirOf(w.id)),
);
sessions.subscribe(() => {
	// Busy while any session is.
	wakeLock.setBusy(sessions.busy);
});

// The first session: the most recently updated workspace's (listWorkspaces is newest first), else the lobby.
if (workspaces[0]) openWorkspace(deps, sessions, workspaces[0].id);
else sessions.add(newSessionId());

const flushHistory = () => stores.flushHistory();
const printResumeHint = () => {
	for (const id of stores.startedSessionIds()) say(`session ${id} saved; reopen its workspace to continue.`);
};

// Crashes: flush before exiting.
let crashed = false;
const crash = (e: unknown) => {
	if (crashed) process.exit(1);
	crashed = true;
	console.error(`metalearn: crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
	flushHistory();
	printResumeHint();
	process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

const page = learnPage(store, { sessions, openWorkspace: (id) => openWorkspace(deps, sessions, id), onError: (e) => warn(e.message) });
const isPortTaken = (e: unknown) => (e as { code?: string }).code === "EADDRINUSE";
const serve = (p: number) =>
	startServer({ sessions, port: p, settings, wakeLock, feedback, webDir, appName: APP_NAME, onConnect: page.onConnect, onMessage: page.onMessage });

let server: ReturnType<typeof startServer>;
try {
	try {
		server = serve(cfg.port);
	} catch (e) {
		// Without --port, fall back to any free port rather than failing.
		if (cfg.portExplicit || !isPortTaken(e)) throw e;
		server = serve(0);
	}
} catch (e) {
	await sessions.closeAll();
	fail(isPortTaken(e) ? `port ${cfg.port} is already in use; pick another with --port` : (e as Error).message);
}

// Every change to the store goes to every client.
page.publishTo((msg) => server.publish(msg));

say(`workspaces in ${store.workspacesRoot}`);
say(`running at ${server.url}`);
if (cfg.open && process.platform === "darwin") Bun.spawn(["open", server.url], { stdout: "ignore", stderr: "ignore" });

let quitting = false;
async function quit() {
	if (quitting) {
		flushHistory();
		process.exit(130);
	}
	quitting = true;
	console.log();
	say("shutting down…");
	server.stop();
	await sessions.closeAll();
	flushHistory();
	printResumeHint();
	process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
