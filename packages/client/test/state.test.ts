// The store's handling of learn.workspaces (canLeave, canAuthor, a vanished workspace), with upstream's client stubbed.
import { beforeAll, expect, mock, test } from "bun:test";

const handlers = new Map<string, (m: any) => void>();
let connection: (online: boolean) => void = () => {};
let sessionEvent: (e: any) => void = () => {};
let sessionSwitch: () => void = () => {};
const sent: any[] = [];
const switched: string[] = [];
/** How the next request is answered; default: learn.ok at once. */
let answer: (msg: any, opts?: { signal?: AbortSignal }) => Promise<any> = async () => ({ type: "learn.ok" });
mock.module("@get-ouroboros/ouroboros-client", () => ({
	isOnline: () => true,
	onConnection: (fn: (online: boolean) => void) => {
		connection = fn;
		return () => {};
	},
	onServerMessage: (type: string, fn: (m: any) => void) => void handlers.set(type, fn),
	onSessionEvent: (fn: (e: any) => void) => void (sessionEvent = fn),
	onSessionSwitch: (fn: () => void) => void (sessionSwitch = fn),
	onState: () => {},
	request: (msg: any, opts?: { signal?: AbortSignal }) => {
		sent.push(msg);
		return answer(msg, opts);
	},
	sessionId: undefined,
	switchSession: (id: string) => void switched.push(id),
}));

let state: typeof import("../src/state.ts");
beforeAll(async () => {
	state = await import("../src/state.ts");
	state.initState();
});
const publish = (m: object) => handlers.get("learn.workspaces")!({ type: "learn.workspaces", workspaces: [], root: "/r", ...m });

test("canLeave defaults to true and is false only when the server says so", () => {
	expect(state.learn.canLeave).toBe(true);
	publish({ canLeave: false });
	expect(state.learn.canLeave).toBe(false);
	publish({});
	expect(state.learn.canLeave).toBe(true);
	publish({ canLeave: true, canAuthor: false });
	expect(state.learn.canLeave).toBe(true);
	expect(state.learn.canAuthor).toBe(false);
});

test("leaveCourse sends learn.deleteWorkspace", async () => {
	await state.leaveCourse("w1");
	expect(sent.at(-1)).toEqual({ type: "learn.deleteWorkspace", workspaceId: "w1" });
});

test("a workspace that disappears loses its snapshot and is no longer current", () => {
	publish({ workspaces: [{ id: "w1" }] });
	state.learn.snapshots.set("w1", { dir: "/r/w1", workspace: { id: "w1" } } as never);
	state.learn.cwd = "/r/w1";
	publish({ workspaces: [{ id: "w1" }] });
	expect(state.learn.currentId).toBe("w1");
	publish({ workspaces: [] });
	expect(state.learn.snapshots.has("w1")).toBe(false);
	expect(state.learn.currentId).toBeUndefined();
});

const sessions = (...ids: string[]) => handlers.get("sessions")!({ type: "sessions", sessions: ids.map((id) => ({ id, cwd: "/r", busy: false })) });

test("leaving the course on show moves the page to the first session when the URL names none", async () => {
	switched.length = 0;
	publish({ workspaces: [{ id: "w1" }] });
	state.learn.cwd = "/r/w1";
	publish({ workspaces: [{ id: "w1" }] });
	expect(state.learn.currentId).toBe("w1");
	answer = async () => {
		sessions("lobby");
		return { type: "learn.ok" };
	};
	await state.leaveCourse("w1");
	expect(switched).toEqual(["lobby"]);
	answer = async () => ({ type: "learn.ok" });
});

test("leaveCourse resolves when its reply is lost but the course left the list", async () => {
	publish({ workspaces: [{ id: "w1" }] });
	// upstream dropped the socket the reply would come on: the request only ends by its signal
	answer = (_m, opts) => new Promise((_res, rej) => opts?.signal?.addEventListener("abort", () => rej(opts.signal!.reason)));
	const done = state.leaveCourse("w1");
	publish({ workspaces: [] });
	await done;
	answer = async () => ({ type: "learn.ok" });
});

test("leaveCourse rejects when refused and the course stays", async () => {
	publish({ workspaces: [{ id: "w1" }] });
	answer = async () => {
		throw new Error("You can't leave courses here.");
	};
	await expect(state.leaveCourse("w1")).rejects.toThrow("can't leave");
	answer = async () => ({ type: "learn.ok" });
});

test("the settings message sets the course file limit; one without maxUploadMB leaves it", () => {
	expect(state.learn.maxFileBytes).toBe(25 * 1024 * 1024);
	let notified = 0;
	const off = state.subscribe(() => notified++);
	const receive = handlers.get("settings")!;
	receive({ type: "settings", settings: { maxUploadMB: 40 } });
	expect(state.learn.maxFileBytes).toBe(40 * 1024 * 1024);
	receive({ type: "settings", settings: {} });
	expect(state.learn.maxFileBytes).toBe(40 * 1024 * 1024);
	expect(notified).toBe(1);
	off();
});

test("the host's uploadLimit wins over the setting until a reconnect, up to what one message carries", () => {
	const MB = 1024 * 1024;
	const setting = (maxUploadMB: number) => handlers.get("settings")!({ type: "settings", settings: { maxUploadMB } });
	const host = (maxFileBytes: number | "unlimited") => handlers.get("uploadLimit")!({ type: "uploadLimit", maxFileBytes });
	setting(40);
	host("unlimited");
	expect(state.learn.maxFileBytes).toBe(380 * MB);
	setting(20);
	expect(state.learn.maxFileBytes).toBe(380 * MB);
	host(5 * MB);
	expect(state.learn.maxFileBytes).toBe(5 * MB);
	host(500 * MB);
	expect(state.learn.maxFileBytes).toBe(380 * MB);
	connection(false);
	connection(true);
	expect(state.learn.maxFileBytes).toBe(20 * MB);
});

test("learn.chats carries the planner chats; absent means none", () => {
	const receive = handlers.get("learn.chats")!;
	receive({ type: "learn.chats", chats: [], planners: [{ sessionId: "p", workspaceId: "w1" }] });
	expect([...state.learn.planners]).toEqual([["p", "w1"]]);
	receive({ type: "learn.chats", chats: [] });
	expect(state.learn.planners.size).toBe(0);
});

test("openPlanner switches to the session the server names", async () => {
	switched.length = 0;
	answer = async () => ({ type: "learn.opened", workspaceId: "w1", sessionId: "p" });
	await state.openPlanner("w1");
	expect(sent.at(-1)).toEqual({ type: "learn.openPlanner", workspaceId: "w1" });
	expect(switched).toEqual(["p"]);
	answer = async () => ({ type: "learn.ok" });
});

test("spoken keeps the shown chat's lines, and is fresh only once a snapshot follows the history", () => {
	const said = (text: string, ts: number) => ({ type: "user", role: "tutor", source: "chat", hidden: true, text: `<spoken>\n${text}\n</spoken>`, ts });
	const replay = (sessionId: string, events: object[]) => handlers.get("replay")!({ type: "replay", sessionId, events });
	const snapshot = () => ({ workspace: { id: "w1", dir: "/r/w1" }, widgets: [] }) as any;
	const texts = () => state.spoken().lines.map((l) => l.text);
	let changes = 0;
	const off = state.onSpokenChange(() => changes++);
	state.learn.currentId = "w1";
	state.learn.snapshots.set("w1", snapshot());
	replay("a", [said("one", 1)]);
	expect(texts()).toEqual(["one"]);
	expect(state.spoken()).toMatchObject({ sessionId: "a", fresh: false });
	state.learn.snapshots.set("w1", snapshot());
	expect(state.spoken().fresh).toBe(true);
	sessionEvent(said("two", 2));
	sessionEvent({ type: "turn-start", role: "tutor" });
	expect(texts()).toEqual(["one", "two"]);
	expect(changes).toBe(2);
	sessionSwitch();
	expect(state.spoken()).toMatchObject({ lines: [], sessionId: undefined });
	expect(changes).toBe(3);
	off();
	state.learn.snapshots.delete("w1");
});
