import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ApiUsage, ClaudeBackend, loadSaved } from "@get-ouroboros/ouroboros-core";
import { LearnStore } from "../src/db.ts";
import { TUTOR } from "../src/defaults.ts";
import type { FixedRole } from "@get-ouroboros/ouroboros-protocol";
import { assertCanFork, deleteWorkspace, buildSession, LOBBY_TITLE, PLAN_TITLE_PROMPT, newWorkspaceChat, workspaceChats, openWorkspace, peerNote, resumeSession, createSessionManager, SessionStores, type SessionDeps, backendFactory, pauseSideChatsOnClosedBook, SIDE_REFUSED, syncTutorFixed, openStartSessions } from "../src/session.ts";
import { FakeTutor } from "../src/testing.ts";

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const c of closers.splice(0)) await c();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(over: Partial<SessionDeps> = {}) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-session-")));
	dirs.push(base);
	const store = new LearnStore(join(base, "home"));
	closers.push(() => store.close());
	const tutors: FakeTutor[] = [];
	const deps: SessionDeps = {
		store,
		tutor: { spec: "claude:claude-opus-5-5", effort: "medium" },
		yolo: false,
		sessionsDir: join(base, "sessions"),
		stores: new SessionStores(),
		createTutor: (o) => {
			const t = new FakeTutor(o);
			tutors.push(t);
			return t;
		},
		// no title model in tests
		generateTitle: async () => undefined,
		...over,
	};
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	return { base, store, deps, sessions, tutors };
}

test("one agent, the Tutor; the loop is off; the title is the workspace's name; a lobby's is written for the course being planned", async () => {
	const calls: { text: string; prompt?: string }[] = [];
	let reply: string | undefined = "Linear algebra basics";
	const { deps, store, sessions } = setup({
		generateTitle: async (text, options) => {
			calls.push({ text, prompt: typeof options === "string" ? undefined : options?.prompt });
			return reply;
		},
	});
	const ws = store.createWorkspace({ name: "Linear algebra" });
	const { session } = sessions.add("s1", undefined, store.dirOf(ws.id));
	expect(session.snapshot().agents).toEqual([{ id: TUTOR, label: "Tutor" }]);
	expect(session.snapshot().features).toEqual({ loop: false, questions: false, suggestions: false, notifications: false, research: false, pullRequests: false });
	expect(session.snapshot().roles[TUTOR]).toMatchObject({ spec: "claude:claude-opus-5-5", effort: "medium" });
	await session.chat(TUTOR, "hello");
	await Bun.sleep(20);
	expect(session.title).toBe("Linear algebra");
	expect(calls).toEqual([]);

	const lobby = buildSession(deps, "lobby", () => undefined);
	closers.push(() => lobby.close());
	expect(lobby.cwd).toBe(store.workspacesRoot);
	await lobby.chat(TUTOR, "teach me linear algebra");
	await Bun.sleep(20);
	expect(lobby.title).toBe("Linear algebra basics");
	expect(calls).toEqual([{ text: "teach me linear algebra", prompt: PLAN_TITLE_PROMPT }]);

	// no title from the model: the lobby's fixed one
	reply = undefined;
	const failed = buildSession(deps, "lobby2", () => undefined);
	closers.push(() => failed.close());
	await failed.chat(TUTOR, "hi");
	await Bun.sleep(20);
	expect(failed.title).toBe(LOBBY_TITLE);
	expect(calls).toHaveLength(2);

	// an owner who can't author courses has no planning: Welcome, with no model call
	deps.canAuthor = () => false;
	const learner = buildSession(deps, "lobby3", () => undefined, undefined, undefined, "u1");
	closers.push(() => learner.close());
	await learner.chat(TUTOR, "teach me linear algebra");
	await Bun.sleep(20);
	expect(learner.title).toBe(LOBBY_TITLE);
	expect(calls).toHaveLength(2);
});

test("a message's files are checked against maxFileBytes for the session's owner, asked at each message", async () => {
	let limit = 1024;
	const owners: (string | undefined)[] = [];
	const { deps } = setup({
		maxFileBytes: (owner) => {
			owners.push(owner);
			return limit;
		},
	});
	const s = buildSession(deps, "s1", () => undefined, undefined, undefined, "u1");
	const file = [{ name: "notes.txt", data: Buffer.alloc(2048, "a").toString("base64") }];
	await expect(s.chat(TUTOR, "read this", undefined, undefined, file)).rejects.toThrow("the limit is");
	limit = 4096;
	await s.chat(TUTOR, "read this", undefined, undefined, file);
	expect(owners).toEqual(["u1", "u1"]);
});

test("a lobby's title query gets the message's images and files, and its usage counts for the owner", async () => {
	const seen: { images?: unknown; files?: readonly string[]; reports: boolean }[] = [];
	const used = { model: "claude-haiku-5-5", input: 10, output: 3, cacheWrite: 0, cacheRead: 0 } as ApiUsage;
	const got: [string | undefined, ApiUsage][] = [];
	const { deps } = setup({
		onUsage: (owner, u) => void got.push([owner, u]),
		generateTitle: async (_text, options, images, files) => {
			const o = typeof options === "string" ? {} : (options ?? {});
			seen.push({ images, files, reports: !!o.onApiUsage });
			o.onApiUsage?.(used);
			return "Watercolour painting";
		},
	});
	const image = { mimeType: "image/png" as const, data: "iVBORw0KGgo=" };
	const lobby = buildSession(deps, "lobby", () => undefined, undefined, undefined, "u1");
	closers.push(() => lobby.close());
	await lobby.chat(TUTOR, "a course like this", [image], undefined, [{ name: "syllabus.txt", data: Buffer.from("week 1").toString("base64") }]);
	await Bun.sleep(20);
	expect(lobby.title).toBe("Watercolour painting");
	expect(seen).toEqual([{ images: [image], files: ["syllabus.txt"], reports: true }]);
	expect(got).toEqual([["u1", used]]);

	// without onUsage, no usage callback is passed
	delete deps.onUsage;
	const other = buildSession(deps, "lobby2", () => undefined, undefined, undefined, "u1");
	closers.push(() => other.close());
	await other.chat(TUTOR, "teach me watercolour");
	await Bun.sleep(20);
	expect(seen[1]).toMatchObject({ reports: false });
});

test("a host that routes the tutor through env or keeps user settings out gets no title model call", async () => {
	for (const over of [{ env: { ANTHROPIC_BASE_URL: "http://x" } }, { userSettings: false }] satisfies Partial<SessionDeps>[]) {
		const { deps } = setup(over);
		delete deps.generateTitle;
		const lobby = buildSession(deps, "lobby", () => undefined);
		closers.push(() => lobby.close());
		await lobby.chat(TUTOR, "teach me linear algebra");
		await Bun.sleep(20);
		expect(lobby.title).toBe(LOBBY_TITLE);
	}
});

test("the factory: the tutor gets the store and cwd, a side chat is side; only Claude models", () => {
	const { deps, store, tutors } = setup({ code: "open" });
	const ws = store.createWorkspace({ name: "A" });
	const dir = store.dirOf(ws.id);
	const s = buildSession(deps, "s1", () => undefined, dir);
	closers.push(() => s.close());
	expect(tutors).toHaveLength(1);
	// the tutor runs in the scratch folder; the session's cwd stays the workspace folder
	expect(tutors[0]!.opts).toMatchObject({ role: TUTOR, cwd: join(dir, "scratch"), workspaceId: ws.id, sessionId: "s1", yolo: false, code: "open" });
	expect(existsSync(join(dir, "scratch"))).toBe(true);
	expect(s.cwd).toBe(dir);
	expect(tutors[0]!.opts.store).toBe(store);
	const create = backendFactory(deps, "s1", dir, deps.stores.get("s1")!);
	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	expect(() => create("agy", { role: TUTOR, model: "x", effort: undefined, ...ask })).toThrow("Claude models only");
	create("claude", { role: TUTOR, model: "m", effort: "low", side: true, ...ask });
	expect(tutors.at(-1)!.opts.side).toBe(true);
	expect(tutors.at(-1)!.opts.cwd).toBe(join(dir, "scratch"));
	expect(tutors.at(-1)!.opts.yolo).toBeUndefined();
	expect(tutors.at(-1)!.opts.code).toBeUndefined();
	expect(backendFactory({ ...deps, createTutor: undefined }, "s1", dir, deps.stores.get("s1")!)("claude", { role: TUTOR, model: "m", effort: "low", ...ask })).toBeInstanceOf(ClaudeBackend);
});

test("a workspace session started by a hidden harness message is titled with the workspace's name; the lobby is not", async () => {
	const { store, sessions } = setup();
	const ws = store.createWorkspace({ name: "Linear algebra" });
	const { session } = sessions.add("s1", undefined, store.dirOf(ws.id));
	expect(session.title).toBeUndefined();
	await session.after(TUTOR, "Start the placement.", undefined, undefined, { hidden: true });
	expect(session.title).toBe("Linear algebra");

	const lobby = sessions.add("lobby");
	await lobby.session.after(TUTOR, "Start the placement.", undefined, undefined, { hidden: true });
	expect(lobby.session.title).toBeUndefined();
});

test("a workspace session that starts its conversation becomes the workspace's last session", async () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(deps, sessions, ws.id);
	expect(store.lastSession(ws.id)).toBeUndefined();
	await sessions.get(sessionId).session.chat(TUTOR, "hi");
	expect(store.lastSession(ws.id)).toBe(sessionId);
	// a lobby conversation records nothing
	const lobby = sessions.add("lobby");
	await lobby.session.chat(TUTOR, "hi");
	expect(store.workspaceByDir(lobby.session.cwd)).toBeUndefined();
});

test("openWorkspace: a new session in the folder, then the live one", () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const other = store.createWorkspace({ name: "B" });
	const a = openWorkspace(deps, sessions, ws.id);
	expect(sessions.get(a.sessionId).session.cwd).toBe(store.dirOf(ws.id));
	expect(openWorkspace(deps, sessions, ws.id)).toEqual(a);
	const b = openWorkspace(deps, sessions, other.id);
	expect(b.sessionId).not.toBe(a.sessionId);
	expect(sessions.all()).toHaveLength(2);
	expect(() => openWorkspace(deps, sessions, "nope")).toThrow("no workspace");
});

test("newWorkspaceChat: a fresh session in the workspace next to the live one; the cap counts the owner's chats there only", async () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "Algebra", owner: "alice" });
	const other = store.createWorkspace({ name: "Other", owner: "alice" });
	const bobWs = store.createWorkspace({ name: "Bob", owner: "bob" });
	// newWorkspaceChat with the cap at `max` (undefined: none)
	const chat = (id: string, owner: string, max?: number) => newWorkspaceChat({ ...deps, maxChatsPerWorkspace: max }, sessions, id, owner);
	const a = openWorkspace(deps, sessions, ws.id, "alice");
	const b = chat(ws.id, "alice", 2);
	expect(b.sessionId).not.toBe(a.sessionId);
	expect(sessions.get(b.sessionId).session.cwd).toBe(store.dirOf(ws.id));
	expect(sessions.get(b.sessionId).owner).toBe("alice");
	// opening the workspace reuses a live chat, so it never goes over
	expect(openWorkspace(deps, sessions, ws.id, "alice").sessionId).toBe(a.sessionId);
	expect(() => chat(ws.id, "alice", 2)).toThrow('You have 2 open chats in "Algebra". Close a chat to start another.');
	expect(() => chat(ws.id, "alice", 1)).toThrow('You have 1 open chat in "Algebra".');
	// lobby chats, other workspaces and other owners' chats don't count
	sessions.add("lobby", undefined, undefined, undefined, "alice");
	chat(other.id, "alice", 1);
	openWorkspace(deps, sessions, bobWs.id, "bob");
	expect(chat(bobWs.id, "bob", 2).sessionId).toBeTruthy();
	// no cap: always allowed
	chat(ws.id, "alice");
	// closing a chat frees a slot
	await sessions.close(b.sessionId, "alice");
	await sessions.close(a.sessionId, "alice");
	expect(() => chat(ws.id, "alice", 2)).not.toThrow();
	expect(() => chat(ws.id, "alice", 2)).toThrow("Close a chat");
	// someone else's workspace is reported like a missing one
	expect(() => chat(ws.id, "bob", 5)).toThrow("There is no workspace");
	expect(() => newWorkspaceChat(deps, sessions, "nope", "alice")).toThrow("no workspace");
});

test("the chat cap holds for forks sent together: the second is refused when the session is added", async () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "Algebra", owner: "alice" });
	deps.maxChatsPerWorkspace = 2;
	const a = openWorkspace(deps, sessions, ws.id, "alice");
	// both pass the early check (one chat open) before either is added
	expect(() => assertCanFork(deps, sessions, a.sessionId)).not.toThrow();
	const results = await Promise.allSettled([sessions.fork(a.sessionId), sessions.fork(a.sessionId)]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
	expect((refused.reason as Error).message).toBe('You have 2 open chats in "Algebra". Close a chat to start another.');
	expect(workspaceChats(store, sessions, ws.id, "alice")).toHaveLength(2);
	expect(() => assertCanFork(deps, sessions, a.sessionId)).toThrow("Close a chat");
	// a lobby chat's fork is never capped
	const lobby = sessions.add("lobby", undefined, undefined, undefined, "alice");
	expect(() => assertCanFork(deps, sessions, lobby.id)).not.toThrow();
});

test("openWorkspace: the saved last session is resumed with its conversation and transcript", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(first.deps, first.sessions, ws.id);
	const s1 = first.sessions.get(sessionId).session;
	await s1.chat(TUTOR, "teach me");
	first.deps.stores.flushHistory(sessionId);
	expect(first.store.lastSession(ws.id)).toBe(sessionId);

	// A new process: same home and sessions dir, no live sessions.
	const tutors: FakeTutor[] = [];
	const deps: SessionDeps = { ...first.deps, stores: new SessionStores(), createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) };
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	const reopened = openWorkspace(deps, sessions, ws.id);
	expect(reopened.sessionId).toBe(sessionId);
	const s2 = sessions.get(sessionId).session;
	expect(tutors[0]!.opts.resumeSessionId).toBe("c-1");
	expect(s2.history().some((e) => e.type === "user" && e.text === "teach me")).toBe(true);
	expect(s2.title).toBe("A");
});

test("openWorkspace: the first resumed tutor backend gets the saved cost; its cost updates are saved; side chats get neither", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(first.deps, first.sessions, ws.id);
	await first.sessions.get(sessionId).session.chat(TUTOR, "teach me");
	first.tutors[0]!.opts.onSessionCost?.(1.25);
	expect(first.tutors[0]!.opts.resumeCostUsd).toBeUndefined();
	expect(loadSaved(sessionId, first.deps.sessionsDir, [TUTOR]).roles[TUTOR]?.costUsd).toBe(1.25);

	const tutors: FakeTutor[] = [];
	const deps: SessionDeps = { ...first.deps, stores: new SessionStores(), createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) };
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	openWorkspace(deps, sessions, ws.id);
	expect(tutors[0]!.opts.resumeSessionId).toBe("c-1");
	expect(tutors[0]!.opts.resumeCostUsd).toBe(1.25);
	// The seeded cost survives the session's saves (an effort change saves the session without touching the cost), and a new cost replaces it.
	await sessions.get(sessionId).session.setEffort(TUTOR, "high");
	expect(loadSaved(sessionId, deps.sessionsDir, [TUTOR]).roles[TUTOR]?.effort).toBe("high");
	expect(loadSaved(sessionId, deps.sessionsDir, [TUTOR]).roles[TUTOR]?.costUsd).toBe(1.25);
	tutors[0]!.opts.onSessionCost?.(2);
	expect(loadSaved(sessionId, deps.sessionsDir, [TUTOR]).roles[TUTOR]?.costUsd).toBe(2);

	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	const create = backendFactory(deps, "s9", deps.store.dirOf(ws.id), deps.stores.get(sessionId)!, { sessionId: "c-9", costUsd: 3 });
	create("claude", { role: TUTOR, model: "m", effort: "low", side: true, ...ask });
	expect(tutors.at(-1)!.opts.resumeCostUsd).toBeUndefined();
	expect(tutors.at(-1)!.opts.onSessionCost).toBeUndefined();
	expect(tutors.at(-1)!.opts.resumeSessionId).toBeUndefined();
	create("claude", { role: TUTOR, model: "m", effort: "low", ...ask });
	expect(tutors.at(-1)!.opts.resumeCostUsd).toBe(3);
	create("claude", { role: TUTOR, model: "m", effort: "low", ...ask });
	expect(tutors.at(-1)!.opts.resumeCostUsd).toBeUndefined();
	expect(tutors.at(-1)!.opts.onSessionCost).toBeTypeOf("function");
});

test("openWorkspace: a saved session that can't be loaded falls through to a new one", () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "A" });
	store.setLastSession(ws.id, "gone");
	const notices: string[] = [];
	const { sessionId } = openWorkspace({ ...deps, onNotice: (t) => notices.push(t) }, sessions, ws.id);
	expect(sessionId).not.toBe("gone");
	expect(notices[0]).toContain("could not resume");
});

test("no upstream folder workspaces: no root, yet a workspace still opens in its folder", () => {
	const { deps, store, sessions } = setup();
	expect(sessions.root).toBeUndefined();
	expect(() => sessions.dirs()).toThrow();
	const ws = store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(deps, sessions, ws.id);
	expect(sessions.get(sessionId).session.cwd).toBe(store.dirOf(ws.id));
	// No new session in a folder by path; a plain new one (the sidebar's "+", /new) is a lobby session.
	expect(() => sessions.create(store.dirOf(ws.id))).toThrow();
	expect(sessions.create().session.cwd).toBe(store.workspacesRoot);
});

test("opening a workspace whose folder was deleted recreates it and opens there", () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "A" });
	rmSync(store.dirOf(ws.id), { recursive: true, force: true });
	const { sessionId } = openWorkspace(deps, sessions, ws.id);
	expect(store.workspaceByDir(sessions.get(sessionId).session.cwd)?.id).toBe(ws.id);
});

test("the peer note: other sessions of the same workspace, none in the lobby", async () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const a = openWorkspace(deps, sessions, ws.id);
	const dir = store.dirOf(ws.id);
	const b = sessions.add("second", undefined, dir);
	await b.session.chat(TUTOR, "study eigenvalues");
	const note = peerNote(sessions, store, a.sessionId)!;
	expect(note).toContain("same workspace");
	expect(note).toContain("1)");
	expect(peerNote(sessions, store, "second")).toBeUndefined();
	const lobby = sessions.add("lobby");
	const other = sessions.add("lobby-2");
	await other.session.chat(TUTOR, "hello");
	expect(peerNote(sessions, store, lobby.id)).toBeUndefined();
});

test("a lobby session's tutor keeps the session's cwd and has no workspace", () => {
	const { deps, store, tutors } = setup();
	const lobby = buildSession(deps, "lobby", () => undefined);
	closers.push(() => lobby.close());
	expect(tutors[0]!.opts.cwd).toBe(store.workspacesRoot);
	expect(tutors[0]!.opts.workspaceId).toBeUndefined();
});

test("a resumed workspace session gets metalearn's peer note, not upstream's", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(first.deps, first.sessions, ws.id);
	await first.sessions.get(sessionId).session.chat(TUTOR, "teach me");
	first.deps.stores.flushHistory();

	const tutors: FakeTutor[] = [];
	const deps: SessionDeps = { ...first.deps, stores: new SessionStores(), createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) };
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	openWorkspace(deps, sessions, ws.id);
	const other = sessions.add("second", undefined, first.store.dirOf(ws.id));
	await other.session.chat(TUTOR, "study eigenvalues");
	await sessions.get(sessionId).session.chat(TUTOR, "again");
	const sent = tutors[0]!.prompts.join("\n");
	expect(sent).toContain("Other metalearn sessions of this same workspace");
	expect(sent).not.toContain("coding");
});

test("the stores: started sessions are listed, and flushing writes their history", async () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(deps, sessions, ws.id);
	expect(deps.stores.startedSessionIds()).toEqual([]);
	await sessions.get(sessionId).session.chat(TUTOR, "hi");
	expect(deps.stores.startedSessionIds()).toEqual([sessionId]);
	deps.stores.flushHistory();
});

test("resumeSession: a workspace session and a lobby session come back with their transcript", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const w = first.sessions.add("w1", undefined, first.store.dirOf(ws.id));
	const l = first.sessions.add("l1");
	await w.session.chat(TUTOR, "teach me");
	await l.session.chat(TUTOR, "hello lobby");
	first.deps.stores.flushHistory();

	const tutors: FakeTutor[] = [];
	const deps: SessionDeps = { ...first.deps, stores: new SessionStores(), createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) };
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	expect(resumeSession(deps, sessions, "w1")).toEqual({ sessionId: "w1" });
	expect(resumeSession(deps, sessions, "l1")).toEqual({ sessionId: "l1" });
	const a = sessions.get("w1").session;
	const b = sessions.get("l1").session;
	expect(a.cwd).toBe(first.store.dirOf(ws.id));
	expect(b.cwd).toBe(first.store.workspacesRoot);
	expect(a.history().some((e) => e.type === "user" && e.text === "teach me")).toBe(true);
	expect(b.history().some((e) => e.type === "user" && e.text === "hello lobby")).toBe(true);
	expect(tutors.some((t) => t.opts.resumeSessionId === "c-1")).toBe(true);
	expect(() => resumeSession(deps, sessions, "w1")).toThrow("already open");
});

test("a /rename survives a resume and a /clear", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const w = first.sessions.add("w1", undefined, first.store.dirOf(ws.id));
	await w.session.chat(TUTOR, "teach me");
	w.session.rename("Eigenvalues");
	first.deps.stores.flushHistory();

	const deps: SessionDeps = { ...first.deps, stores: new SessionStores() };
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	resumeSession(deps, sessions, "w1");
	const a = sessions.get("w1").session;
	expect(a.title).toBe("Eigenvalues");
	await a.reset(TUTOR);
	expect(a.title).toBe("Eigenvalues");
});

test("/yolo is saved with the session, reaches its tutor, and comes back on resume; a fork does not inherit it", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(first.deps, first.sessions, ws.id);
	const s1 = first.sessions.get(sessionId).session;
	await s1.chat(TUTOR, "teach me");
	s1.setYolo(true);
	expect(loadSaved(sessionId, first.deps.sessionsDir, [TUTOR]).yolo).toBe(true);
	s1.setYolo(false);
	expect(loadSaved(sessionId, first.deps.sessionsDir, [TUTOR]).yolo).toBeFalsy();
	s1.setYolo(true);
	// A fork of a /yolo session asks for permission again.
	const forked = await first.sessions.fork(sessionId);
	expect(forked.session.snapshot().yolo).toBe(false);
	expect(first.tutors.at(-1)!.opts.yolo).toBe(false);
	first.deps.stores.flushHistory();

	// A new process without --yolo: openWorkspace and resumeSession restore it on the session and its tutor.
	for (const reopen of [(d: SessionDeps, m: ReturnType<typeof createSessionManager>) => openWorkspace(d, m, ws.id), (d: SessionDeps, m: ReturnType<typeof createSessionManager>) => resumeSession(d, m, sessionId)]) {
		const tutors: FakeTutor[] = [];
		const deps: SessionDeps = { ...first.deps, stores: new SessionStores(), createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) };
		const sessions = createSessionManager(deps);
		closers.push(() => sessions.closeAll());
		reopen(deps, sessions);
		expect(sessions.get(sessionId).session.snapshot().yolo).toBe(true);
		expect(tutors[0]!.opts.yolo).toBe(true);
		sessions.closeAll();
	}
});

test("with permissionPrompts: false a saved /yolo session resumes with yolo off, on the session and its tutor", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const { sessionId } = openWorkspace(first.deps, first.sessions, ws.id);
	const s1 = first.sessions.get(sessionId).session;
	await s1.chat(TUTOR, "teach me");
	s1.setYolo(true);
	first.deps.stores.flushHistory();
	expect(loadSaved(sessionId, first.deps.sessionsDir, [TUTOR]).yolo).toBe(true);

	for (const reopen of [(d: SessionDeps, m: ReturnType<typeof createSessionManager>) => openWorkspace(d, m, ws.id), (d: SessionDeps, m: ReturnType<typeof createSessionManager>) => resumeSession(d, m, sessionId)]) {
		const tutors: FakeTutor[] = [];
		const deps: SessionDeps = { ...first.deps, permissionPrompts: false, stores: new SessionStores(), createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) };
		const sessions = createSessionManager(deps);
		closers.push(() => sessions.closeAll());
		reopen(deps, sessions);
		expect(sessions.get(sessionId).session.snapshot().yolo).toBe(false);
		expect(tutors[0]!.opts.yolo).toBe(false);
		sessions.closeAll();
	}
});

test("resumeSession: a session from an unknown folder is refused", async () => {
	const first = setup();
	const s = first.sessions.add("x1");
	await s.session.chat(TUTOR, "hi");
	first.deps.stores.flushHistory();
	const other = setup({ sessionsDir: first.deps.sessionsDir });
	// Same saved sessions, but another home: the session's folder is not its workspaces root.
	expect(() => resumeSession(other.deps, other.sessions, "x1")).toThrow("not a workspace");
	expect(() => resumeSession(other.deps, other.sessions, "missing")).toThrow();
});

test("the tutor's thinking and tool details never reach the history, saved or restored", async () => {
	const { deps, sessions, tutors } = setup();
	const lobby = sessions.add("lobby");
	tutors[0]!.extra = [
		{ type: "thinking", text: "the answer is SECRET_ANSWER" },
		{ type: "tool", id: "t1", name: "Bash", summary: "echo SECRET_ANSWER", description: "compute", status: "started", input: { command: "echo SECRET_ANSWER" } },
		{ type: "tool", id: "t1", name: "Bash", summary: "echo SECRET_ANSWER", status: "completed", output: "SECRET_ANSWER" },
	];
	await lobby.session.chat(TUTOR, "hi");
	const json = JSON.stringify(lobby.session.history());
	expect(json).not.toContain("thinking");
	expect(json).not.toContain("SECRET_ANSWER");
	expect(json).toContain("ran code in the scratch folder");

	const leaked = [
		{ type: "agent", role: TUTOR, turn: 1, event: { type: "thinking", text: "secret" } },
		{ type: "agent", role: TUTOR, turn: 1, event: { type: "text", text: "ok" } },
	] as never[];
	const s = buildSession(deps, "restored", () => undefined, undefined, { restore: { title: "t", events: leaked } } as never);
	const replay = JSON.stringify(s.history());
	expect(replay).not.toContain("secret");
	expect(replay).toContain('"ok"');
});

test("a /btw side chat's thinking and tool details never reach the btw stream", async () => {
	const { sessions } = setup({
		createTutor: (o) => {
			const t = new FakeTutor(o);
			if (o.side) {
				t.extra = [
					{ type: "thinking", text: "the answer is 42" },
					{ type: "tool", id: "t1", name: "Read", summary: "solution-42.py", status: "started", input: { file_path: "solution-42.py" } },
				];
			}
			return t;
		},
	});
	const { session } = sessions.add("lobby");
	await session.chat(TUTOR, "hi");
	const seen: unknown[] = [];
	session.subscribeBtw((e) => seen.push(e));
	await session.btw(TUTOR, "why?");
	const json = JSON.stringify(seen);
	expect(json).toContain('"ok"');
	expect(json).not.toContain("thinking");
	expect(json).not.toContain("42");
	expect(json).toContain("read a file");
});

const plannerEvents = [
	{ type: "thinking", text: "PLANNER_THOUGHT" },
	{ type: "tool", id: "t1", name: "Read", summary: "draft.md", status: "started", input: { file_path: "draft.md" } },
	{ type: "tool", id: "t1", name: "Read", summary: "draft.md", status: "completed", output: "DRAFT_BODY" },
	{ type: "tool", id: "t2", name: "mcp__plan__plan_save", summary: "save", status: "completed", input: { title: "PLAN_INPUT" }, output: "PLAN_OUTPUT" },
] as never[];

test("showPlannerWork shows the lobby Planner's thinking and tool calls, live and restored, for an owner who may author", async () => {
	const { deps, sessions, tutors } = setup({ showPlannerWork: (o) => o === "admin" });
	const lobby = sessions.add("lobby", undefined, undefined, undefined, "admin");
	tutors[0]!.extra = plannerEvents;
	await lobby.session.chat(TUTOR, "hi");
	const json = JSON.stringify(lobby.session.history());
	for (const s of ["PLANNER_THOUGHT", "draft.md", "DRAFT_BODY", "PLAN_INPUT", "PLAN_OUTPUT", "mcp__plan__plan_save"]) expect(json).toContain(s);

	const saved = [
		{ type: "agent", role: TUTOR, turn: 1, event: { type: "thinking", text: "PLANNER_THOUGHT" } },
		{ type: "agent", role: TUTOR, turn: 1, event: { type: "text", text: "ok" } },
	] as never[];
	const restore = (owner: string | undefined) => JSON.stringify(buildSession(deps, `r-${owner}`, () => undefined, undefined, { restore: { title: "t", events: saved } } as never, owner).history());
	expect(restore("admin")).toContain("PLANNER_THOUGHT");
	expect(restore("learner")).not.toContain("PLANNER_THOUGHT");
	expect(restore(undefined)).not.toContain("PLANNER_THOUGHT");
});

test("showPlannerWork leaves workspace tutors, lobby side chats, non-authors and owners it refuses redacted", async () => {
	const { deps, store, sessions, tutors } = setup({ showPlannerWork: () => true });
	const ws = store.createWorkspace({ name: "A" });
	const w = sessions.add("w", undefined, store.dirOf(ws.id), undefined, "admin");
	tutors[0]!.extra = plannerEvents;
	await w.session.chat(TUTOR, "hi");
	const wj = JSON.stringify(w.session.history());
	for (const s of ["PLANNER_THOUGHT", "DRAFT_BODY", "PLAN_INPUT"]) expect(wj).not.toContain(s);
	expect(wj).toContain("read a file");
	expect(tutors[0]!.opts.showWork).toBeUndefined();
	const saved = [{ type: "agent", role: TUTOR, turn: 1, event: { type: "thinking", text: "PLANNER_THOUGHT" } }] as never[];
	const back = buildSession(deps, "wr", () => undefined, store.dirOf(ws.id), { restore: { title: "t", events: saved } } as never, "admin");
	expect(JSON.stringify(back.history())).not.toContain("PLANNER_THOUGHT");

	// the lobby's side chat
	const lobby = sessions.add("lobby", undefined, undefined, undefined, "admin");
	const tutor = tutors.at(-1)!;
	tutor.extra = plannerEvents;
	await lobby.session.chat(TUTOR, "hi");
	expect(tutor.opts.showWork?.()).toBe(true);
	const seen: unknown[] = [];
	lobby.session.subscribeBtw((e) => seen.push(e));
	const before = tutors.length;
	await lobby.session.btw(TUTOR, "why?");
	const side = tutors.slice(before).find((t) => t.opts.side);
	expect(side).toBeDefined();
	expect(side!.opts.showWork).toBeUndefined();
	side!.extra = plannerEvents;
	await lobby.session.btw(TUTOR, "again");
	expect(JSON.stringify(seen)).not.toContain("PLANNER_THOUGHT");
	expect(JSON.stringify(seen)).not.toContain("DRAFT_BODY");

	// an owner who may not author, and an owner the option refuses
	for (const over of [{ showPlannerWork: () => true, canAuthor: () => false }, { showPlannerWork: () => false }] satisfies Partial<SessionDeps>[]) {
		const s = setup(over);
		const l = s.sessions.add("lobby", undefined, undefined, undefined, "u1");
		s.tutors[0]!.extra = plannerEvents;
		await l.session.chat(TUTOR, "hi");
		expect(JSON.stringify(l.session.history())).not.toContain("PLANNER_THOUGHT");
		expect(JSON.stringify(l.session.history())).not.toContain("DRAFT_BODY");
		expect(s.tutors[0]!.opts.showWork?.() ?? false).toBe(false);
	}
});

test("a session built while a closed-book widget is open has its side chat off, and it is on again after the test", async () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const dir = store.dirOf(ws.id);
	store.setPhase(ws.id, "placement", "learner");
	store.saveSkillMap(ws.id, { topic: "T", subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
	const live = sessions.add("live", undefined, dir).session;
	expect(live.snapshot().roles[TUTOR]!.sideChatOff).toBeUndefined();
	const w = store.showWidget(ws.id, { payload: exam(true) });
	// a live session follows the store, a session built now starts off
	expect(live.snapshot().roles[TUTOR]!.sideChatOff).toEqual({ reason: SIDE_REFUSED });
	const s = buildSession(deps, "s1", () => undefined, dir);
	closers.push(() => s.close());
	expect(s.snapshot().roles[TUTOR]!.sideChatOff).toEqual({ reason: SIDE_REFUSED });
	await expect(s.btw(TUTOR, "peek")).rejects.toThrow("Side questions are paused during a closed-book test");
	store.submitWidget(ws.id, w.id, { q1: "x" });
	expect(live.snapshot().roles[TUTOR]!.sideChatOff).toBeUndefined();
});

const exam = (closedBook: boolean) => ({ kind: "exam" as const, purpose: "placement" as const, title: "T", closedBook, questions: [1, 2, 3].map((n) => ({ id: `q${n}`, prompt: "?", format: "short_answer" as const, subskillIds: ["a", "b"] })) });

test("pauseSideChatsOnClosedBook turns the side chat off for the workspace's live sessions while a closed-book test is open, and on after", () => {
	const { store } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const other = store.createWorkspace({ name: "B" });
	const calls: [string, boolean, string | undefined][] = [];
	const entry = (name: string, cwd: string) => ({ id: name, session: { cwd, setSideChat: async (_r: string, on: boolean, reason?: string) => void calls.push([name, on, reason]) } });
	const sessions = { all: () => [entry("a1", store.dirOf(ws.id)), entry("b1", store.dirOf(other.id))] };
	const off = pauseSideChatsOnClosedBook(store, sessions as never);
	store.setPhase(ws.id, "placement", "learner");
	store.saveSkillMap(ws.id, { topic: "T", subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
	store.showWidget(ws.id, { payload: exam(false) });
	expect(calls.every(([n, on]) => n === "a1" && on)).toBe(true);
	calls.length = 0;
	const w = store.showWidget(ws.id, { payload: exam(true) });
	expect(calls.at(-1)).toEqual(["a1", false, SIDE_REFUSED]);
	expect(calls.some(([n]) => n === "b1")).toBe(false);
	store.submitWidget(ws.id, w.id, { q1: "x" });
	expect(calls.at(-1)).toEqual(["a1", true, undefined]);
	off();
});

test("env and forceTutor: the owner reaches the callbacks and the backends' options", async () => {
	const owners: (string | undefined)[] = [];
	let forced: { model?: string; effort?: "low" | "high" } = { model: "forced-1", effort: "low" };
	const { deps, store, tutors } = setup({
		env: (o) => (owners.push(o), { ANTHROPIC_BASE_URL: `http://meter/${o}` }),
		forceTutor: (o) => (owners.push(o), forced),
	});
	const ws = store.createWorkspace({ name: "A" });
	const dir = store.dirOf(ws.id);
	// a chat saved with another model: the forced one wins in the role the page shows and in what the store saves
	const s = buildSession(deps, "s1", () => undefined, dir, { role: { spec: "claude:saved", effort: "high" } }, "alice");
	closers.push(() => s.close());
	expect(s.snapshot().roles[TUTOR]).toMatchObject({ spec: "claude:forced-1", effort: "low" });
	expect(owners).toContain("alice");
	const opts = tutors[0]!.opts;
	expect(opts.forced!()).toEqual(forced);
	expect(opts.env).toBeInstanceOf(Function);
	expect((opts.env as () => Record<string, string>)()).toEqual({ ANTHROPIC_BASE_URL: "http://meter/alice" });
	// a later change is picked up by the next query, not frozen at build time
	forced = { effort: "high" };
	expect(opts.forced!()).toEqual({ effort: "high" });
	// side chats get them too
	const create = backendFactory(deps, "s1", dir, deps.stores.get("s1")!, undefined, "bob");
	create("claude", { role: TUTOR, model: "m", effort: "low", side: true, askPermission: async () => true, askQuestion: async () => undefined });
	expect(tutors.at(-1)!.opts.side).toBe(true);
	expect(tutors.at(-1)!.opts.forced!()).toEqual(forced);
	expect(owners.at(-1)).toBe("bob");
	// a plain record is passed as is
	const { deps: d2, tutors: t2, store: st2 } = setup({ env: { A: "b" } });
	const s2 = buildSession(d2, "s2", () => undefined, st2.dirOf(st2.createWorkspace({ name: "B" }).id));
	closers.push(() => s2.close());
	expect(t2[0]!.opts.env).toEqual({ A: "b" });
	expect(t2[0]!.opts.forced).toBeUndefined();
	expect(s2.snapshot().roles[TUTOR]).toMatchObject({ spec: "claude:claude-opus-5-5", effort: "medium" });
});

test("without env or forceTutor a saved role is restored and the backend gets neither", () => {
	const { deps, tutors } = setup();
	const s = buildSession(deps, "s1", () => undefined, undefined, { role: { spec: "claude:saved", effort: "high" } });
	closers.push(() => s.close());
	expect(s.snapshot().roles[TUTOR]).toMatchObject({ spec: "claude:saved", effort: "high" });
	expect("env" in tutors[0]!.opts).toBe(false);
	expect("forced" in tutors[0]!.opts).toBe(false);
});

test("an owner's lobby session defaults to their own folder and its tutor is told the owner", () => {
	const { deps, store, sessions, tutors } = setup();
	const a = sessions.add("a", undefined, undefined, undefined, "alice");
	expect(a.session.cwd).toBe(store.rootOf("alice"));
	expect(a.owner).toBe("alice");
	expect(tutors[0]!.opts.owner).toBe("alice");
	expect(sessions.add("none").session.cwd).toBe(store.workspacesRoot);
	expect(buildSession(deps, "x", () => undefined, undefined, undefined, "bob").cwd).toBe(store.rootOf("bob"));
	closers.push(() => sessions.closeAll());
});

test("openWorkspace gives the session the workspace's owner, and finds only that owner's live session", () => {
	const { deps, store, sessions } = setup();
	const mine = store.createWorkspace({ name: "Mine", owner: "alice" });
	const open = openWorkspace(deps, sessions, mine.id, "alice");
	expect(sessions.ownerOf(open.sessionId)).toBe("alice");
	expect(sessions.get(open.sessionId).session.cwd).toBe(store.dirOf(mine.id));
	expect(openWorkspace(deps, sessions, mine.id, "alice").sessionId).toBe(open.sessionId);
	// another user's workspace is "not found", and a session of someone else in the same folder is not reused
	expect(() => openWorkspace(deps, sessions, mine.id, "bob")).toThrow(`There is no workspace "${mine.id}".`);
	const unowned = store.createWorkspace({ name: "Shared" });
	const foreign = sessions.add("foreign", undefined, store.dirOf(unowned.id), undefined, "alice");
	expect(() => openWorkspace(deps, sessions, unowned.id, "alice")).toThrow("There is no workspace");
	const own = openWorkspace(deps, sessions, unowned.id).sessionId;
	expect(own).not.toBe(foreign.id);
	expect(sessions.ownerOf(own)).toBeUndefined();
});

test("resumeSession restores an owner's lobby session and a workspace session under their owner", async () => {
	const { deps, store, sessions } = setup();
	const lobby = sessions.add("lobby-a", undefined, undefined, undefined, "alice");
	await lobby.session.chat(TUTOR, "hello");
	const ws = store.createWorkspace({ name: "W", owner: "bob" });
	const w = openWorkspace(deps, sessions, ws.id, "bob");
	await sessions.get(w.sessionId).session.chat(TUTOR, "hi");
	deps.stores.flushHistory();
	await sessions.closeAll();
	const again = createSessionManager(deps);
	closers.push(() => again.closeAll());
	expect(resumeSession(deps, again, "lobby-a")).toEqual({ sessionId: "lobby-a" });
	expect(again.ownerOf("lobby-a")).toBe("alice");
	expect(again.get("lobby-a").session.cwd).toBe(store.rootOf("alice"));
	resumeSession(deps, again, w.sessionId);
	expect(again.ownerOf(w.sessionId)).toBe("bob");
});

test("the peer note does not cross owners", async () => {
	const { store, sessions } = setup();
	const dir = store.dirOf(store.createWorkspace({ name: "A" }).id);
	const a = sessions.add("a", undefined, dir, undefined, "alice");
	const b = sessions.add("b", undefined, dir, undefined, "bob");
	await b.session.chat(TUTOR, "study");
	expect(peerNote(sessions, store, a.id)).toBeUndefined();
	const a2 = sessions.add("a2", undefined, dir, undefined, "alice");
	await a2.session.chat(TUTOR, "study");
	expect(peerNote(sessions, store, a.id)).toContain("same workspace");
	// an owner's lobby is a lobby
	const l1 = sessions.add("l1", undefined, store.rootOf("alice"), undefined, "alice");
	const l2 = sessions.add("l2", undefined, store.rootOf("alice"), undefined, "alice");
	await l2.session.chat(TUTOR, "hello");
	expect(peerNote(sessions, store, l1.id)).toBeUndefined();
});

test("feedbackFor serves the sessions that have an owner, feedback the others", () => {
	const mk = (name: string) => ({ add: (r: unknown) => void added.push(`${name}:${(r as { sessionId: string }).sessionId}`), list: () => [] as never }) as never;
	const added: string[] = [];
	const { deps, store, tutors } = setup({ feedback: mk("shared"), feedbackFor: (o) => mk(o) });
	const dir = store.rootOf();
	buildSession(deps, "u", () => undefined, dir);
	buildSession(deps, "o", () => undefined, store.rootOf("alice"), undefined, "alice");
	const report = { title: "t", details: "d", category: "bug" } as never;
	for (const t of tutors) void t.opts.onFeedback?.(report);
	expect(added).toEqual(["shared:u", "alice:o"]);
});

test("onUsage gets the owner and each usage reported by a backend, side chats included", () => {
	const seen: [string | undefined, unknown][] = [];
	const { deps, tutors } = setup({ onUsage: (owner, u) => void seen.push([owner, u]) });
	const dir = deps.sessionsDir;
	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	const usage = { input: 1, output: 2 } as unknown as ApiUsage;
	for (const side of [false, true]) {
		backendFactory(deps, "s1", dir, new SessionStores().get("s1") as never, undefined, "alice")("claude", { role: TUTOR, model: "m", effort: "low", side, ...ask });
		tutors.at(-1)!.opts.onApiUsage!(usage);
	}
	expect(seen).toEqual([["alice", usage], ["alice", usage]]);
	const plain = setup();
	backendFactory(plain.deps, "s1", dir, new SessionStores().get("s1") as never)("claude", { role: TUTOR, model: "m", effort: "low", ...ask });
	expect(plain.tutors.at(-1)!.opts.onApiUsage).toBeUndefined();
});

test("syncTutorFixed makes a live session follow a changed tutor fix, and lifts it", async () => {
	let forced: { model?: string; effort?: "low" } | undefined = { model: "claude:m" };
	const { deps } = setup({ forceTutor: () => forced });
	const sessions = createSessionManager(deps);
	const id = sessions.create(undefined, "alice").id;
	const s = sessions.all().find((e) => e.id === id)!.session;
	closers.push(() => s.close());
	const states: unknown[] = [];
	s.subscribe((e) => e.type === "state" && states.push(e.state.roles[TUTOR]!.fixed));
	expect(s.snapshot().roles[TUTOR]!.fixed).toEqual({ model: true, reason: "The tutor's model is set by your administrator." });
	// the admin fixes the effort too
	forced = { model: "claude:m", effort: "low" };
	syncTutorFixed(deps, sessions, id);
	expect(s.snapshot().roles[TUTOR]!.fixed).toEqual({ model: true, effort: true, reason: "The tutor's model and effort are set by your administrator." });
	await expect(s.setEffort(TUTOR, "high")).rejects.toThrow("set by your administrator");
	// unchanged: no new state
	const n = states.length;
	syncTutorFixed(deps, sessions, id);
	expect(states.length).toBe(n);
	// the admin lifts the model: it can be chosen again, the effort stays fixed
	forced = { effort: "low" };
	syncTutorFixed(deps, sessions, id);
	expect(s.snapshot().roles[TUTOR]!.fixed).toEqual({ effort: true, reason: "The tutor's effort is set by your administrator." });
	await s.setModel(TUTOR, "claude:x");
	await expect(s.setEffort(TUTOR, "high")).rejects.toThrow("set by your administrator");
	forced = undefined;
	syncTutorFixed(deps, sessions, id);
	expect(s.snapshot().roles[TUTOR]!.fixed).toBeUndefined();
	await s.setEffort(TUTOR, "high");
	// a gone session or no forceTutor: nothing happens
	syncTutorFixed(deps, sessions, "nope");
	syncTutorFixed({}, sessions, id);
});

test("forceTutor sets the tutor's RoleOption.fixed, so the Session refuses a change and reports it", async () => {
	const cases: [{ model?: string; effort?: "low" }, FixedRole | undefined][] = [
		[{ model: "m" }, { model: true, reason: "The tutor's model is set by your administrator." }],
		[{ effort: "low" }, { effort: true, reason: "The tutor's effort is set by your administrator." }],
		[{ model: "m", effort: "low" }, { model: true, effort: true, reason: "The tutor's model and effort are set by your administrator." }],
		[{ model: "  " }, undefined],
	];
	for (const [forced, fixed] of cases) {
		const { deps } = setup({ forceTutor: () => forced });
		const s = buildSession(deps, "s1", () => undefined);
		closers.push(() => s.close());
		expect(s.snapshot().roles[TUTOR]!.fixed).toEqual(fixed);
		if (forced.model?.trim()) await expect(s.setModel(TUTOR, "claude:x")).rejects.toThrow("set by your administrator");
		// the role's spec is what the backend applies, so re-sending it is no change
		if (forced.model?.trim()) await s.chat(TUTOR, "hi", undefined, { spec: s.snapshot().roles[TUTOR]!.spec });
	}
	const { deps } = setup();
	const s = buildSession(deps, "s2", () => undefined);
	closers.push(() => s.close());
	expect(s.snapshot().roles[TUTOR]!.fixed).toBeUndefined();
});

test("deleteWorkspace skips a chat of the workspace closed while it was closing another", async () => {
	const { store, deps } = setup();
	const ws = store.createWorkspace({ name: "Course" });
	const dir = store.dirOf(ws.id);
	const live = new Map([
		["c1", dir],
		["c2", dir],
		["lobby", store.rootOf()],
	]);
	const entry = (id: string) => ({ id, owner: undefined, session: { cwd: live.get(id)! } });
	const sessions = {
		all: () => [...live.keys()].map(entry),
		add: () => {
			throw new Error("no replacement expected");
		},
		closeOwner: async () => [],
		close: async (id: string) => {
			if (!live.delete(id)) throw new Error(`No session ${id}.`);
			// c2 is closed elsewhere while c1 closes
			live.delete("c2");
			return entry(id);
		},
	};
	await deleteWorkspace(deps, sessions as never, ws.id, undefined, { replace: true });
	expect(store.workspace(ws.id)).toBeUndefined();
	expect([...live.keys()]).toEqual(["lobby"]);
	expect(existsSync(dir)).toBe(false);
});

/** A new process on `first`'s home: the same store and saved sessions, no live sessions. */
function relaunch(first: ReturnType<typeof setup>) {
	first.deps.stores.flushHistory();
	const notices: string[] = [];
	const tutors: FakeTutor[] = [];
	const deps: SessionDeps = { ...first.deps, stores: new SessionStores(), onNotice: (t) => void notices.push(t), createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) };
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	const ids = () => sessions.all().map((e) => e.id);
	return { ...first, deps, sessions, tutors, notices, ids };
}

test("openStartSessions: a launch with nothing opens one lobby chat, and the next reopens it only as needed", () => {
	const first = setup();
	openStartSessions(first.deps, first.sessions);
	expect(first.sessions.all()).toHaveLength(1);
	// never used and never viewed: dropped for a new one
	const next = relaunch(first);
	openStartSessions(next.deps, next.sessions);
	expect(next.ids()).toHaveLength(1);
	expect(next.ids()[0]).not.toBe(first.sessions.all()[0]!.id);
	expect(next.store.lobbyChats().map((c) => c.sessionId)).toEqual(next.ids());
});

test("openStartSessions: a relaunch restores a planner chat, first when it was viewed, after the course otherwise", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const course = openWorkspace(first.deps, first.sessions, ws.id).sessionId;
	await first.sessions.get(course).session.chat(TUTOR, "teach me");
	await first.sessions.add("plan").session.chat(TUTOR, "plan a course");
	first.store.setViewedSession("plan");

	const second = relaunch(first);
	openStartSessions(second.deps, second.sessions);
	expect(second.ids()).toEqual(["plan", course]);
	expect(second.tutors[0]!.opts.resumeSessionId).toBe("c-1");
	expect(second.sessions.get("plan").session.history().some((e) => e.type === "user" && e.text === "plan a course")).toBe(true);
	expect(second.store.lobbyChats()).toEqual([{ sessionId: "plan", viewed: true }]);

	// shutting down keeps the record; a course chat was viewed
	await second.sessions.closeAll();
	second.store.setViewedSession(course);
	const third = relaunch(second);
	openStartSessions(third.deps, third.sessions);
	expect(third.ids()).toEqual([course, "plan"]);

	// closed by the learner: not reopened
	await third.sessions.close("plan");
	const fourth = relaunch(third);
	openStartSessions(fourth.deps, fourth.sessions);
	expect(fourth.ids()).toEqual([course]);
});

test("openStartSessions: blank planner chats come back under their id only when viewed or with files", () => {
	const first = setup();
	for (const id of ["empty", "files", "seen"]) first.sessions.add(id);
	first.store.addDraftFile("files", { name: "a.txt", data: Buffer.from("a") });
	first.store.setViewedSession("seen");
	const next = relaunch(first);
	openStartSessions(next.deps, next.sessions);
	expect(next.ids()).toEqual(["seen", "files"]);
	expect(next.store.lobbyChats().map((c) => c.sessionId)).toEqual(["files", "seen"]);
	expect(next.notices).toEqual([]);
});

test("openStartSessions: after a /restart the resume order is kept, then the other planner chats", async () => {
	const first = setup();
	const ws = first.store.createWorkspace({ name: "A" });
	const course = openWorkspace(first.deps, first.sessions, ws.id).sessionId;
	await first.sessions.get(course).session.chat(TUTOR, "teach me");
	await first.sessions.add("plan").session.chat(TUTOR, "plan a course");
	first.sessions.add("blank");
	first.store.setViewedSession("plan");
	const next = relaunch(first);
	openStartSessions(next.deps, next.sessions, { resume: [course, "plan"] });
	expect(next.ids()).toEqual([course, "plan"]);
});

test("openStartSessions: an unreadable saved planner chat is forgotten, not overwritten; a cleared one reopens", async () => {
	const first = setup();
	await first.sessions.add("broken").session.chat(TUTOR, "hi");
	await first.sessions.add("cleared").session.chat(TUTOR, "hi");
	first.store.setViewedSession("broken");
	const file = join(first.deps.sessionsDir, "broken.json");
	writeFileSync(file, "{");
	const saved = JSON.parse(readFileSync(join(first.deps.sessionsDir, "cleared.json"), "utf8"));
	delete saved.roles[TUTOR].sessionId;
	writeFileSync(join(first.deps.sessionsDir, "cleared.json"), JSON.stringify(saved));
	const next = relaunch(first);
	openStartSessions(next.deps, next.sessions);
	expect(next.ids()).toEqual(["cleared"]);
	expect(next.notices).toHaveLength(1);
	expect(readFileSync(file, "utf8")).toBe("{");
	expect(next.store.lobbyChats().map((c) => c.sessionId)).toEqual(["cleared"]);
});

test("openStartSessions: a planner chat that can't be resumed after a /restart is reported once and forgotten", async () => {
	const first = setup();
	for (const id of ["broken", "missing"]) await first.sessions.add(id).session.chat(TUTOR, "hi");
	first.store.setViewedSession("missing");
	const next = relaunch(first);
	writeFileSync(join(first.deps.sessionsDir, "broken.json"), "{");
	rmSync(join(first.deps.sessionsDir, "missing.json"));
	openStartSessions(next.deps, next.sessions, { resume: ["broken", "missing"] });
	expect(next.notices).toHaveLength(2);
	// neither comes back blank: only the new lobby chat is open
	expect(next.ids()).toHaveLength(1);
	expect(["broken", "missing"]).not.toContain(next.ids()[0]);
	expect(next.store.lobbyChats().map((c) => c.sessionId)).toEqual(next.ids());
});

test("openStartSessions: each owner gets only their own planner chats", async () => {
	const first = setup();
	await first.sessions.add("a", undefined, undefined, undefined, "alice").session.chat(TUTOR, "hi");
	await first.sessions.add("b", undefined, undefined, undefined, "bob").session.chat(TUTOR, "hi");
	// a row naming another owner's saved session is not opened under this one
	first.store.addLobbyChat("x", "alice");
	writeFileSync(join(first.deps.sessionsDir, "x.json"), readFileSync(join(first.deps.sessionsDir, "b.json"), "utf8").replace('"id": "b"', '"id": "x"'));
	const next = relaunch(first);
	openStartSessions(next.deps, next.sessions, { owner: "alice" });
	expect(next.sessions.all().map((e) => [e.id, e.owner])).toEqual([["a", "alice"]]);
	expect(next.notices).toHaveLength(1);
	openStartSessions(next.deps, next.sessions, { owner: "bob" });
	expect(next.sessions.all("bob").map((e) => e.id)).toEqual(["b"]);
});

test("files sent in a planner chat join its draft files before the turn; not in a workspace's chat or for a non-author", async () => {
	const { deps, store, sessions, tutors } = setup({ canAuthor: (owner) => owner !== "learner" });
	const file = [{ name: "notes.txt", data: Buffer.from("x").toString("base64") }];
	const lobby = sessions.add("lobby", undefined, undefined, undefined, "admin").session;
	const seen: number[] = [];
	const send = tutors[0]!.send.bind(tutors[0]!);
	tutors[0]!.send = (prompt, onEvent) => (seen.push(store.listDraftFiles("lobby").length), send(prompt, onEvent));
	await lobby.chat(TUTOR, "read this", undefined, undefined, file);
	expect(seen).toEqual([1]);
	const [sent] = store.chatFiles("lobby");
	expect(sent).toMatchObject({ status: "attached", name: "notes.txt" });
	expect(tutors[0]!.prompts[0]).toContain(sent!.path);

	const learner = buildSession(deps, "learner-chat", () => undefined, undefined, undefined, "learner");
	closers.push(() => learner.close());
	await learner.chat(TUTOR, "read this", undefined, undefined, file);
	const ws = store.createWorkspace({ name: "W", owner: "admin" });
	const inWorkspace = sessions.add("ws", undefined, store.dirOf(ws.id), undefined, "admin").session;
	await inWorkspace.chat(TUTOR, "read this", undefined, undefined, file);
	for (const id of ["learner-chat", "ws"]) expect(store.chatFiles(id)).toEqual([]);
});
