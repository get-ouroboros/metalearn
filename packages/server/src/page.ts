// The learning workspaces on the page, through upstream's server extension points: every client gets the workspace
// list (and the snapshot of the workspace its session is in) when it connects (onConnect) and again, through the
// server's publish, whenever the store changes (publishTo); the page's requests arrive as `learn.*` messages
// (onMessage), checked field by field, and are answered through ctx.reply.

import type { Session } from "@get-ouroboros/ouroboros-core";
import type { CspDirectives, CustomMessage, MessageContext, ServerExtension } from "@get-ouroboros/ouroboros-server";
import { AGY_MCP_PATH, type AgyToolBridge, type CallRegistry, DEFAULT_VOICE_ID, type ElevenLabsClient, isVoiceId, VoiceError, type VoiceKeyStore, DEMOS, PLACEMENT_REQUEST, PLANNED_PLACEMENT_REQUEST, demoExercise, formatSubmission, isDemo, PLANNER_TITLE, setupFailedNotice, type TerminalRunner } from "@get-ouroboros/metalearn-core";
import { vmHandler } from "@get-ouroboros/metalearn-vm/server";
import {
	type LearnClientMessage,
	type LearnServerMessage,
	type LearnStoreApi,
	MAX_SAY_CHARS,
	MAX_SPEECH_CHARS,
	SPEECH_PATH,
	type PlanSnapshot,
	hasProposal,
	isPlacementExam,
	isTerminalExercise,
	isVmExercise,
	LEVELS,
	type Level,
	MAX_COMMAND_CHARS,
	MAX_TERMINAL_OUTPUT,
	MAX_NOTE_CHARS,
	DEFAULT_REFERENCE_BYTES,
	MAX_TERMINAL_ENTRIES,
	TerminalEntry,
	TUTOR,
	spokenMessage,
	spokenText,
	type VmScriptResult,
	type WorkspaceSnapshot,
} from "@get-ouroboros/metalearn-protocol";

export const MAX_NAME_CHARS = 120;
export const MAX_GOAL_CHARS = 4000;
export const MAX_TITLE_CHARS = 200;
export const MAX_URL_CHARS = 2000;
export const MAX_FILENAME_CHARS = 255;
/** Most answers one submission may carry (an exam has at most 15 questions). */
export const MAX_ANSWERS = 50;
export const MAX_ANSWER_CHARS = 50_000;

/** The longest ElevenLabs API key accepted. */
export const MAX_VOICE_KEY_CHARS = 200;
/** The largest body of a speech request: MAX_SPEECH_CHARS characters as JSON, even all escaped, fit. */
const MAX_SPEECH_BODY_BYTES = 16 * 1024;

/** The longest learn.say and learn.submit wait for a turn learn.resumeSay stopped to end, and how often they look. */
const STOP_WAIT_MS = 20_000;
const STOP_POLL_MS = 20;

/** What voice calls need (core's voice.ts). */
export interface VoiceOptions {
	/** Where the ElevenLabs API key is (secretsKeyStore, or fixedKeyStore for the host's own). */
	keys: VoiceKeyStore;
	client: ElevenLabsClient;
	/** The same registry as SessionDeps.voiceCalls, so the tutor is told of the call. */
	calls: CallRegistry;
}

/** The page's policy with what a call needs: the transcription socket to ElevenLabs (the microphone's AudioWorklet and
 *  the speech route are the page's own). */
export function voicePageCsp(d: CspDirectives): CspDirectives {
	return { ...d, "connect-src": [...(d["connect-src"] ?? ["'self'"]), "wss://api.elevenlabs.io"] };
}

/** What the page bridge needs besides the store. */
export interface LearnPageOptions {
	/** The live sessions (SessionManager): looked up by id for startPlacement and submit. With a principal, `all` returns
	 *  only that user's. */
	sessions: {
		all(principal?: string): { id: string; owner?: string; session: Pick<Session, "cwd" | "after" | "busy" | "rename" | "stop" | "history"> }[];
		/** Told of every change to the set of sessions (SessionManager.subscribe); the page publishes `learn.chats` after
		 *  an "added", "removed" or "reordered" one (publishTo). Without it the list is sent on connect only. */
		subscribe?(fn: (e: { type: string; owner?: string }) => void): () => void;
	};
	/** Opens the workspace's session (session.ts, openWorkspace); throws a sentence when it can't, or when the workspace
	 *  is not the principal's. */
	openWorkspace: (workspaceId: string, principal?: string) => { sessionId: string };
	/** Opens the course's planner chat (session.ts, openPlanner) for `learn.openPlanner`; throws a sentence when it can't.
	 *  Without it the message is refused. */
	openPlanner?: (workspaceId: string, principal?: string) => { sessionId: string };
	/** Deletes the principal's workspace and closes its chats (session.ts, deleteWorkspace with `replace: true`, so the
	 *  learner's socket stays open) for `learn.deleteWorkspace`; throws a sentence when it can't. Without it the message is
	 *  refused. */
	deleteWorkspace?: (workspaceId: string, principal?: string) => Promise<void>;
	/** Whether `principal` (undefined in single-user use) may leave (delete) a course from the page, asked at every
	 *  `learn.deleteWorkspace`; default: everyone may. For one who may not, the message is refused and the page is told
	 *  (`canLeave: false` in learn.workspaces) to hide the "Leave course" action. */
	canLeave?: (principal: string | undefined) => boolean;
	/** True when users sign in (startServer's `authenticate`): a change to data without an owner is then published to
	 *  nobody, so legacy unowned workspaces never reach a signed-in user. Default: single-user, changes go to everyone. */
	multiUser?: boolean;
	/** Opens a fresh session in the workspace (session.ts, newWorkspaceChat) for `learn.newChat`; throws a sentence when
	 *  it can't: the workspace is not the principal's, or the cap on open chats is reached. */
	newChat: (workspaceId: string, principal?: string) => { sessionId: string };
	/** The most open chats one workspace may have for its owner, reported as `maxPerWorkspace` in `learn.chats`. The
	 *  cap itself is enforced by `newChat`. Default: no cap. */
	maxChatsPerWorkspace?: number;
	/** The largest course file (`learn.addDraftFile`, `learn.addFile`) `principal` may upload, in bytes, asked at each
	 *  upload so a changed setting applies at once (the Settings page's maxUploadMB). Infinity: no limit;
	 *  the store has its own cap (LearnStore's `maxReferenceBytes`). The page follows the user's settings, so a limit that
	 *  doesn't come from them must also be passed to startServer's `maxFileBytes`.
	 *  Default: DEFAULT_REFERENCE_BYTES. */
	maxFileBytes?: (principal: string | undefined) => number;
	/** Where a failed background turn is reported. Default: console.error. */
	onError?: (e: Error) => void;
	/** The learner's shells for terminal exercises; undefined turns them off (--no-run-code). */
	terminal?: TerminalRunner;
	/** Whether `principal` (undefined in single-user use) may run host terminal exercises, asked at every `learn.run`;
	 *  default: yes (when `terminal` is given). */
	hostTerminal?: (principal: string | undefined) => boolean;
	/** Accepts the commands, setup and verify results of "vm" terminal exercises, whose VM runs in the learner's browser
	 *  (`learn.log`, `learn.vmSetup`), and serves the VM's image and package mirror under /ext/learn/ (the host also
	 *  needs `vmPageCsp` as startServer's contentSecurityPolicy). Default false. */
	vm?: boolean;
	/** Dev only: enables the composer's /demo command (`learn.demoExercise`, example VM exercises). Needs `vm`. Told to the
	 *  page on connect (`learn.config`); while off the server refuses `learn.demoExercise`. Default false. */
	demos?: boolean;
	/** Whether `principal` (undefined in single-user use) may author courses; default: everyone may. For one who may not,
	 *  `learn.createFromPlan`, `learn.updateFromPlan`, `learn.openPlanner`, `learn.addDraftFile` and
	 *  `learn.removeDraftFile` are refused, and the page is told
	 *  (`canAuthor: false` in learn.workspaces) to hide the plan card's controls. */
	canAuthor?: (principal: string | undefined) => boolean;
	/** Serves the agy tutor's HTTP MCP tools under /ext/learn/mcp/ (core's AgyToolBridge); tried before the VM routes.
	 *  Those routes are public (upstream's publicRoutes): agy sends neither the token nor a session cookie, and the bridge
	 *  checks the secret in the path itself. */
	agyTools?: Pick<AgyToolBridge, "handle">;
	/** Offers voice calls (`learn.config` says so) and serves their speech at SPEECH_PATH, behind the page's usual access
	 *  check. The page also needs `voicePageCsp` as part of startServer's contentSecurityPolicy. Without it the voice
	 *  messages are refused. */
	voice?: VoiceOptions;
}

export interface LearnPage {
	/** For startServer's onConnect: sends the client the workspace list and its session's workspace, if any. */
	onConnect: (send: (msg: unknown) => void, ctx: { sessionId: string; session: Pick<Session, "cwd">; principal?: string }) => void;
	/** For startServer's onMessage: handles the `learn.*` messages (throwing a readable sentence when one is refused,
	 *  which upstream sends back as `rejected`, echoing the request id); false for any other type. */
	onMessage: (msg: CustomMessage, ctx: Pick<MessageContext, "reply" | "principal">) => boolean | Promise<boolean>;
	/** For startServer's `extensions`: serves `/ext/learn/...` (the VM's image and package mirror) when `vm` is on; else
	 *  every request there is 404. */
	extension: ServerExtension;
	/** Publishes the workspace list, and the snapshot of a changed workspace, through `publish` (startServer's) after every
	 *  change to the store: to the owner's clients only when the data has an owner, else to every client (to nobody with
	 *  `multiUser`). Plan changes go to the plan's owner. Returns a function that stops it. */
	publishTo: (publish: (msg: LearnServerMessage, principal?: string) => void) => () => void;
}

// --- field checks: each throws a sentence naming what is wrong ---

type Msg = Record<string, unknown>;

function text(msg: Msg, field: string, opts: { max: number; required?: boolean; label?: string } ): string | undefined {
	const v = msg[field];
	const label = opts.label ?? field;
	if (v === undefined) {
		if (opts.required) throw new Error(`The ${label} is missing.`);
		return undefined;
	}
	if (typeof v !== "string") throw new Error(`The ${label} must be text.`);
	if (opts.required && !v.trim()) throw new Error(`The ${label} can't be empty.`);
	if (v.length > opts.max) throw new Error(`The ${label} can be at most ${opts.max} characters.`);
	return v;
}

function workspaceId(msg: Msg): string {
	const v = msg.workspaceId;
	if (typeof v !== "string" || !v || v.length > 200) throw new Error("A workspace id (workspaceId) is required.");
	return v;
}

function whole(msg: Msg, field: string, label: string): number {
	const v = msg[field];
	if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw new Error(`The ${label} (${field}) must be a whole number above 0.`);
	return v;
}

function target(msg: Msg): Level | undefined {
	const v = msg.target;
	if (v === undefined) return undefined;
	if (typeof v !== "number" || !(LEVELS as readonly number[]).includes(v)) throw new Error(`The target level must be a whole number from ${LEVELS[0]} to ${LEVELS.at(-1)}.`);
	return v as Level;
}

function sessionId(msg: Msg): string {
	const v = msg.sessionId;
	if (typeof v !== "string" || !v) throw new Error("A session id (sessionId) is required.");
	return v;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The bytes of a base64 string (no data: prefix), refusing an oversize or malformed one before decoding. */
export function decodeBase64(data: unknown, maxBytes = DEFAULT_REFERENCE_BYTES): Uint8Array {
	if (typeof data !== "string") throw new Error("The file data must be base64 text.");
	// The encoded size is known before decoding anything: 4 characters per 3 bytes.
	if (data.length > Math.ceil(maxBytes / 3) * 4) throw new Error(`The file is larger than ${maxBytes / 1024 / 1024} MB.`);
	if (data.length % 4 !== 0 || !BASE64.test(data)) throw new Error("The file data is not valid base64.");
	const bytes = Buffer.from(data, "base64");
	if (bytes.byteLength > maxBytes) throw new Error(`The file is larger than ${maxBytes / 1024 / 1024} MB.`);
	return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The `name` field as a file name: no slashes. */
function fileName(msg: Msg): string {
	const name = text(msg, "name", { max: MAX_FILENAME_CHARS, required: true, label: "file name" })!;
	if (/[\\/\0]/.test(name) || name === "." || name === "..") throw new Error("The file name can't contain slashes.");
	return name;
}

function answers(msg: Msg): Record<string, string> {
	const v = msg.answers;
	if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("The answers must be an object of question id to answer text.");
	const entries = Object.entries(v);
	if (entries.length > MAX_ANSWERS) throw new Error(`A submission can have at most ${MAX_ANSWERS} answers.`);
	for (const [id, a] of entries) {
		if (typeof a !== "string") throw new Error(`The answer to ${id} must be text.`);
		if (a.length > MAX_ANSWER_CHARS) throw new Error(`The answer to ${id} can be at most ${MAX_ANSWER_CHARS} characters.`);
	}
	return Object.fromEntries(entries) as Record<string, string>;
}

const MAX_CWD_CHARS = 4096;

/** The `output` field: text, possibly empty and of any length (the caller cuts it). */
function outputText(o: Msg, label: string): string {
	if (typeof o.output !== "string") throw new Error(`The ${label} must be text.`);
	return o.output;
}

function record(v: unknown, label: string): Msg {
	if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`The ${label} must be an object.`);
	return v as Msg;
}

function flag(o: Msg, field: string, label: string): true | undefined {
	const v = o[field];
	if (v === undefined || v === false) return undefined;
	if (v !== true) throw new Error(`The ${label} ${field} must be true or false.`);
	return true;
}

/** A command the page ran in a vm exercise's VM, checked field by field; output over MAX_TERMINAL_OUTPUT is cut. */
function logEntry(v: unknown): Omit<TerminalEntry, "seq" | "ranAt"> {
	const o = record(v, "entry");
	const command = text(o, "command", { max: MAX_COMMAND_CHARS, required: true, label: "entry command" })!;
	const output = outputText(o, "entry output");
	const exitCode = o.exitCode;
	if (exitCode !== null && !(typeof exitCode === "number" && Number.isSafeInteger(exitCode))) throw new Error("The entry exitCode must be a whole number or null.");
	const cwd = text(o, "cwd", { max: MAX_CWD_CHARS, required: true, label: "entry directory" })!;
	const durationMs = o.durationMs;
	if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) throw new Error("The entry durationMs must be a number of at least 0.");
	const cut = output.length > MAX_TERMINAL_OUTPUT;
	const timedOut = flag(o, "timedOut", "entry");
	const shellExited = flag(o, "shellExited", "entry");
	const truncated = flag(o, "truncated", "entry");
	const vmRestarted = flag(o, "vmRestarted", "entry");
	const node = o.node === undefined ? undefined : text(o, "node", { max: 15, required: true, label: "entry node" })!;
	return {
		command,
		output: cut ? output.slice(0, MAX_TERMINAL_OUTPUT) : output,
		exitCode,
		cwd,
		...(timedOut && { timedOut }),
		...(shellExited && { shellExited }),
		...(truncated || cut ? { truncated: true } : {}),
		...(vmRestarted && { vmRestarted }),
		...(node !== undefined && { node }),
		durationMs,
	};
}

/** What a vm exercise's setup or verify run reported, checked field by field. */
function scriptResult(v: unknown, label: string): VmScriptResult {
	const o = record(v, label);
	if (typeof o.ok !== "boolean") throw new Error(`The ${label} ok must be true or false.`);
	const output = outputText(o, `${label} output`);
	const exitCode = o.exitCode;
	if (exitCode !== null && !(typeof exitCode === "number" && Number.isSafeInteger(exitCode))) throw new Error(`The ${label} exitCode must be a whole number or null.`);
	const durationMs = o.durationMs;
	if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) throw new Error(`The ${label} durationMs must be a number of at least 0.`);
	return { ok: o.ok, output: output.length > MAX_TERMINAL_OUTPUT ? output.slice(0, MAX_TERMINAL_OUTPUT) : output, exitCode, durationMs };
}

function httpUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		throw new Error("The link is not a valid URL.");
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("A link must start with http:// or https://.");
	return url.href;
}

const textResponse = (status: number, message: string, headers: Record<string, string> = {}) =>
	new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers } });

/** The request's body as text, or undefined once it is larger than `max` bytes. */
async function limitedBody(req: Request, max: number): Promise<string | undefined> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of req.body ?? []) {
		size += chunk.byteLength;
		if (size > max) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

const NO_VOICE_KEY = "Add an ElevenLabs API key to make voice calls.";

async function voiceKey(voice: VoiceOptions): Promise<string> {
	const key = await voice.keys.get();
	if (!key) throw new Error(NO_VOICE_KEY);
	return key;
}

/** SPEECH_PATH: the text of a SpeechRequest as MP3, passed through from ElevenLabs as it arrives. */
async function speechResponse(voice: VoiceOptions, req: Request): Promise<Response> {
	if (req.method !== "POST") return textResponse(405, "Speech is asked for with POST.", { Allow: "POST" });
	if (!req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return textResponse(415, "The request must be JSON.");
	const body = await limitedBody(req, MAX_SPEECH_BODY_BYTES);
	if (body === undefined) return textResponse(413, "The request is too large.");
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return textResponse(400, "The request is not valid JSON.");
	}
	const { text: spoken, voiceId } = (parsed ?? {}) as { text?: unknown; voiceId?: unknown };
	if (typeof spoken !== "string" || !spoken.trim()) return textResponse(400, "There is no text to speak.");
	if (spoken.length > MAX_SPEECH_CHARS) return textResponse(413, `The text can be at most ${MAX_SPEECH_CHARS} characters.`);
	if (voiceId !== undefined && !isVoiceId(voiceId)) return textResponse(400, "That is not a voice id.");
	const key = await voice.keys.get();
	if (!key) return textResponse(409, NO_VOICE_KEY);
	try {
		const audio = await voice.client.speech(key, { text: spoken, ...(voiceId !== undefined && { voiceId }) }, req.signal);
		return new Response(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
	} catch (e) {
		if (e instanceof VoiceError) return textResponse(e.status, e.message);
		return textResponse(502, "The speech could not be made. Try again.");
	}
}

const planMessage = (snapshot: PlanSnapshot): LearnServerMessage => ({ type: "learn.plan", snapshot });
const snapshotMessage = (snapshot: WorkspaceSnapshot): LearnServerMessage => ({ type: "learn.workspace", snapshot });

export function learnPage(store: LearnStoreApi, opts: LearnPageOptions): LearnPage {
	const onError = opts.onError ?? ((e: Error) => console.error(`metalearn: ${e.message}`));
	// The page compares a session's cwd with `root` to tell the lobby, so it is the principal's own root.
	const mayAuthor = (principal?: string) => opts.canAuthor?.(principal) ?? true;
	const maxFileBytes = (principal?: string) => opts.maxFileBytes?.(principal) ?? DEFAULT_REFERENCE_BYTES;
	// Leaving needs the host's deleteWorkspace: without it the page is told it can't, so it shows no action.
	const mayLeave = (principal?: string) => !!opts.deleteWorkspace && (opts.canLeave?.(principal) ?? true);
	const workspacesMessage = (principal?: string): LearnServerMessage => ({ type: "learn.workspaces", workspaces: store.listWorkspaces(principal), root: store.rootOf(principal), ...(!mayAuthor(principal) && { canAuthor: false }), ...(!mayLeave(principal) && { canLeave: false }) });
	/** Refuses a request to author a course, for a principal who may not. */
	const authoring = (principal?: string) => {
		if (!mayAuthor(principal)) throw new Error("You can't create courses here; courses are given to you and appear in your workspace list.");
	};

	/** A workspace the principal owns; another user's is reported exactly like an unknown id. */
	const owned = (id: string, principal?: string) => {
		const ws = store.workspace(id);
		if (!ws || (principal !== undefined && ws.owner !== principal)) throw new Error(`There is no workspace "${id}".`);
		return ws;
	};
	const existing = (id: string, principal?: string) => owned(id, principal).id;

	/** The course lobby session `id` of `owner` plans, when it is theirs. */
	const plannedCourse = (id: string, owner: string | undefined): string | undefined => {
		try {
			const course = store.plan(id)?.workspaceId;
			const ws = course === undefined ? undefined : store.workspace(course);
			return ws && ws.owner === owner ? ws.id : undefined;
		} catch {
			return undefined; // not a plannable session id
		}
	};

	/** The planner chats as the pages were last told of them (session id to course), to tell when a plan change moves one. */
	const links = new Map<string, string>();
	const noteLink = (id: string, course: string | undefined) => void (course === undefined ? links.delete(id) : links.set(id, course));

	/** `principal`'s live sessions that are in a workspace, with the cap, and their live planner chats (lobby sessions). */
	const chatsMessage = (principal?: string): LearnServerMessage => {
		const chats: { sessionId: string; workspaceId: string }[] = [];
		const planners: { sessionId: string; workspaceId: string }[] = [];
		for (const e of opts.sessions.all(principal)) {
			const ws = store.workspaceByDir(e.session.cwd);
			if (ws && ws.owner === e.owner) chats.push({ sessionId: e.id, workspaceId: ws.id });
			const lobby = ws ? undefined : store.lobbyOwner(e.session.cwd);
			const course = lobby && lobby.owner === e.owner ? plannedCourse(e.id, e.owner) : undefined;
			noteLink(e.id, course);
			if (course !== undefined) planners.push({ sessionId: e.id, workspaceId: course });
		}
		return { type: "learn.chats", chats, planners, ...(opts.maxChatsPerWorkspace !== undefined && { maxPerWorkspace: opts.maxChatsPerWorkspace }) };
	};

	/** The live session `id`, which must be in workspace `wid`'s folder: the learner is talking to that workspace's tutor. */
	const sessionOf = (wid: string, id: string, principal?: string) => {
		const entry = opts.sessions.all(principal).find((e) => e.id === id);
		if (!entry) throw new Error("That session is not open any more; reopen the workspace.");
		if (store.workspaceByDir(entry.session.cwd)?.id !== wid) throw new Error("That session belongs to another workspace; reopen this workspace.");
		return entry.session;
	};

	type LiveSession = ReturnType<LearnPageOptions["sessions"]["all"]>[number]["session"];

	/** The sessions (by id) whose turn learn.resumeSay stopped, until they are idle. A message queued behind a stopped turn
	 *  is only kept as a note for the next prompt, with no turn of its own, so what is said or submitted meanwhile waits. */
	const stopping = new Map<string, Promise<void>>();
	const stopTurn = async (session: LiveSession) => {
		await session.stop();
		// stop() only interrupts: the turn ends afterwards.
		const until = Date.now() + STOP_WAIT_MS;
		while (session.busy && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
	};

	/** Whether all the session is doing is the turn that answers the last thing said: that message started the turn (it was
	 *  not queued behind other work), the turn is still on, and nothing was added or queued since. */
	const answeringSpeech = (session: LiveSession): boolean => {
		if (!session.busy) return false;
		const events = session.history();
		const at = events.findLastIndex((e) => e.type === "user" && "hidden" in e && spokenText(e.text) !== undefined);
		const said = events[at];
		if (said?.type !== "user" || said.role !== TUTOR || said.source !== "chat") return false;
		const since = events.slice(at + 1);
		const started = since.filter((e) => e.type === "turn-start");
		return started.length === 1 && started[0]!.role === TUTOR && !since.some((e) => e.type === "user" || e.type === "turn-end");
	};

	/** Unowned data is legacy single-user data once users sign in: no signed-in user may see it. */
	const hidden = (owner: string | undefined) => owner === undefined && opts.multiUser;

	/** Whether `cwd` is the lobby of `principal` (the workspaces root without one). */
	const isLobby = (cwd: string, principal?: string) => {
		const lobby = store.lobbyOwner(cwd);
		return lobby !== undefined && lobby.owner === principal;
	};

	/** The `sessionId` of a message: a live session in the lobby (the workspaces root), where courses are planned. */
	const lobbySession = (msg: Msg, principal?: string): string => {
		const id = sessionId(msg);
		const entry = opts.sessions.all(principal).find((e) => e.id === id);
		if (!entry) throw new Error("That session is not open any more; start a new chat.");
		if (!isLobby(entry.session.cwd, principal)) throw new Error("Courses are planned in the lobby chat; this session belongs to a workspace.");
		return id;
	};

	/** An open vm terminal exercise of the workspace, for the messages the page sends about its VM. */
	const openVmExercise = (id: string, widgetId: number) => {
		if (!opts.vm) throw new Error("VM terminal exercises are not available in this session.");
		const widget = store.widget(id, widgetId);
		if (!widget) throw new Error(`There is no widget #${widgetId} in this workspace.`);
		if (!isVmExercise(widget.payload)) throw new Error(`Widget #${widgetId} is not a vm terminal exercise.`);
		if (widget.status !== "open") throw new Error(`Widget #${widgetId} is ${widget.status}, not open for commands.`);
		return widget;
	};

	/** An open host terminal exercise of the workspace (one whose commands run on the server), for learn.run and learn.resetTerminal. */
	const openHostExercise = (id: string, widgetId: number, principal: string | undefined) => {
		const runner = opts.terminal;
		if (!runner) throw new Error("Terminal exercises are off in this session (--no-run-code).");
		if (opts.hostTerminal && !opts.hostTerminal(principal)) throw new Error("Host terminal exercises are off here.");
		const widget = store.widget(id, widgetId);
		if (!widget) throw new Error(`There is no widget #${widgetId} in this workspace.`);
		if (!isTerminalExercise(widget.payload)) throw new Error(`Widget #${widgetId} is not a terminal exercise.`);
		if (isVmExercise(widget.payload)) throw new Error(`Widget #${widgetId} runs its commands in the VM in your browser, not on the server.`);
		if (widget.status !== "open") throw new Error(`Widget #${widgetId} is ${widget.status}, not open for commands.`);
		return { widget, runner };
	};

	// A terminal exercise's shell lives only while the widget is open: once it is submitted, graded from plain chat or
	// superseded by a newer widget, its shell (and anything still running in it) is killed.
	const terminal = opts.terminal;
	if (terminal)
		store.subscribe((id) => {
			if (id === undefined) return;
			for (const widgetId of terminal.live(id)) if (store.widget(id, widgetId)?.status !== "open") terminal.close(id, widgetId);
		});

	const voiceOn = () => {
		if (!opts.voice) throw new Error("Voice calls are off here.");
		return opts.voice;
	};
	/** The saved key couldn't be written to secure storage, so it only lives as long as this process. */
	let unpersisted = false;
	const voiceStatus = (configured: boolean): LearnServerMessage => {
		if (opts.voice?.keys.managed) return { type: "learn.voiceStatus", configured, managed: true };
		return configured ? { type: "learn.voiceStatus", configured, ...(unpersisted && { persisted: false }) } : { type: "learn.voiceStatus", configured };
	};
	/** The `workspaceId` and `sessionId` of a call message: the principal's own live chat of their workspace. */
	const callChat = (msg: Msg, principal?: string) => {
		const wid = existing(workspaceId(msg), principal);
		const id = sessionId(msg);
		return { id, session: sessionOf(wid, id, principal) };
	};

	/** The voice messages; all of them are refused without `voice`. */
	const onVoice = async (msg: LearnClientMessage & Msg, ctx: Pick<MessageContext, "reply" | "principal">): Promise<boolean> => {
		const voice = voiceOn();
		const ok = () => ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
		switch (msg.type) {
			case "learn.voiceStatus":
				ctx.reply(voiceStatus(!!(await voice.keys.get())));
				break;
			case "learn.setVoiceKey": {
				if (voice.keys.managed) throw new Error("The ElevenLabs API key is provided by the host and can't be changed here.");
				const key = text(msg, "key", { max: MAX_VOICE_KEY_CHARS, required: true, label: "API key" })!.trim();
				// It goes into a request header.
				if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("That doesn't look like an API key: it has spaces or unusual characters.");
				// A key ElevenLabs refuses is not saved, and leaves a working one in place.
				await voice.client.token(key);
				unpersisted = !(await voice.keys.set(key));
				ctx.reply(voiceStatus(true));
				break;
			}
			case "learn.removeVoiceKey":
				if (voice.keys.managed) throw new Error("The ElevenLabs API key is provided by the host and can't be removed here.");
				await voice.keys.delete();
				unpersisted = false;
				ctx.reply(voiceStatus(false));
				break;
			case "learn.listVoices":
				ctx.reply({ type: "learn.voices", voices: await voice.client.voices(await voiceKey(voice)).catch((e) => {
					// A restricted key may not read voices, which calls don't need.
					throw e instanceof VoiceError && e.refused ? new Error("The voices could not be listed (an ElevenLabs API key needs Voices read access for this). Calls work with the default voice.") : e;
				}), defaultVoiceId: DEFAULT_VOICE_ID } satisfies LearnServerMessage);
				break;
			case "learn.startCall": {
				const { id } = callChat(msg, ctx.principal);
				// The call is on before the waits below, so an endCall sent meanwhile ends it.
				const was = voice.calls.active(id);
				voice.calls.start(id);
				try {
					ctx.reply({ type: "learn.call", token: await voice.client.token(await voiceKey(voice)) } satisfies LearnServerMessage);
				} catch (e) {
					if (!was) voice.calls.end(id);
					throw e;
				}
				break;
			}
			case "learn.renewCall": {
				const { id } = callChat(msg, ctx.principal);
				if (!voice.calls.renew(id)) throw new Error("The call has ended; start it again.");
				ok();
				break;
			}
			case "learn.endCall": {
				const { id } = callChat(msg, ctx.principal);
				voice.calls.end(id);
				ok();
				break;
			}
			case "learn.say": {
				const { id, session } = callChat(msg, ctx.principal);
				if (!voice.calls.active(id)) throw new Error("The call has ended; start it again.");
				// No leading slash: speech is never a slash command.
				const said = text(msg, "text", { max: MAX_SAY_CHARS, required: true })!.replace(/^[\s/]+/, "").trim();
				if (!said) throw new Error("The text can't be empty.");
				// The widget they had heard: dropped unless it is one of this chat's, as losing the answer would be worse.
				const heard = typeof msg.widgetId === "number" && Number.isSafeInteger(msg.widgetId) ? store.widget(workspaceId(msg), msg.widgetId) : undefined;
				const widgetId = heard?.sessionId === id ? heard.id : undefined;
				// A turn being stopped ends first. The reply comes after the message is in the history, where
				// learn.resumeSay looks for it.
				const winding = stopping.get(id);
				if (winding) await winding;
				// Hidden: the page shows speech in the voice call transcript, not as a chat bubble. The history keeps it.
				session.after(TUTOR, spokenMessage(said, { replaces: msg.replaces === true, widgetId }), undefined, undefined, { hidden: true }).catch(onError);
				ok();
				break;
			}
			case "learn.resumeSay": {
				const { id, session } = callChat(msg, ctx.principal);
				if (!voice.calls.active(id)) throw new Error("The call has ended; start it again.");
				// Answered at once: the wait for the turn to end is learn.say's.
				const stopped = stopping.has(id) || answeringSpeech(session);
				if (stopped && !stopping.has(id)) stopping.set(id, stopTurn(session).catch(onError).finally(() => stopping.delete(id)));
				ctx.reply({ type: "learn.resumed", stopped } satisfies LearnServerMessage);
				break;
			}
		}
		return true;
	};

	const vmRoutes = opts.vm ? vmHandler() : undefined;
	const agyTools = opts.agyTools;
	const voice = opts.voice;
	const onRequest =
		agyTools || vmRoutes || voice
			? async (req: Request, url: URL) => {
					if (voice && url.pathname === SPEECH_PATH) return speechResponse(voice, req);
					return (await agyTools?.handle(req, url)) ?? (await vmRoutes?.(req, url));
				}
			: undefined;
	return {
		extension: () => ({ name: "learn", onRequest, ...(agyTools && { publicRoutes: (url: URL) => url.pathname.startsWith(AGY_MCP_PATH) }) }),
		onConnect: (send, ctx) => {
			// Every switch of session in the page connects again, so this is the chat being viewed.
			try {
				store.setViewedSession(ctx.sessionId, ctx.principal);
			} catch (e) {
				opts.onError?.(e as Error);
			}
			send({ type: "learn.config", demos: !!opts.demos, ...(opts.voice && { voice: true }) } satisfies LearnServerMessage);
			send(workspacesMessage(ctx.principal));
			send(chatsMessage(ctx.principal));
			const ws = store.workspaceByDir(ctx.session.cwd);
			if (ws && (ctx.principal === undefined || ws.owner === ctx.principal)) send(snapshotMessage(store.snapshot(ws.id)));
			else if (isLobby(ctx.session.cwd, ctx.principal)) send(planMessage(store.planSnapshot(ctx.sessionId)));
		},
		onMessage: (raw, ctx) => {
			if (!raw.type.startsWith("learn.")) return false;
			const msg = raw as LearnClientMessage & Msg;
			switch (msg.type) {
				case "learn.list":
					ctx.reply(workspacesMessage(ctx.principal));
					return true;
				case "learn.get": {
					const id = existing(workspaceId(msg), ctx.principal);
					ctx.reply(snapshotMessage(store.snapshot(id)));
					return true;
				}
				case "learn.getPlan": {
					const id = lobbySession(msg, ctx.principal);
					ctx.reply(planMessage(store.planSnapshot(id)));
					return true;
				}
				case "learn.addDraftFile": {
					authoring(ctx.principal);
					const id = lobbySession(msg, ctx.principal);
					const name = fileName(msg);
					const data = decodeBase64(msg.data, maxFileBytes(ctx.principal));
					if (!data.byteLength) throw new Error("The file is empty.");
					store.addDraftFile(id, { name, data }, ctx.principal);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.removeDraftFile": {
					authoring(ctx.principal);
					const id = lobbySession(msg, ctx.principal);
					store.removeDraftFile(id, fileName(msg), ctx.principal);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.createFromPlan": {
					authoring(ctx.principal);
					const id = lobbySession(msg, ctx.principal);
					const ws = store.createFromPlan(id);
					// The chat stays on as the course's planner.
					opts.sessions.all(ctx.principal).find((e) => e.id === id)?.session.rename(PLANNER_TITLE);
					ctx.reply({ type: "learn.opened", workspaceId: ws.id, sessionId: opts.openWorkspace(ws.id, ctx.principal).sessionId } satisfies LearnServerMessage);
					return true;
				}
				case "learn.updateFromPlan": {
					authoring(ctx.principal);
					const id = lobbySession(msg, ctx.principal);
					const plan = store.plan(id);
					if (plan?.workspaceId) {
						const course = existing(plan.workspaceId, ctx.principal);
						// A revision changes the skill map under a tutor mid-turn; attached files alone don't.
						if (hasProposal(plan) && opts.sessions.all(ctx.principal).some((e) => e.session.busy && store.workspaceByDir(e.session.cwd)?.id === course)) throw new Error("The tutor is working in this course; wait for it to finish or stop it, then update the course.");
					}
					store.updateFromPlan(id);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.openPlanner": {
					authoring(ctx.principal);
					const id = existing(workspaceId(msg), ctx.principal);
					if (!opts.openPlanner) throw new Error("Planner chats can't be opened here.");
					ctx.reply({ type: "learn.opened", workspaceId: id, sessionId: opts.openPlanner(id, ctx.principal).sessionId } satisfies LearnServerMessage);
					return true;
				}
				case "learn.update": {
					const id = existing(workspaceId(msg), ctx.principal);
					const name = text(msg, "name", { max: MAX_NAME_CHARS, required: msg.name !== undefined })?.trim();
					const goal = text(msg, "goal", { max: MAX_GOAL_CHARS })?.trim();
					const level = target(msg);
					if (name === undefined && goal === undefined && level === undefined) throw new Error("Give a name, goal or target to change.");
					store.updateWorkspace(id, { ...(name !== undefined && { name }), ...(goal !== undefined && { goal }), ...(level !== undefined && { target: level }) });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.open": {
					const id = existing(workspaceId(msg), ctx.principal);
					ctx.reply({ type: "learn.opened", workspaceId: id, sessionId: opts.openWorkspace(id, ctx.principal).sessionId } satisfies LearnServerMessage);
					return true;
				}
				case "learn.newChat": {
					const id = existing(workspaceId(msg), ctx.principal);
					ctx.reply({ type: "learn.opened", workspaceId: id, sessionId: opts.newChat(id, ctx.principal).sessionId } satisfies LearnServerMessage);
					return true;
				}
				case "learn.deleteWorkspace": {
					const remove = opts.deleteWorkspace;
					if (!remove || !mayLeave(ctx.principal)) throw new Error("You can't leave courses here.");
					const id = existing(workspaceId(msg), ctx.principal);
					return remove(id, ctx.principal).then(() => {
						ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
						return true;
					});
				}
				case "learn.addFile": {
					const id = existing(workspaceId(msg), ctx.principal);
					const name = fileName(msg);
					const mimeType = text(msg, "mimeType", { max: 200, label: "file type" });
					const data = decodeBase64(msg.data, maxFileBytes(ctx.principal));
					if (!data.byteLength) throw new Error("The file is empty.");
					store.addFile(id, { name, ...(mimeType && { mimeType }), data });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.addNote": {
					const id = existing(workspaceId(msg), ctx.principal);
					const title = text(msg, "title", { max: MAX_TITLE_CHARS, required: true, label: "note title" })!.trim();
					const body = text(msg, "text", { max: MAX_NOTE_CHARS, required: true, label: "note" })!;
					store.addNote(id, { title, text: body });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.addLink": {
					const id = existing(workspaceId(msg), ctx.principal);
					const url = httpUrl(text(msg, "url", { max: MAX_URL_CHARS, required: true, label: "link" })!);
					const title = text(msg, "title", { max: MAX_TITLE_CHARS, label: "link title" })?.trim();
					store.addLink(id, { url, ...(title && { title }) });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.removeReference": {
					const id = existing(workspaceId(msg), ctx.principal);
					const referenceId = whole(msg, "referenceId", "reference id");
					if (!store.listReferences(id).some((r) => r.id === referenceId)) throw new Error(`There is no reference #${referenceId} in this workspace.`);
					store.removeReference(id, referenceId);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.startPlacement": {
					const ws = owned(workspaceId(msg), ctx.principal);
					const id = ws.id;
					const session = sessionOf(id, sessionId(msg), ctx.principal);
					// A course created from a plan arrives with its skill map (agreed while planning): the tutor keeps it. In a
					// retry, a map means the same (the planned one, or what the failed turn saved).
					const request = store.skillMap(id) ? PLANNED_PLACEMENT_REQUEST : PLACEMENT_REQUEST;
					if (ws.phase === "setup") {
						store.setPhase(id, "placement", "learner");
					} else {
						// A retry: the first turn failed before the placement exam was shown. A skill map it saved may be overwritten.
						if (ws.phase !== "placement" || store.listWidgets(id).some(isPlacementExam)) throw new Error(`The placement can only start from setup; this workspace is in the ${ws.phase} phase.`);
						// Any chat of the workspace may be running the first placement turn, not only the one asking.
						if (opts.sessions.all(ctx.principal).some((e) => e.session.busy && store.workspaceByDir(e.session.cwd)?.id === id)) throw new Error("The tutor is still working on the placement; wait for it to finish or stop it.");
					}
					// The turn is the tutor's to run; nothing here waits on it. Errors show in the session's own chat too.
					session.after(TUTOR, request, undefined, undefined, { hidden: true }).catch(onError);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.submit": {
					const id = existing(workspaceId(msg), ctx.principal);
					const widgetId = whole(msg, "widgetId", "widget id");
					const session = sessionOf(id, sessionId(msg), ctx.principal);
					const given = answers(msg);
					const before = store.widget(id, widgetId);
					if (!before) throw new Error(`There is no widget #${widgetId} in this workspace.`);
					if (before.status !== "open") throw new Error(`Widget #${widgetId} is ${before.status}, not open for answers.`);
					if (msg.verify !== undefined && !isVmExercise(before.payload)) throw new Error(`Widget #${widgetId} is not a vm terminal exercise, so it takes no verify result.`);
					const verify = msg.verify === undefined ? undefined : scriptResult(msg.verify, "verify result");
					const widget = store.submitWidget(id, widgetId, given, verify);
					const submit = () => session.after(TUTOR, formatSubmission(widget, widget.answers ?? given), undefined, undefined, { hidden: true });
					(stopping.get(sessionId(msg))?.then(submit) ?? submit()).catch(onError);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.run": {
					const id = existing(workspaceId(msg), ctx.principal);
					const widgetId = whole(msg, "widgetId", "widget id");
					const command = text(msg, "command", { max: MAX_COMMAND_CHARS, required: true })!;
					const { widget, runner } = openHostExercise(id, widgetId, ctx.principal);
					// Checked before running, so no command runs that the log would then refuse.
					if ((widget.terminal?.length ?? 0) >= MAX_TERMINAL_ENTRIES) throw new Error(`This terminal exercise already has ${MAX_TERMINAL_ENTRIES} commands, the most it logs; submit it.`);
					runner
						.run(id, widgetId, store.scratchDir(id), command)
						.then((result) => {
							const entry = store.addTerminalEntry(id, widgetId, result);
							ctx.reply({ type: "learn.ran", widgetId, entry } satisfies LearnServerMessage);
						})
						.catch((e) => ctx.reply({ type: "rejected", message: (e as Error).message } as never));
					return true;
				}
				case "learn.resetTerminal": {
					const id = existing(workspaceId(msg), ctx.principal);
					const widgetId = whole(msg, "widgetId", "widget id");
					const { runner } = openHostExercise(id, widgetId, ctx.principal);
					// The next learn.run starts a fresh shell; the log and the scratch folder's files are left as they are.
					runner.close(id, widgetId);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.log": {
					const id = existing(workspaceId(msg), ctx.principal);
					const widgetId = whole(msg, "widgetId", "widget id");
					const widget = openVmExercise(id, widgetId);
					if ((widget.terminal?.length ?? 0) >= MAX_TERMINAL_ENTRIES) throw new Error(`This terminal exercise already has ${MAX_TERMINAL_ENTRIES} commands, the most it logs; submit it.`);
					const logged = logEntry(msg.entry);
					const nodes = (isVmExercise(widget.payload) ? widget.payload.vmNodes : undefined);
					if (nodes && (logged.node === undefined || !nodes.includes(logged.node))) throw new Error(`The entry node must be one of this exercise's nodes: ${nodes.join(", ")}.`);
					if (!nodes && logged.node !== undefined) throw new Error("This exercise has a single VM, so an entry takes no node.");
					const entry = store.addTerminalEntry(id, widgetId, logged);
					ctx.reply({ type: "learn.ran", widgetId, entry } satisfies LearnServerMessage);
					return true;
				}
				case "learn.vmSetup": {
					const id = existing(workspaceId(msg), ctx.principal);
					const widgetId = whole(msg, "widgetId", "widget id");
					const widget = openVmExercise(id, widgetId);
					const result = scriptResult(msg.result, "setup result");
					// A failed first setup means the learner cannot do the exercise: the tutor shows a fixed one. The message must
					// name a live session of this workspace (checked first, so nothing is stored when it doesn't).
					const session = result.ok ? undefined : sessionOf(id, sessionId(msg), ctx.principal);
					const first = store.setVmSetup(id, widgetId, result);
					if (first && session) session.after(TUTOR, setupFailedNotice(widget, result), undefined, undefined, { hidden: true }).catch(onError);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.demoExercise": {
					if (!opts.demos) throw new Error("The /demo command is only available in development mode (a source checkout), so there is no demo to show.");
					if (!opts.vm) throw new Error("VM terminal exercises are not available in this session, so there is no demo to show.");
					const id = existing(workspaceId(msg), ctx.principal);
					const sid = sessionId(msg);
					sessionOf(id, sid, ctx.principal);
					if (!isDemo(msg.demo)) throw new Error(`Unknown demo "${String(msg.demo)}"; choose one of: ${DEMOS.join(", ")}.`);
					const map = store.skillMap(id);
					// The widget must test a subskill of the course: the one in focus, else the first.
					const subskill = map?.focus ?? map?.subskills[0]?.id;
					if (!subskill) throw new Error("The course has no skill map yet, so a demo exercise has no subskill to test; start the course first.");
					const { payload, answerKey } = demoExercise(msg.demo, [subskill]);
					store.showWidget(id, { payload, answerKey, sessionId: sid });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.voiceStatus":
				case "learn.setVoiceKey":
				case "learn.removeVoiceKey":
				case "learn.listVoices":
				case "learn.startCall":
				case "learn.renewCall":
				case "learn.endCall":
				case "learn.say":
				case "learn.resumeSay":
					return onVoice(msg, ctx);
				default:
					return false;
			}
		},
		publishTo: (publish) => {
			// Owned data goes to its owner's clients only. Unowned data goes to everyone, unless users sign in: then it is
			// legacy single-user data that no signed-in user may see.
			const stopWorkspaces = store.subscribe((id, owner) => {
				if (hidden(owner)) return;
				const to = (msg: LearnServerMessage) => publish(msg, owner);
				to(workspacesMessage(owner));
				if (id === undefined) return;
				try {
					to(snapshotMessage(store.snapshot(id)));
					// An open planner chat's card follows the course.
					const live = new Set(opts.sessions.all(owner).map((e) => e.id));
					for (const sid of store.plannersOf(id)) if (live.has(sid)) to(planMessage(store.planSnapshot(sid)));
				} catch {
					// the workspace is gone; the list above already says so
				}
			});
			const stopPlans = store.subscribePlans((sid, owner) => {
				if (hidden(owner)) return;
				try {
					publish(planMessage(store.planSnapshot(sid)), owner);
					// The chat may have got or lost its course.
					const course = plannedCourse(sid, owner);
					if (course !== links.get(sid)) {
						publish(chatsMessage(owner), owner);
						noteLink(sid, course);
					}
				} catch {
					// not a plannable session id
				}
			});
			// A session added or removed changes the chat list of its owner (unowned: everyone, or nobody with multiUser).
			const stopChats = opts.sessions.subscribe?.((e) => {
				if (e.type !== "added" && e.type !== "removed" && e.type !== "reordered") return;
				if (hidden(e.owner)) return;
				publish(chatsMessage(e.owner), e.owner);
			});
			return () => {
				stopWorkspaces();
				stopPlans();
				stopChats?.();
			};
		},
	};
}
