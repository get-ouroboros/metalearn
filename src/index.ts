#!/usr/bin/env bun
// Entry point: parse flags, open the learning store, create the first session and serve the page (packages/web/dist) on
// 127.0.0.1, printed under upstream's random <name>.localhost host.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	appHome,
	FeedbackStore,
	feedbackPath,
	sessionsDir as appSessionsDir,
	SettingsStore,
	settingsPath,
} from "@get-ouroboros/ouroboros-core";
import {
	isServerAddress,
	findTailnet,
	RemoteControl,
	runUpdateCommand,
	startServer,
	type Tailnet,
	Updater,
	type UpdaterOptions,
	WakeLock,
} from "@get-ouroboros/ouroboros-server";
import { compiled } from "@get-ouroboros/ouroboros-core/compiled";
import pkg from "../package.json" with { type: "json" };
import { banner, fitSize, formatHelp, formatRemote, formatRunning, printError, printStatus, printWarning } from "./banner.ts";
import { type CliCommand, type CliConfig, CliError, HELP, parseCli, relaunchArgs } from "./cli.ts";
import { AgyToolBridge, APP_NAME, CallRegistry, elevenLabsClient, secretsKeyStore, createSessionManager, createTerminalRunner, deleteWorkspace, LearnStore, newWorkspaceChat, openPlanner, openStartSessions, openWorkspace, SessionStores, type SessionDeps } from "@get-ouroboros/metalearn-core";
import { learnPage, voicePageCsp, type VoiceOptions } from "@get-ouroboros/metalearn-server";
import { vmPageCsp, vmPageHeaders } from "@get-ouroboros/metalearn-vm/server";

/** The built page (`bun run build`). Without it the server answers that the web UI is not built. */
const webDir = join(import.meta.dir, "..", "packages", "web", "dist");

function fail(msg: string): never {
	printError(msg);
	process.exit(2);
}

// Binary: the page (or `metalearn update`) can install a new release. Source checkout: it only reports new upstream commits.
// `autoDownload`: the binary installs a release as soon as a check finds it, to run from the next /restart.
function createUpdater(onUpdate: UpdaterOptions["restart"], autoDownload = false): Updater {
	return new Updater({
		repo: pkg.repository.replace(/^github:/, ""),
		asset: "metalearn",
		sourceHint: "git pull && bun install && bun start",
		root: join(import.meta.dir, ".."),
		mode: compiled ? "binary" : "source",
		current: pkg.version,
		restart: onUpdate,
		autoDownload,
	});
}

// A /restart passes the old process's address (host, port, token) so the open page reconnects to the same URL, and the
// ids of the sessions to resume. Read once and removed, so the tutor's child processes don't inherit it.
const restartInfo = (() => {
	const raw = process.env.METALEARN_RESTART;
	delete process.env.METALEARN_RESTART;
	try {
		const r: unknown = raw ? JSON.parse(raw) : undefined;
		if (!r || typeof r !== "object") return {};
		const { address, sessions, remote } = r as { address?: unknown; sessions?: unknown; remote?: unknown };
		return {
			address: isServerAddress(address) ? address : undefined,
			sessions: Array.isArray(sessions) ? sessions.filter((x): x is string => typeof x === "string") : undefined,
			remote: remote === true,
		};
	} catch {
		return {};
	}
})();

// Upstream's paths for the app: $METALEARN_HOME (else ~/.metalearn) holds the workspaces, the saved sessions, the
// global settings and the tutor's feedback about the harness; $METALEARN_SESSIONS_DIR, $METALEARN_SETTINGS_FILE and
// $METALEARN_FEEDBACK_FILE move the last three.
const home = appHome(APP_NAME);
const sessionsDir = appSessionsDir(APP_NAME);

let parsed: CliCommand;
try {
	parsed = parseCli(Bun.argv.slice(2));
} catch (e) {
	fail(e instanceof CliError ? e.message : (e as Error).message);
}
if (parsed.kind === "help") {
	console.log(formatHelp(HELP));
	process.exit(0);
}
if (parsed.kind === "version") {
	console.log(`metalearn ${pkg.version}`);
	process.exit(0);
}
// `metalearn update`: no server or sessions, and nothing to relaunch afterwards.
if (parsed.kind === "update") process.exit(await runUpdateCommand(createUpdater(async () => {}), { check: parsed.check, name: "metalearn", out: { error: printError } }));
const cfg: CliConfig = parsed;

// --remote (or after a /restart that had it on): check Tailscale can serve HTTPS before starting anything.
const wantRemote = cfg.remote || restartInfo.remote === true;
let tailscale: Tailnet | undefined;
if (wantRemote) {
	try {
		tailscale = await findTailnet();
	} catch (e) {
		fail(`remote control: ${(e as Error).message}`);
	}
}

// Dev mode (a source checkout, e.g. through `bun run install-dev`): uploads have no size limit.
const unlimitedUploads = !compiled;
let store: LearnStore;
try {
	store = new LearnStore(home, unlimitedUploads ? { maxReferenceBytes: Infinity } : {});
	mkdirSync(store.workspacesRoot, { recursive: true });
} catch (e) {
	fail(`could not open the learning store in ${home}: ${(e as Error).message}`);
}
// Closed once: by a /restart before it starts the new process, else on exit.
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
const settings = new SettingsStore(settingsPath(APP_NAME));
// The agy tutor reaches the tutor's tools over HTTP MCP on this server; the base is set once it is listening.
const agyBridge = new AgyToolBridge();
// The limit for the files of messages and of courses: the Settings page's, or none in dev mode.
const maxFileBytes = () => (unlimitedUploads ? Infinity : settings.get().maxUploadMB * 1024 * 1024);
// Voice calls, unless --no-voice. The key is entered in the page and kept in the OS's secure storage, read only once asked.
const voice: VoiceOptions | undefined = cfg.voice ? { keys: secretsKeyStore(), client: elevenLabsClient(), calls: new CallRegistry() } : undefined;
const deps: SessionDeps = {
	...(voice && { voiceCalls: voice.calls }),
	agy: agyBridge,
	store,
	tutor: { spec: cfg.model, effort: cfg.effort },
	yolo: cfg.yolo,
	code: cfg.code,
	vm: cfg.vm,
	sessionsDir,
	stores,
	onNotice: printWarning,
	onSaveError,
	feedback,
	maxFileBytes,
};

const wakeLock = new WakeLock(settings.get());
settings.subscribe((s) => wakeLock.setSettings(s));
process.on("exit", () => wakeLock.dispose());

const sessions = createSessionManager(deps);
sessions.subscribe(() => {
	// Busy while any session is.
	wakeLock.setBusy(sessions.busy);
});

// The planning chats left open come back (the one being viewed first), with the most recently updated workspace's
// session; after a /restart, every chat that had a conversation instead of that one. With none of these, a new lobby.
openStartSessions(deps, sessions, { resume: restartInfo.sessions });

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

// The learner's shells for terminal exercises; --no-run-code turns them off.
const terminal = cfg.code === "off" ? undefined : createTerminalRunner();
process.on("exit", () => terminal?.closeAll());
const page = learnPage(store, { sessions, agyTools: agyBridge, terminal, vm: cfg.vm, demos: !compiled, ...(voice && { voice }), maxFileBytes, openWorkspace: (id) => openWorkspace(deps, sessions, id), newChat: (id) => newWorkspaceChat(deps, sessions, id), openPlanner: (id) => openPlanner(deps, sessions, id), deleteWorkspace: (id) => deleteWorkspace(deps, sessions, id, undefined, { replace: true }), onError: (e) => printWarning(e.message) });
/** The page's policy: the VM's and voice calls' additions, as each is on. */
const contentSecurityPolicy: typeof vmPageCsp = (d) => {
	const withVm = cfg.vm ? vmPageCsp(d) : d;
	return voice ? voicePageCsp(withVm) : withVm;
};
const isPortTaken = (e: unknown) => (e as { code?: string }).code === "EADDRINUSE";
// Set when a /restart or a quit begins; the key handler, rebuild and restart check it.
let quitting = false;
const restartAddress = restartInfo.address;
// Whether the keys are handled (stdin is a terminal); the "running" lines list them only then.
const keys = process.stdin.isTTY === true;
// While --remote brings remote control up before the "running" lines are out.
let starting = wantRemote;
const remote = new RemoteControl();
// An enable (the r key or startup) that hasn't settled yet.
let enabling = false;
process.on("exit", () => remote.kill());
// The binary downloads new releases in the background for /restart to switch to (a source checkout only reports new
// upstream commits).
const updater = createUpdater((version) => restart(`Restarting into v${version}…`), true);
// /restart is offered in a source checkout always; in the binary only once an update is downloaded to restart into.
const canRestart = () => !compiled || !!updater.get().downloaded;
const serve = (p: number) =>
	startServer({
		sessions,
		port: p,
		host: restartAddress?.host,
		token: restartAddress?.token,
		settings,
		wakeLock,
		// Tells the page to use this limit instead of the setting, which Settings then hides.
		...(unlimitedUploads && { maxFileBytes }),
		feedback,
		updater,
		webDir,
		appName: APP_NAME,
		version: pkg.version,
		remoteControl: remote,
		extensions: [page.extension],
		contentSecurityPolicy,
		...(cfg.vm && { pageHeaders: vmPageHeaders }),
		onConnect: page.onConnect,
		onMessage: page.onMessage,
		// /restart: from source, rebuild the web UI, then relaunch on the same URL; the binary only relaunches into an
		// update downloaded in the background (the page offers /restart only then).
		canRestart,
		onRestart: async () => {
			await rebuild();
			const status = compiled ? `Restarting into v${updater.get().downloaded}…` : "Restarting…";
			return () => restart(status).catch((e) => printError((e as Error).message));
		},
	});

let server: ReturnType<typeof startServer>;
try {
	try {
		server = serve(restartAddress?.port ?? cfg.port);
	} catch (e) {
		// Without --port (or with --port 0), fall back to any free port rather than failing; also after a /restart.
		if ((cfg.portExplicit && cfg.port !== 0) || !isPortTaken(e)) throw e;
		server = serve(0);
	}
} catch (e) {
	await sessions.closeAll();
	fail(isPortTaken(e) ? `port ${cfg.port} is already in use; pick another with --port` : (e as Error).message);
}

// agy runs locally: it reaches the tools on the server's own 127.0.0.1 origin (the actual port, after any fallback). The
// routes are public (the secret in each URL is the credential), so the URLs carry no token.
agyBridge.setBase(`http://127.0.0.1:${server.port}`);

// Ctrl+C or a kill while remote control is still starting must stop the `tailscale serve` child too.
process.on("SIGINT", quit);
process.on("SIGTERM", quit);

// Every change to the store goes to every client.
page.publishTo((msg) => server.publish(msg));

const size = process.stdout.isTTY ? fitSize(process.stdout.columns ?? 80) : undefined;
if (size !== undefined) console.log(`${banner({ size })}\n`);
const printRunning = (phone?: string) => console.log(formatRunning({ workspacesRoot: store.workspacesRoot, url: server.url, version: pkg.version, keys, remote: phone }));

// The terminal follows remote control however it changed (r, /rc, /rc off, or the proxy dying). The server subscribed
// first, so server.remoteUrl is already current. At startup the "running" lines print the Phone URL instead.
remote.subscribe((e) => {
	if (e.type !== "live") return;
	if (e.live) {
		if (!starting) console.log(`\n${formatRemote(server.remoteUrl!, keys)}`);
	} else if (e.unexpected) {
		if (!quitting) printWarning("tailscale serve exited; the Phone URL no longer works.");
	} else printStatus("Remote control off.");
});

if (tailscale) {
	try {
		await remote.enable(server.port, tailscale);
		starting = false;
		printRunning(server.remoteUrl!);
	} catch (e) {
		// The user quit during startup: quit() is shutting down and exits; the failure it caused isn't worth reporting.
		if (quitting) await new Promise(() => {});
		await teardown();
		printResumeHint();
		fail(`remote control: ${(e as Error).message}`);
	}
} else printRunning();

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

// The terminal gets one line when a new version is first found or downloaded, and when its download fails (the server
// tells every page). An installable release is downloaded at once, so it is announced once downloaded.
let announced: string | undefined;
let downloaded: string | undefined;
let failed: string | undefined;
updater.subscribe((status) => {
	if (quitting) return;
	if (status.downloaded && status.downloaded !== downloaded) {
		downloaded = status.downloaded;
		printStatus(`Downloaded v${downloaded}. Send /restart in the page to switch to it.`);
	}
	if (status.error?.startsWith("Update failed") && status.error !== failed) {
		failed = status.error;
		printWarning(failed);
	}
	const a = status.available;
	if (!a || a.installable || a.version === announced) return;
	announced = a.version;
	printStatus(status.mode === "source" ? `${a.version} has new commits: ${a.hint}` : `Update available: v${a.version}. ${a.hint ?? ""}`.trim());
});
// Automatic checks follow the Settings toggle; "Check now" in the page works either way.
const syncAutoCheck = (s: { checkUpdates: boolean }) => (s.checkUpdates ? updater.start() : updater.stop());
syncAutoCheck(settings.get());
settings.subscribe((s) => {
	if (!quitting) syncAutoCheck(s);
});

// Key presses: r turns on remote control, b opens the browser, c copies the URL. Raw mode swallows Ctrl+C, so it quits here.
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
		else if (key === "r") {
			if (remote.active) printStatus("Remote control is already on; send /rc off in the page to turn it off.");
			else if (enabling) printStatus("Already turning on remote control…");
			else {
				printStatus("Turning on remote control…");
				enabling = true;
				remote
					.enable(server.port)
					.catch((e) => {
						if (!quitting) printWarning(`remote control: ${(e as Error).message}`);
					})
					.finally(() => {
						enabling = false;
					});
			}
		} else if (key === "b") openBrowser();
		else if (key === "c") void copyUrl();
	}
}

/** /restart: rebuilds the web UI, which the server serves from disk. Throws why the restart can't go ahead. The
 *  server lets only one /restart run at a time. The compiled executable has no source tree to build and embeds its web
 *  files, so there it only checks that there is a downloaded update to restart into. */
async function rebuild() {
	if (quitting) throw new Error("metalearn is shutting down.");
	if (compiled) {
		if (!canRestart()) throw new Error("No update has been downloaded yet.");
		return;
	}
	printStatus("Rebuilding the web UI…");
	let out: string, err: string, code: number;
	try {
		const build = Bun.spawn([process.execPath, "run", "build"], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe", stdin: "ignore" });
		[out, err, code] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited]);
	} catch (e) {
		throw new Error(`couldn't run the build: ${(e as Error).message}`, { cause: e });
	}
	// Ctrl+C during the build: quit() is already shutting down.
	if (quitting) throw new Error("metalearn is shutting down.");
	if (code === 0) return;
	const tail = `${out}\n${err}`.trim().split("\n").slice(-20).join("\n");
	throw new Error(`the build failed (exit ${code}):\n${tail}`);
}

/** Replaces this process with a fresh run on the same URL (the installed new version, or a fresh run of the source),
 *  resuming every chat: like quit(), but then starts the new process and stays as a thin wrapper until it exits (Bun
 *  has no exec), passing its exit code on. `status` is the line printed first. */
async function restart(status: string) {
	if (quitting) throw new Error("metalearn is shutting down.");
	quitting = true;
	console.log();
	printStatus(status);
	// The chats to resume, in order, decided before closing: only those with a conversation.
	const hadRemote = remote.active;
	const ids = sessions.all().map((e) => e.id).filter((id) => stores.get(id)?.started);
	await teardown();
	let child: Bun.Subprocess;
	try {
		child = Bun.spawn([process.execPath, ...(compiled ? [] : [Bun.main]), ...relaunchArgs(Bun.argv.slice(2))], {
			stdio: ["inherit", "inherit", "inherit"],
			env: { ...process.env, METALEARN_RESTART: JSON.stringify({ address: { host: server.host, port: server.port, token: server.token }, sessions: ids, ...(hadRemote && { remote: true }) }) },
		});
	} catch (e) {
		printError(`couldn't start the new process: ${(e as Error).message}`);
		printResumeHint();
		process.exit(1);
	}
	// The child shares the terminal's process group and gets Ctrl+C itself.
	process.off("SIGINT", quit);
	process.on("SIGINT", () => {});
	process.off("SIGTERM", quit);
	process.on("SIGTERM", () => child.kill("SIGTERM"));
	void child.exited.then((code) => process.exit(code));
}

/** What quit() and restart() share: the updater disposed (checks stopped, a download in flight cancelled), the
 *  terminal back, the server and sessions closed, the transcripts saved, and the wake lock and the store released, so a
 *  restart's wrapper process holds neither while the new process runs. */
async function teardown() {
	updater.dispose();
	releaseKeys();
	server.stop();
	terminal?.closeAll();
	await Promise.all([sessions.closeAll(), remote.stop()]);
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
