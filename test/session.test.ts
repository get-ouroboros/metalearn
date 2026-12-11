import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeBackend, loadSaved } from "@get-ouroboros/ouroboros-server";
import { LearnStore } from "../src/db.ts";
import { TUTOR } from "../src/defaults.ts";
import { buildSession, LOBBY_TITLE, openWorkspace, peerNote, resumeSession, createSessionManager, SessionStores, type SessionDeps, backendFactory, closeSideChatsOnClosedBook } from "../src/session.ts";
import { FakeTutor } from "./fake-tutor.ts";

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
		...over,
	};
	const sessions = createSessionManager(deps);
	closers.push(() => sessions.closeAll());
	return { base, store, deps, sessions, tutors };
}

test("one agent, the Tutor; the loop is off; the title is the workspace's name, or Welcome", async () => {
	const { deps, store, sessions } = setup();
	const ws = store.createWorkspace({ name: "Linear algebra" });
	const { session } = sessions.add("s1", undefined, store.dirOf(ws.id));
	expect(session.snapshot().agents).toEqual([{ id: TUTOR, label: "Tutor" }]);
	expect(session.snapshot().features).toEqual({ loop: false });
	expect(session.snapshot().roles[TUTOR]).toMatchObject({ spec: "claude:claude-opus-5-5", effort: "medium" });
	await session.chat(TUTOR, "hello");
	await Bun.sleep(20);
	expect(session.title).toBe("Linear algebra");

	const lobby = buildSession(deps, "lobby", () => undefined);
	closers.push(() => lobby.close());
	expect(lobby.cwd).toBe(store.workspacesRoot);
	await lobby.chat(TUTOR, "hi");
	await Bun.sleep(20);
	expect(lobby.title).toBe(LOBBY_TITLE);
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
	const note = peerNote(sessions, store.workspacesRoot, a.sessionId)!;
	expect(note).toContain("same workspace");
	expect(note).toContain("1)");
	expect(peerNote(sessions, store.workspacesRoot, "second")).toBeUndefined();
	const lobby = sessions.add("lobby");
	const other = sessions.add("lobby-2");
	await other.session.chat(TUTOR, "hello");
	expect(peerNote(sessions, store.workspacesRoot, lobby.id)).toBeUndefined();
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

test("a side chat's send is refused while a closed-book widget is open, and allowed after it is submitted; creating one always works", async () => {
	const { deps, store, tutors } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const dir = store.dirOf(ws.id);
	const create = backendFactory(deps, "s1", dir, new SessionStores().get("s1") ?? ({} as never));
	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	store.setPhase(ws.id, "placement", "learner");
	store.saveSkillMap(ws.id, { topic: "T", subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
	const side = create("claude", { role: TUTOR, model: "m", effort: "low", side: true, ...ask });
	await expect(side.send("hi", () => {})).resolves.toMatchObject({ stopReason: "end_turn" });
	const w = store.showWidget(ws.id, { payload: { kind: "exam", purpose: "placement", title: "T", closedBook: true, questions: [1, 2, 3].map((n) => ({ id: `q${n}`, prompt: "?", format: "short_answer" as const, subskillIds: ["a", "b"] })) } });
	const probe = create("claude", { role: TUTOR, model: "m", effort: "low", side: true, ...ask });
	expect(probe).toBeDefined();
	await expect(side.send("peek", () => {})).rejects.toThrow("Side questions are paused during a closed-book test");
	expect(tutors[0]!.prompts).toEqual(["hi"]);
	await expect(probe.send("peek", () => {})).rejects.toThrow("Side questions are paused during a closed-book test");
	expect(tutors[1]!.prompts).toEqual([]);
	store.submitWidget(ws.id, w.id, { q1: "x" });
	await expect(side.send("again", () => {})).resolves.toMatchObject({ stopReason: "end_turn" });
});

const exam = (closedBook: boolean) => ({ kind: "exam" as const, purpose: "placement" as const, title: "T", closedBook, questions: [1, 2, 3].map((n) => ({ id: `q${n}`, prompt: "?", format: "short_answer" as const, subskillIds: ["a", "b"] })) });

test("opening a closed-book test closes the side chats of the workspace's live sessions, once per test", () => {
	const { store } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const other = store.createWorkspace({ name: "B" });
	const closed: string[] = [];
	const entry = (name: string, cwd: string) => ({ id: name, session: { cwd, btwClose: async () => void closed.push(name) } });
	const sessions = { all: () => [entry("a1", store.dirOf(ws.id)), entry("a2", store.dirOf(ws.id)), entry("b1", store.dirOf(other.id))] };
	const off = closeSideChatsOnClosedBook(store, sessions as never);
	store.setPhase(ws.id, "placement", "learner");
	store.saveSkillMap(ws.id, { topic: "T", subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
	store.showWidget(ws.id, { payload: exam(false) });
	expect(closed).toEqual([]);
	const w = store.showWidget(ws.id, { payload: exam(true) });
	expect(closed).toEqual(["a1", "a2"]);
	// Another write while the same test is open leaves the side chats (and a refusal shown in one) alone.
	store.setFocus(ws.id, "a");
	store.submitWidget(ws.id, w.id, { q1: "x" });
	expect(closed).toEqual(["a1", "a2"]);
	store.showWidget(ws.id, { payload: exam(true) });
	expect(closed).toEqual(["a1", "a2", "a1", "a2"]);
	off();
});
