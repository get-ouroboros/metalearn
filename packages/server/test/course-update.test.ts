import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LearnStore, PLANNER_TITLE } from "@get-ouroboros/metalearn-core";
import { learnPage, type LearnPageOptions } from "../src/page.ts";

const dirs: string[] = [];
const stores: LearnStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const subs = [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }];
const plan = (name = "Course") => ({ name, goal: "g", target: 4 as const, topic: "t", technical: false, subskills: subs });

function setup(over: Partial<LearnPageOptions> = {}) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-page-update-")));
	dirs.push(base);
	const store = new LearnStore(join(base, "home"));
	stores.push(store);
	store.savePlan("la", plan(), "alice");
	const ws = store.createFromPlan("la");
	const live = new Map<string, { cwd: string; owner: string; busy?: boolean }>([
		["la", { cwd: store.rootOf("alice"), owner: "alice" }],
		["ta", { cwd: store.dirOf(ws.id), owner: "alice" }],
		["lb", { cwd: store.rootOf("bob"), owner: "bob" }],
	]);
	const sessions = {
		all: (p?: string) => [...live].filter(([, s]) => p === undefined || s.owner === p).map(([id, s]) => ({ id, owner: s.owner, session: { cwd: s.cwd, busy: !!s.busy, rename: () => {}, after: async () => {} } })),
	};
	const opened: [string, string | undefined][] = [];
	const page = learnPage(store, { sessions: sessions as never, openWorkspace: () => ({ sessionId: "s" }), newChat: () => ({ sessionId: "c" }), openPlanner: (id, p) => (opened.push([id, p]), { sessionId: "planner" }), multiUser: true, ...over });
	const replies: any[] = [];
	const as = (principal: string) => (msg: Record<string, unknown>) => page.onMessage(msg as never, { principal, reply: (m) => void replies.push(m) });
	return { store, page, ws, live, as, replies, opened };
}

test("updateFromPlan: applies for the owner; a revision waits for the course's chats; files alone don't", () => {
	const { store, ws, live, as, replies } = setup();
	const send = as("alice");
	const update = { type: "learn.updateFromPlan", sessionId: "la" };
	expect(() => send(update)).toThrow("nothing to apply");
	expect(() => as("bob")(update)).toThrow("not open any more");
	expect(() => as("bob")({ type: "learn.updateFromPlan", sessionId: "lb" })).toThrow("no course yet");
	store.savePlan("la", plan("Better"), "alice");
	live.get("ta")!.busy = true;
	expect(() => send(update)).toThrow("wait for it to finish");
	expect(store.workspace(ws.id)!.name).toBe("Course");
	live.get("ta")!.busy = false;
	send(update);
	expect(replies.at(-1)).toEqual({ type: "learn.ok" });
	expect(store.workspace(ws.id)!.name).toBe("Better");
	live.get("ta")!.busy = true;
	store.addDraftFile("la", { name: "n.md", data: new TextEncoder().encode("n") });
	send(update);
	expect(store.workspace(ws.id)!.referenceCount).toBe(1);
});

test("openPlanner: the owner's course only, when the host provides it", () => {
	const { ws, as, replies, opened } = setup();
	const open = { type: "learn.openPlanner", workspaceId: ws.id };
	expect(() => as("bob")(open)).toThrow(`There is no workspace "${ws.id}".`);
	as("alice")(open);
	expect(replies.at(-1)).toEqual({ type: "learn.opened", workspaceId: ws.id, sessionId: "planner" });
	expect(opened).toEqual([[ws.id, "alice"]]);
	const none = setup({ openPlanner: undefined });
	expect(() => none.as("alice")({ type: "learn.openPlanner", workspaceId: none.ws.id })).toThrow("can't be opened here");
});

test("a user who may not author can't update a course or open its planner", () => {
	const { ws, as } = setup({ canAuthor: () => false });
	for (const msg of [{ type: "learn.updateFromPlan", sessionId: "la" }, { type: "learn.openPlanner", workspaceId: ws.id }]) expect(() => as("alice")(msg)).toThrow("can't create courses");
});

test("learn.chats lists live planner chats; an open planner's card follows the course", () => {
	const { store, page, ws, live } = setup();
	const chats = () => {
		const sent: any[] = [];
		page.onConnect((m) => sent.push(m), { sessionId: "la", session: { cwd: store.rootOf("alice") }, principal: "alice" });
		return sent.find((m) => m.type === "learn.chats");
	};
	expect(chats()).toEqual({ type: "learn.chats", chats: [{ sessionId: "ta", workspaceId: ws.id }], planners: [{ sessionId: "la", workspaceId: ws.id }] });
	const out: [any, string | undefined][] = [];
	page.publishTo((m, p) => void out.push([m, p]));
	store.updateWorkspace(ws.id, { name: "Renamed" });
	const card = out.find(([m]) => m.type === "learn.plan")!;
	expect([card[1], card[0].snapshot.plan.name, card[0].snapshot.course.name]).toEqual(["alice", "Renamed", "Renamed"]);
	// a planner that isn't open gets nothing
	live.delete("la");
	out.length = 0;
	store.updateWorkspace(ws.id, { name: "Again" });
	expect(out.some(([m]) => m.type === "learn.plan")).toBe(false);
	// a chat that gets a course, or loses it, changes the list
	live.set("la", { cwd: store.rootOf("alice"), owner: "alice" });
	live.set("fresh", { cwd: store.rootOf("alice"), owner: "alice" });
	out.length = 0;
	store.linkPlanner("fresh", ws.id);
	expect(out.filter(([m]) => m.type === "learn.chats").at(-1)![0].planners.map((x: any) => x.sessionId)).toEqual(["la", "fresh"]);
	out.length = 0;
	store.deleteWorkspace(ws.id);
	expect(out.filter(([m]) => m.type === "learn.chats").at(-1)![0].planners).toEqual([]);
});

test("createFromPlan's chat is the course's planner", () => {
	const renamed: string[] = [];
	const { store } = setup();
	const sessions = { all: () => [{ id: "new", session: { cwd: store.workspacesRoot, rename: (t: string) => void renamed.push(t) } }] };
	const single = learnPage(store, { sessions: sessions as never, openWorkspace: () => ({ sessionId: "s" }), newChat: () => ({ sessionId: "c" }) });
	store.savePlan("new", plan("Other"));
	single.onMessage({ type: "learn.createFromPlan", sessionId: "new" } as never, { reply: () => {} });
	expect(renamed).toEqual([PLANNER_TITLE]);
});
