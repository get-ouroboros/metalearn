// The learning workspaces on the page, through upstream's server extension points: every client gets the workspace
// list (and the snapshot of the workspace its session is in) when it connects (onConnect) and again, through the
// server's publish, whenever the store changes (publishTo); the page's requests arrive as `learn.*` messages
// (onMessage), checked field by field, and are answered through ctx.reply.

import type { CustomMessage, MessageContext, Session } from "@get-ouroboros/ouroboros-server";
import { PLACEMENT_REQUEST, PLANNED_PLACEMENT_REQUEST, formatSubmission } from "./prompts.ts";
import type { TerminalRunner } from "./terminal.ts";
import {
	type LearnClientMessage,
	type LearnServerMessage,
	type LearnStoreApi,
	type PlanSnapshot,
	isPlacementExam,
	isTerminalExercise,
	LEVELS,
	type Level,
	MAX_COMMAND_CHARS,
	MAX_NOTE_CHARS,
	MAX_REFERENCE_BYTES,
	MAX_TERMINAL_ENTRIES,
	TUTOR,
	type WorkspaceSnapshot,
} from "./types.ts";

export const MAX_NAME_CHARS = 120;
export const MAX_GOAL_CHARS = 4000;
export const MAX_TITLE_CHARS = 200;
export const MAX_URL_CHARS = 2000;
export const MAX_FILENAME_CHARS = 255;
/** Most answers one submission may carry (an exam has at most 15 questions). */
export const MAX_ANSWERS = 50;
export const MAX_ANSWER_CHARS = 50_000;

/** What the page bridge needs besides the store. */
export interface LearnPageOptions {
	/** The live sessions (SessionManager): looked up by id for startPlacement and submit. */
	sessions: { all(): { id: string; session: Pick<Session, "cwd" | "after" | "busy"> }[] };
	/** Opens the workspace's session (session.ts, openWorkspace); throws a sentence when it can't. */
	openWorkspace: (workspaceId: string) => { sessionId: string };
	/** Where a failed background turn is reported. Default: console.error. */
	onError?: (e: Error) => void;
	/** The learner's shells for terminal exercises; undefined turns them off (--no-run-code). */
	terminal?: TerminalRunner;
}

export interface LearnPage {
	/** For startServer's onConnect: sends the client the workspace list and its session's workspace, if any. */
	onConnect: (send: (msg: unknown) => void, ctx: { sessionId: string; session: Pick<Session, "cwd"> }) => void;
	/** For startServer's onMessage: handles the `learn.*` messages (throwing a readable sentence when one is refused,
	 *  which upstream sends back as `rejected`, echoing the request id); false for any other type. */
	onMessage: (msg: CustomMessage, ctx: Pick<MessageContext, "reply">) => boolean;
	/** Publishes the workspace list, and the snapshot of a changed workspace, through `publish` (startServer's, to
	 *  every client) after every change to the store. Returns a function that stops it. */
	publishTo: (publish: (msg: LearnServerMessage) => void) => () => void;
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
export function decodeBase64(data: unknown): Uint8Array {
	if (typeof data !== "string") throw new Error("The file data must be base64 text.");
	// The encoded size is known before decoding anything: 4 characters per 3 bytes.
	if (data.length > Math.ceil(MAX_REFERENCE_BYTES / 3) * 4) throw new Error(`The file is larger than ${MAX_REFERENCE_BYTES / 1024 / 1024} MB.`);
	if (data.length % 4 !== 0 || !BASE64.test(data)) throw new Error("The file data is not valid base64.");
	const bytes = Buffer.from(data, "base64");
	if (bytes.byteLength > MAX_REFERENCE_BYTES) throw new Error(`The file is larger than ${MAX_REFERENCE_BYTES / 1024 / 1024} MB.`);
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

const planMessage = (snapshot: PlanSnapshot): LearnServerMessage => ({ type: "learn.plan", snapshot });
const snapshotMessage = (snapshot: WorkspaceSnapshot): LearnServerMessage => ({ type: "learn.workspace", snapshot });

export function learnPage(store: LearnStoreApi, opts: LearnPageOptions): LearnPage {
	const onError = opts.onError ?? ((e: Error) => console.error(`metalearn: ${e.message}`));
	const workspacesMessage = (): LearnServerMessage => ({ type: "learn.workspaces", workspaces: store.listWorkspaces(), root: store.workspacesRoot });

	const existing = (id: string) => {
		if (!store.workspace(id)) throw new Error(`There is no workspace "${id}".`);
		return id;
	};

	/** The live session `id`, which must be in workspace `wid`'s folder: the learner is talking to that workspace's tutor. */
	const sessionOf = (wid: string, id: string) => {
		const entry = opts.sessions.all().find((e) => e.id === id);
		if (!entry) throw new Error("That session is not open any more; reopen the workspace.");
		if (store.workspaceByDir(entry.session.cwd)?.id !== wid) throw new Error("That session belongs to another workspace; reopen this workspace.");
		return entry.session;
	};

	/** The `sessionId` of a message: a live session in the lobby (the workspaces root), where courses are planned. */
	const lobbySession = (msg: Msg): string => {
		const id = sessionId(msg);
		const entry = opts.sessions.all().find((e) => e.id === id);
		if (!entry) throw new Error("That session is not open any more; start a new chat.");
		if (entry.session.cwd !== store.workspacesRoot) throw new Error("Courses are planned in the lobby chat; this session belongs to a workspace.");
		return id;
	};

	// A terminal exercise's shell lives only while the widget is open: once it is submitted, graded from plain chat or
	// superseded by a newer widget, its shell (and anything still running in it) is killed.
	const terminal = opts.terminal;
	if (terminal)
		store.subscribe((id) => {
			if (id === undefined) return;
			for (const widgetId of terminal.live(id)) if (store.widget(id, widgetId)?.status !== "open") terminal.close(id, widgetId);
		});

	return {
		onConnect: (send, ctx) => {
			send(workspacesMessage());
			const ws = store.workspaceByDir(ctx.session.cwd);
			if (ws) send(snapshotMessage(store.snapshot(ws.id)));
			else if (ctx.session.cwd === store.workspacesRoot) send(planMessage(store.planSnapshot(ctx.sessionId)));
		},
		onMessage: (raw, ctx) => {
			if (!raw.type.startsWith("learn.")) return false;
			const msg = raw as LearnClientMessage & Msg;
			switch (msg.type) {
				case "learn.list":
					ctx.reply(workspacesMessage());
					return true;
				case "learn.get": {
					const id = existing(workspaceId(msg));
					ctx.reply(snapshotMessage(store.snapshot(id)));
					return true;
				}
				case "learn.getPlan": {
					const id = lobbySession(msg);
					ctx.reply(planMessage(store.planSnapshot(id)));
					return true;
				}
				case "learn.addDraftFile": {
					const id = lobbySession(msg);
					const name = fileName(msg);
					const data = decodeBase64(msg.data);
					if (!data.byteLength) throw new Error("The file is empty.");
					store.addDraftFile(id, { name, data });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.removeDraftFile": {
					const id = lobbySession(msg);
					store.removeDraftFile(id, fileName(msg));
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.createFromPlan": {
					const id = lobbySession(msg);
					const ws = store.createFromPlan(id);
					ctx.reply({ type: "learn.opened", workspaceId: ws.id, sessionId: opts.openWorkspace(ws.id).sessionId } satisfies LearnServerMessage);
					return true;
				}
				case "learn.update": {
					const id = existing(workspaceId(msg));
					const name = text(msg, "name", { max: MAX_NAME_CHARS, required: msg.name !== undefined })?.trim();
					const goal = text(msg, "goal", { max: MAX_GOAL_CHARS })?.trim();
					const level = target(msg);
					if (name === undefined && goal === undefined && level === undefined) throw new Error("Give a name, goal or target to change.");
					store.updateWorkspace(id, { ...(name !== undefined && { name }), ...(goal !== undefined && { goal }), ...(level !== undefined && { target: level }) });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.open": {
					const id = existing(workspaceId(msg));
					ctx.reply({ type: "learn.opened", workspaceId: id, sessionId: opts.openWorkspace(id).sessionId } satisfies LearnServerMessage);
					return true;
				}
				case "learn.addFile": {
					const id = existing(workspaceId(msg));
					const name = fileName(msg);
					const mimeType = text(msg, "mimeType", { max: 200, label: "file type" });
					const data = decodeBase64(msg.data);
					if (!data.byteLength) throw new Error("The file is empty.");
					store.addFile(id, { name, ...(mimeType && { mimeType }), data });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.addNote": {
					const id = existing(workspaceId(msg));
					const title = text(msg, "title", { max: MAX_TITLE_CHARS, required: true, label: "note title" })!.trim();
					const body = text(msg, "text", { max: MAX_NOTE_CHARS, required: true, label: "note" })!;
					store.addNote(id, { title, text: body });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.addLink": {
					const id = existing(workspaceId(msg));
					const url = httpUrl(text(msg, "url", { max: MAX_URL_CHARS, required: true, label: "link" })!);
					const title = text(msg, "title", { max: MAX_TITLE_CHARS, label: "link title" })?.trim();
					store.addLink(id, { url, ...(title && { title }) });
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.removeReference": {
					const id = existing(workspaceId(msg));
					const referenceId = whole(msg, "referenceId", "reference id");
					if (!store.listReferences(id).some((r) => r.id === referenceId)) throw new Error(`There is no reference #${referenceId} in this workspace.`);
					store.removeReference(id, referenceId);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.startPlacement": {
					const id = existing(workspaceId(msg));
					const session = sessionOf(id, sessionId(msg));
					const ws = store.workspace(id)!;
					// A course created from a plan arrives with its skill map (agreed while planning): the tutor keeps it. In a
					// retry, a map means the same (the planned one, or what the failed turn saved).
					const request = store.skillMap(id) ? PLANNED_PLACEMENT_REQUEST : PLACEMENT_REQUEST;
					if (ws.phase === "setup") {
						store.setPhase(id, "placement", "learner");
					} else {
						// A retry: the first turn failed before the placement exam was shown. A skill map it saved may be overwritten.
						if (ws.phase !== "placement" || store.listWidgets(id).some(isPlacementExam)) throw new Error(`The placement can only start from setup; this workspace is in the ${ws.phase} phase.`);
						// Any chat of the workspace may be running the first placement turn, not only the one asking.
						if (opts.sessions.all().some((e) => e.session.busy && store.workspaceByDir(e.session.cwd)?.id === id)) throw new Error("The tutor is still working on the placement; wait for it to finish or stop it.");
					}
					// The turn is the tutor's to run; nothing here waits on it. Errors show in the session's own chat too.
					session.after(TUTOR, request, undefined, undefined, { hidden: true }).catch(onError);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.submit": {
					const id = existing(workspaceId(msg));
					const widgetId = whole(msg, "widgetId", "widget id");
					const session = sessionOf(id, sessionId(msg));
					const given = answers(msg);
					const before = store.widget(id, widgetId);
					if (!before) throw new Error(`There is no widget #${widgetId} in this workspace.`);
					if (before.status !== "open") throw new Error(`Widget #${widgetId} is ${before.status}, not open for answers.`);
					const widget = store.submitWidget(id, widgetId, given);
					session.after(TUTOR, formatSubmission(widget, widget.answers ?? given), undefined, undefined, { hidden: true }).catch(onError);
					ctx.reply({ type: "learn.ok" } satisfies LearnServerMessage);
					return true;
				}
				case "learn.run": {
					const id = existing(workspaceId(msg));
					const widgetId = whole(msg, "widgetId", "widget id");
					const command = text(msg, "command", { max: MAX_COMMAND_CHARS, required: true })!;
					if (!terminal) throw new Error("Terminal exercises are off in this session (--no-run-code).");
					const widget = store.widget(id, widgetId);
					if (!widget) throw new Error(`There is no widget #${widgetId} in this workspace.`);
					if (!isTerminalExercise(widget.payload)) throw new Error(`Widget #${widgetId} is not a terminal exercise.`);
					if (widget.status !== "open") throw new Error(`Widget #${widgetId} is ${widget.status}, not open for commands.`);
					// Checked before running, so no command runs that the log would then refuse.
					if ((widget.terminal?.length ?? 0) >= MAX_TERMINAL_ENTRIES) throw new Error(`This terminal exercise already has ${MAX_TERMINAL_ENTRIES} commands, the most it logs; submit it.`);
					terminal
						.run(id, widgetId, store.scratchDir(id), command)
						.then((result) => {
							const entry = store.addTerminalEntry(id, widgetId, result);
							ctx.reply({ type: "learn.ran", widgetId, entry } satisfies LearnServerMessage);
						})
						.catch((e) => ctx.reply({ type: "rejected", message: (e as Error).message } as never));
					return true;
				}
				default:
					return false;
			}
		},
		publishTo: (publish) => {
			const stopWorkspaces = store.subscribe((id) => {
				publish(workspacesMessage());
				if (id === undefined) return;
				try {
					publish(snapshotMessage(store.snapshot(id)));
				} catch {
					// the workspace is gone; the list above already says so
				}
			});
			const stopPlans = store.subscribePlans((sid) => {
				try {
					publish(planMessage(store.planSnapshot(sid)));
				} catch {
					// not a plannable session id
				}
			});
			return () => {
				stopWorkspaces();
				stopPlans();
			};
		},
	};
}
