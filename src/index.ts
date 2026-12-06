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
import pkg from "../package.json" with { type: "json" };
import { banner, fitSize, formatHelp, formatRunning, printError, printStatus, printWarning } from "./banner.ts";
import { CliError, HELP, parseCli } from "./cli.ts";
import { APP_NAME } from "./defaults.ts";
import { LearnStore } from "./db.ts";
import { learnPage } from "./page.ts";
import { createSessionManager, openWorkspace, SessionStores, type SessionDeps } from "./session.ts";

/** The built page (`bun run build`). Without it the server answers that the web UI is not built. */
const webDir = join(import.meta.dir, "..", "web", "dist");

function fail(msg: string): never {
	printError(msg);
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
		console.log(formatHelp(HELP));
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
// Closed once, on quit or on exit.
let storeOpen = true;
const closeStore = () => {
	if (storeOpen) store.close();
	storeOpen = false;
};
process.on("exit", closeStore);

if (cfg.code === "open") printWarning("--no-sandbox: the tutor's commands run without the OS sandbox, limited only by permission prompts and the write guard on Write and Edit.");

const feedback = new FeedbackStore(feedbackPath(APP_NAME));
// Every session's store, including closed sessions', so all of them are flushed and listed on exit.
const onSaveError = (e: Error) => printWarning(`could not save the session: ${e.message}`);
const stores = new SessionStores(onSaveError);
const deps: SessionDeps = {
	store,
	tutor: { spec: cfg.model, effort: cfg.effort },
	yolo: cfg.yolo,
	code: cfg.code,
	sessionsDir,
	stores,
	onNotice: printWarning,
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
	for (const id of stores.startedSessionIds()) printStatus(`session ${id} saved; reopen its workspace to continue.`);
};

// Whether the terminal is in raw mode for the key presses (set up once the server is up); releaseKeys() undoes it.
let keysOn = false;

// Crashes: flush before exiting.
let crashed = false;
const crash = (e: unknown) => {
	if (crashed) process.exit(1);
	crashed = true;
	releaseKeys();
	printError(`crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
	flushHistory();
	printResumeHint();
	process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

const page = learnPage(store, { sessions, openWorkspace: (id) => openWorkspace(deps, sessions, id), onError: (e) => printWarning(e.message) });
const isPortTaken = (e: unknown) => (e as { code?: string }).code === "EADDRINUSE";
// Set when a quit begins; the key handler checks it.
let quitting = false;
const serve = (p: number) =>
	startServer({
		sessions,
		port: p,
		settings,
		wakeLock,
		feedback,
		webDir,
		appName: APP_NAME,
		onConnect: page.onConnect,
		onMessage: page.onMessage,
	});

let server: ReturnType<typeof startServer>;
try {
	try {
		server = serve(cfg.port);
	} catch (e) {
		// Without --port (or with --port 0), fall back to any free port rather than failing.
		if ((cfg.portExplicit && cfg.port !== 0) || !isPortTaken(e)) throw e;
		server = serve(0);
	}
} catch (e) {
	await sessions.closeAll();
	fail(isPortTaken(e) ? `port ${cfg.port} is already in use; pick another with --port` : (e as Error).message);
}

// Every change to the store goes to every client.
page.publishTo((msg) => server.publish(msg));

const keys = process.stdin.isTTY === true;
const size = process.stdout.isTTY ? fitSize(process.stdout.columns ?? 80) : undefined;
if (size !== undefined) console.log(`${banner({ size })}\n`);
console.log(formatRunning({ workspacesRoot: store.workspacesRoot, url: server.url, version: pkg.version, keys }));

const openBrowser = () => {
	const cmd = process.platform === "darwin" ? "open" : "xdg-open";
	try {
		Bun.spawn([cmd, server.url], { stdout: "ignore", stderr: "ignore" });
	} catch (e) {
		printWarning(`couldn't open the browser: ${(e as Error).message}`);
	}
};
async function copyUrl() {
	const cmd = process.platform === "darwin" ? ["pbcopy"] : ["xclip", "-selection", "clipboard"];
	try {
		const p = Bun.spawn(cmd, { stdin: Buffer.from(server.url), stdout: "ignore", stderr: "ignore" });
		if ((await p.exited) !== 0) throw new Error(`${cmd[0]} failed`);
		printStatus("Copied the URL to the clipboard.");
	} catch (e) {
		printWarning(`couldn't copy the URL: ${(e as Error).message}`);
	}
}
if (cfg.open) openBrowser();

// Key presses: b opens the browser, c copies the URL. Raw mode swallows Ctrl+C, so it quits here.
if (keys) {
	process.stdin.setRawMode(true);
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", onKey);
	process.stdin.resume();
	keysOn = true;
}

/** Gives the terminal back: raw mode off, no key handler. Safe to call more than once. */
function releaseKeys() {
	if (!keysOn) return;
	keysOn = false;
	process.stdin.off("data", onKey);
	process.stdin.setRawMode(false);
	process.stdin.pause();
}

function onKey(data: string) {
	// Escape sequences (arrow keys, Alt+b) carry letters that aren't key presses.
	if (data.startsWith("\x1b")) return;
	for (const key of data.toLowerCase()) {
		if (key === "\x03" || key === "\x04") void quit();
		else if (quitting) continue;
		else if (key === "b") openBrowser();
		else if (key === "c") void copyUrl();
	}
}

/** Shutting down: the terminal back, the server and sessions closed, the transcripts saved, and the wake lock and the
 *  store released. */
async function teardown() {
	releaseKeys();
	server.stop();
	await sessions.closeAll();
	flushHistory();
	wakeLock.dispose();
	closeStore();
}

async function quit() {
	if (quitting) {
		releaseKeys();
		flushHistory();
		process.exit(130);
	}
	quitting = true;
	console.log();
	printStatus("Shutting down…");
	await teardown();
	printResumeHint();
	process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
