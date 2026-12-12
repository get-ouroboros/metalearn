import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LearnStore } from "../src/db.ts";
import { learnPage } from "../src/page.ts";
import { createTerminalRunner, type TerminalRunner } from "../src/terminal.ts";
import { formatSubmission, PLACEMENT_REQUEST, PLANNED_PLACEMENT_REQUEST } from "../src/prompts.ts";
import { MAX_COMMAND_CHARS, MAX_REFERENCE_BYTES, MAX_TERMINAL_ENTRIES, TUTOR, type LearnServerMessage } from "../src/types.ts";

const dirs: string[] = [];
const stores: LearnStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(terminal?: TerminalRunner) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-page-")));
	dirs.push(base);
	const store = new LearnStore(join(base, "home"));
	stores.push(store);
	const calls: { id: string; role: string; text: string; options?: unknown }[] = [];
	const live = new Map<string, { cwd: string; busy?: boolean }>();
	const fakeSession = (id: string, cwd: string, busy = false) => ({
		cwd,
		busy,
		after: async (role: string, text: string, _images?: unknown, _files?: unknown, options?: unknown) => void calls.push({ id, role, text, options }),
	});
	const sessions = { all: () => [...live].map(([id, s]) => ({ id, session: fakeSession(id, s.cwd, s.busy) })) };
	const errors: Error[] = [];
	const opened: string[] = [];
	const page = learnPage(store, {
		sessions: sessions as never,
		openWorkspace: (id) => (opened.push(id), { sessionId: `session-${id}` }),
		onError: (e) => errors.push(e),
		terminal,
	});
	const replies: unknown[] = [];
	const send = (msg: Record<string, unknown>) => page.onMessage(msg as never, { reply: (m) => void replies.push(m) });
	const ws = store.createWorkspace({ name: "Algebra", goal: "groups" });
	live.set("s1", { cwd: store.dirOf(ws.id) });
	return { store, page, send, replies, calls, live, ws, errors, opened };
}

const refused = (send: (m: Record<string, unknown>) => boolean, msg: Record<string, unknown>) => {
	try {
		send(msg);
	} catch (e) {
		return (e as Error).message;
	}
	throw new Error(`not refused: ${JSON.stringify(msg).slice(0, 80)}`);
};

test("onConnect: the list with the root, and the snapshot of the session's workspace", () => {
	const { store, page, ws } = setup();
	const sent: any[] = [];
	page.onConnect((m) => sent.push(m), { sessionId: "s1", session: { cwd: store.dirOf(ws.id) } });
	expect(sent.map((m) => m.type)).toEqual(["learn.workspaces", "learn.workspace"]);
	expect(sent[0].root).toBe(store.workspacesRoot);
	expect(sent[0].workspaces[0].id).toBe(ws.id);
	expect(sent[1].snapshot.workspace.id).toBe(ws.id);
	const lobby: any[] = [];
	page.onConnect((m) => lobby.push(m), { sessionId: "l", session: { cwd: store.workspacesRoot } });
	expect(lobby.map((m) => m.type)).toEqual(["learn.workspaces", "learn.plan"]);
});

test("other message types are not ours", () => {
	const { send } = setup();
	expect(send({ type: "send" })).toBe(false);
	expect(send({ type: "learn.nothing" })).toBe(false);
});

test("list, get, open reply", () => {
	const { send, replies, ws, opened } = setup();
	expect(send({ type: "learn.list" })).toBe(true);
	expect((replies.at(-1) as any).type).toBe("learn.workspaces");
	send({ type: "learn.get", workspaceId: ws.id });
	expect((replies.at(-1) as any).snapshot.workspace.id).toBe(ws.id);
	send({ type: "learn.open", workspaceId: ws.id });
	expect(replies.at(-1)).toEqual({ type: "learn.opened", workspaceId: ws.id, sessionId: `session-${ws.id}` });
	expect(opened).toEqual([ws.id]);
	expect(send({ type: "learn.create", name: "x" })).toBe(false);
});

test("validation: update, get, open", () => {
	const { send, ws } = setup();
	expect(refused(send, { type: "learn.get" })).toContain("workspaceId");
	expect(refused(send, { type: "learn.get", workspaceId: "nope" })).toContain('no workspace "nope"');
	expect(refused(send, { type: "learn.open", workspaceId: 4 })).toContain("workspaceId");
	expect(refused(send, { type: "learn.update", workspaceId: ws.id })).toContain("Give a name");
	expect(refused(send, { type: "learn.update", workspaceId: ws.id, name: "" })).toContain("can't be empty");
	expect(refused(send, { type: "learn.update", workspaceId: ws.id, name: "ok", target: 9 })).toContain("target level");
});

const b64 = (s: string) => Buffer.from(s).toString("base64");
const planInput = { name: "Calculus", goal: "limits", target: 5 as const, topic: "Calculus", technical: false, subskills: [{ id: "limits", name: "Limits", description: "d" }, { id: "derivs", name: "Derivatives", description: "d" }] };

test("planning: only a live lobby session may get, attach, remove and create", () => {
	const { send, replies, store, live, ws, opened } = setup();
	live.set("lobby-1", { cwd: store.workspacesRoot });
	send({ type: "learn.getPlan", sessionId: "lobby-1" });
	expect(replies.at(-1)).toEqual({ type: "learn.plan", snapshot: { sessionId: "lobby-1", files: [] } });
	send({ type: "learn.addDraftFile", sessionId: "lobby-1", name: "notes.md", data: b64("hello") });
	expect(replies.at(-1)).toEqual({ type: "learn.ok" });
	expect(store.listDraftFiles("lobby-1").map((f) => f.name)).toEqual(["notes.md"]);
	send({ type: "learn.getPlan", sessionId: "lobby-1" });
	expect((replies.at(-1) as any).snapshot.files[0]).toMatchObject({ name: "notes.md", size: 5 });
	// field checks
	expect(refused(send, { type: "learn.addDraftFile", sessionId: "lobby-1", name: "a/b", data: b64("x") })).toContain("slashes");
	expect(refused(send, { type: "learn.addDraftFile", sessionId: "lobby-1", name: "a" })).toContain("base64");
	expect(refused(send, { type: "learn.addDraftFile", sessionId: "lobby-1", name: "a", data: "" })).toContain("empty");
	expect(refused(send, { type: "learn.addDraftFile", sessionId: "lobby-1", data: b64("x") })).toContain("file name is missing");
	expect(refused(send, { type: "learn.removeDraftFile", sessionId: "lobby-1", name: "nope" })).toContain("no attached file");
	send({ type: "learn.removeDraftFile", sessionId: "lobby-1", name: "notes.md" });
	expect(store.listDraftFiles("lobby-1")).toEqual([]);
	// the session must be a live lobby session
	for (const type of ["learn.getPlan", "learn.addDraftFile", "learn.removeDraftFile", "learn.createFromPlan"]) {
		expect(refused(send, { type, sessionId: "gone", name: "a", data: b64("x") })).toContain("not open any more");
		expect(refused(send, { type, sessionId: "s1", name: "a", data: b64("x") })).toContain("belongs to a workspace");
		expect(refused(send, { type })).toContain("session id");
	}
	expect(store.plan("s1")).toBeUndefined();
	// create
	expect(refused(send, { type: "learn.createFromPlan", sessionId: "lobby-1" })).toContain("no plan");
	store.savePlan("lobby-1", planInput);
	store.addDraftFile("lobby-1", { name: "book.md", data: new TextEncoder().encode("# b") });
	send({ type: "learn.createFromPlan", sessionId: "lobby-1" });
	const created = store.listWorkspaces().find((w) => w.name === "Calculus")!;
	expect(created).toMatchObject({ goal: "limits", target: 5, phase: "setup", referenceCount: 1 });
	expect(store.skillMap(created.id)!.subskills.map((x) => x.id)).toEqual(["limits", "derivs"]);
	expect(replies.at(-1)).toEqual({ type: "learn.opened", workspaceId: created.id, sessionId: `session-${created.id}` });
	expect(opened).toEqual([created.id]);
	expect(refused(send, { type: "learn.createFromPlan", sessionId: "lobby-1" })).toContain("already created");
	expect(refused(send, { type: "learn.addDraftFile", sessionId: "lobby-1", name: "late", data: b64("x") })).toContain("already created");
	expect(ws.id).not.toBe(created.id);
});

test("onConnect to a lobby session sends its plan snapshot too", () => {
	const { store, page } = setup();
	store.savePlan("lobby-1", planInput);
	const sent: any[] = [];
	page.onConnect((m) => sent.push(m), { sessionId: "lobby-1", session: { cwd: store.workspacesRoot } });
	expect(sent.map((m) => m.type)).toEqual(["learn.workspaces", "learn.plan"]);
	expect(sent[1].snapshot.plan.name).toBe("Calculus");
});

test("publishTo also publishes a changed plan, and stops both subscriptions", () => {
	const { store, page } = setup();
	const published: any[] = [];
	const stop = page.publishTo((m) => published.push(m));
	store.savePlan("lobby-1", planInput);
	expect(published.filter((m) => m.type === "learn.plan").map((m) => [m.snapshot.sessionId, m.snapshot.plan.revision])).toEqual([["lobby-1", 1]]);
	store.addDraftFile("lobby-1", { name: "a.md", data: new TextEncoder().encode("x") });
	expect(published.filter((m) => m.type === "learn.plan").at(-1).snapshot.files).toHaveLength(1);
	store.createWorkspace({ name: "Other" });
	expect(published.some((m) => m.type === "learn.workspaces")).toBe(true);
	const n = published.length;
	stop();
	store.savePlan("lobby-1", planInput);
	store.createWorkspace({ name: "More" });
	expect(published).toHaveLength(n);
});

test("update changes the fields and replies ok", () => {
	const { send, replies, ws, store } = setup();
	send({ type: "learn.update", workspaceId: ws.id, goal: "rings", target: 3 });
	expect(replies.at(-1)).toEqual({ type: "learn.ok" });
	expect(store.workspace(ws.id)).toMatchObject({ goal: "rings", target: 3 });
});

test("references: file base64 is checked before it is stored", () => {
	const { send, replies, ws, store } = setup();
	const file = (over: Record<string, unknown>) => ({ type: "learn.addFile", workspaceId: ws.id, name: "a.txt", data: Buffer.from("hello").toString("base64"), ...over });
	send(file({ mimeType: "text/plain" }));
	expect(replies.at(-1)).toEqual({ type: "learn.ok" });
	expect(store.listReferences(ws.id)).toHaveLength(1);
	expect(refused(send, file({ data: "not base64!!" }))).toContain("valid base64");
	expect(refused(send, file({ data: "abc" }))).toContain("valid base64");
	expect(refused(send, file({ data: 7 }))).toContain("base64");
	expect(refused(send, file({ data: "" }))).toContain("empty");
	expect(refused(send, file({ data: "A".repeat(Math.ceil(MAX_REFERENCE_BYTES / 3) * 4 + 4) }))).toContain("larger");
	expect(refused(send, file({ name: "../x" }))).toContain("slashes");
	expect(refused(send, file({ name: "" }))).toContain("can't be empty");
	expect(refused(send, file({ name: undefined }))).toContain("missing");
	expect(refused(send, file({ mimeType: 5 }))).toContain("must be text");
	expect(store.listReferences(ws.id)).toHaveLength(1);
});

test("references: notes, links, removal", () => {
	const { send, ws, store } = setup();
	send({ type: "learn.addNote", workspaceId: ws.id, title: "Notes", text: "body" });
	send({ type: "learn.addLink", workspaceId: ws.id, url: "https://example.com/x", title: "Ex" });
	const refs = store.listReferences(ws.id);
	expect(refs.map((r) => r.kind)).toEqual(["note", "link"]);
	expect(refused(send, { type: "learn.addNote", workspaceId: ws.id, title: "t" })).toContain("note is missing");
	expect(refused(send, { type: "learn.addNote", workspaceId: ws.id, text: "t" })).toContain("title is missing");
	expect(refused(send, { type: "learn.addNote", workspaceId: ws.id, title: "t", text: "x".repeat(200_001) })).toContain("at most");
	expect(refused(send, { type: "learn.addLink", workspaceId: ws.id, url: "nonsense" })).toContain("not a valid URL");
	expect(refused(send, { type: "learn.addLink", workspaceId: ws.id, url: "file:///etc/passwd" })).toContain("http");
	expect(refused(send, { type: "learn.addLink", workspaceId: ws.id, url: "https://a.b", title: 3 })).toContain("must be text");
	expect(refused(send, { type: "learn.removeReference", workspaceId: ws.id, referenceId: "1" })).toContain("whole number");
	expect(refused(send, { type: "learn.removeReference", workspaceId: ws.id, referenceId: 99 })).toContain("no reference #99");
	send({ type: "learn.removeReference", workspaceId: ws.id, referenceId: refs[0]!.id });
	expect(store.listReferences(ws.id)).toHaveLength(1);
});

test("startPlacement: phase to placement, then the request goes to that session without waiting", () => {
	const { send, replies, calls, ws, store, live } = setup();
	expect(refused(send, { type: "learn.startPlacement", workspaceId: ws.id })).toContain("sessionId");
	expect(refused(send, { type: "learn.startPlacement", workspaceId: ws.id, sessionId: "gone" })).toContain("not open");
	const other = store.createWorkspace({ name: "Other" });
	live.set("s2", { cwd: store.dirOf(other.id) });
	expect(refused(send, { type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s2" })).toContain("another workspace");
	expect(calls).toEqual([]);
	expect(store.workspace(ws.id)!.phase).toBe("setup");

	send({ type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" });
	expect(replies.at(-1)).toEqual({ type: "learn.ok" });
	expect(store.workspace(ws.id)!.phase).toBe("placement");
	expect(calls).toEqual([{ id: "s1", role: TUTOR, text: PLACEMENT_REQUEST, options: { hidden: true } }]);
});

test("startPlacement: a course created from a plan sends the planned request", () => {
	const { send, calls, store, live } = setup();
	store.savePlan("lobby-1", planInput);
	const ws = store.createFromPlan("lobby-1");
	live.set("s9", { cwd: store.dirOf(ws.id) });
	send({ type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s9" });
	expect(store.workspace(ws.id)!.phase).toBe("placement");
	expect(calls).toEqual([{ id: "s9", role: TUTOR, text: PLANNED_PLACEMENT_REQUEST, options: { hidden: true } }]);
});

test("startPlacement: refused outside setup and placement", () => {
	const { send, calls, ws, store } = setup();
	showQuestion(store, ws.id);
	expect(store.workspace(ws.id)!.phase).toBe("learning");
	expect(refused(send, { type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" })).toContain("learning phase");
	expect(calls).toEqual([]);
});

test("startPlacement: a retry in placement resends the request unless busy or the exam was shown", () => {
	const { send, replies, calls, ws, store, live } = setup();
	send({ type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" });
	expect(calls).toHaveLength(1);
	live.set("s1", { cwd: store.dirOf(ws.id), busy: true });
	expect(refused(send, { type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" })).toContain("still working");
	expect(calls).toHaveLength(1);
	live.set("s1", { cwd: store.dirOf(ws.id), busy: false });
	send({ type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" });
	expect(replies.at(-1)).toEqual({ type: "learn.ok" });
	expect(store.workspace(ws.id)!.phase).toBe("placement");
	expect(calls).toHaveLength(2);
	expect(calls[1]).toEqual(calls[0]!);
	// A skill map the failed turn saved doesn't block a retry.
	store.saveSkillMap(ws.id, { topic: "t", subskills: ["a", "b", "c"].map((id) => ({ id, name: id, description: "d" })) });
	send({ type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" });
	expect(calls).toHaveLength(3);
	// Another chat of the same workspace running a turn blocks it, even from an idle one.
	live.set("s3", { cwd: store.dirOf(ws.id), busy: true });
	expect(refused(send, { type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" })).toContain("still working");
	live.delete("s3");
	// A busy chat of another workspace does not.
	const other = store.createWorkspace({ name: "Other" });
	live.set("s4", { cwd: store.dirOf(other.id), busy: true });
	send({ type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" });
	expect(calls).toHaveLength(4);
	const questions = ["q1", "q2", "q3"].map((id, i) => ({ id, prompt: `${id}?`, format: "short_answer" as const, subskillIds: ["a", "b", "c"].slice(i, i + 1) }));
	store.showWidget(ws.id, { payload: { kind: "exam", purpose: "placement", title: "Placement", questions } });
	expect(refused(send, { type: "learn.startPlacement", workspaceId: ws.id, sessionId: "s1" })).toContain("from setup");
	expect(calls).toHaveLength(4);
});

test("startPlacement: a failing turn is reported, not thrown", async () => {
	const base = setup();
	const errors: Error[] = [];
	const page = learnPage(base.store, {
		sessions: { all: () => [{ id: "s1", session: { cwd: base.store.dirOf(base.ws.id), after: async () => Promise.reject(new Error("boom")) } }] } as never,
		openWorkspace: () => ({ sessionId: "s1" }),
		onError: (e) => errors.push(e),
	});
	page.onMessage({ type: "learn.startPlacement", workspaceId: base.ws.id, sessionId: "s1" } as never, { reply() {} });
	await Bun.sleep(5);
	expect(errors.map((e) => e.message)).toEqual(["boom"]);
});

function showQuestion(store: LearnStore, wid: string) {
	store.setPhase(wid, "placement", "learner");
	store.saveSkillMap(wid, { topic: "t", subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
	const exam = store.showWidget(wid, {
		payload: { kind: "exam", purpose: "placement", title: "P", questions: ["q1", "q2", "q3"].map((id) => ({ id, prompt: "p", format: "short_answer" as const, subskillIds: ["a", "b"] })) },
		answerKey: { q1: "x", q2: "x", q3: "x" },
	});
	store.submitWidget(wid, exam.id, { q1: "x", q2: "x", q3: "x" });
	store.gradeWidget(wid, exam.id, { grades: ["q1", "q2", "q3"].map((questionId) => ({ questionId, verdict: "correct" as const, feedback: "ok" })) });
	store.setPhase(wid, "learning", "tutor");
	return store.showWidget(wid, {
		payload: { kind: "question", check: "probe", question: { id: "q1", prompt: "Why?", format: "short_answer", subskillIds: ["a"] } },
		answerKey: { q1: "because" },
	});
}

test("submit: stores the answers, then the tutor gets them as the learner's message", () => {
	const { send, replies, calls, ws, store } = setup();
	const w = showQuestion(store, ws.id);
	expect(refused(send, { type: "learn.submit", workspaceId: ws.id, widgetId: w.id, answers: { q1: "x" } })).toContain("sessionId");
	expect(refused(send, { type: "learn.submit", workspaceId: ws.id, widgetId: w.id, sessionId: "s1", answers: [] })).toContain("object");
	expect(refused(send, { type: "learn.submit", workspaceId: ws.id, widgetId: w.id, sessionId: "s1", answers: { q1: 1 } })).toContain("must be text");
	expect(refused(send, { type: "learn.submit", workspaceId: ws.id, widgetId: "1", sessionId: "s1", answers: {} })).toContain("widget id");
	expect(refused(send, { type: "learn.submit", workspaceId: ws.id, widgetId: 99, sessionId: "s1", answers: {} })).toContain("no widget #99");
	expect(calls).toEqual([]);

	send({ type: "learn.submit", workspaceId: ws.id, widgetId: w.id, sessionId: "s1", answers: { q1: "because" } });
	expect(replies.at(-1)).toEqual({ type: "learn.ok" });
	const stored = store.widget(ws.id, w.id)!;
	expect(stored.status).toBe("submitted");
	expect(calls).toEqual([{ id: "s1", role: TUTOR, text: formatSubmission(stored, { q1: "because" }), options: { hidden: true } }]);
	// a second submission of the same widget is refused and sends nothing
	expect(refused(send, { type: "learn.submit", workspaceId: ws.id, widgetId: w.id, sessionId: "s1", answers: { q1: "again" } })).toContain("submitted");
	expect(calls).toHaveLength(1);
});

test("submit refuses a session of another workspace", () => {
	const { send, ws, store, live, calls } = setup();
	const w = showQuestion(store, ws.id);
	const other = store.createWorkspace({ name: "Other" });
	live.set("s2", { cwd: store.dirOf(other.id) });
	expect(refused(send, { type: "learn.submit", workspaceId: ws.id, widgetId: w.id, sessionId: "s2", answers: {} })).toContain("another workspace");
	expect(calls).toEqual([]);
});

test("publishTo: the list after every change, and the snapshot of a changed workspace", () => {
	const { page, store, ws } = setup();
	const out: LearnServerMessage[] = [];
	const off = page.publishTo((m) => out.push(m));
	store.addNote(ws.id, { title: "n", text: "t" });
	expect(out.map((m) => m.type)).toContain("learn.workspaces");
	const snap = out.find((m) => m.type === "learn.workspace") as Extract<LearnServerMessage, { type: "learn.workspace" }>;
	expect(snap.snapshot.workspace.id).toBe(ws.id);
	expect(snap.snapshot.references).toHaveLength(1);
	off();
	out.length = 0;
	store.addNote(ws.id, { title: "n2", text: "t" });
	expect(out).toEqual([]);
});

// --- terminal exercises ---

const runners: TerminalRunner[] = [];
afterEach(() => {
	for (const r of runners.splice(0)) r.closeAll();
});

function terminalSetup() {
	const runner = createTerminalRunner();
	runners.push(runner);
	const t = setup(runner);
	showQuestion(t.store, t.ws.id); // gets the workspace into the learning phase, with a skill map
	t.store.saveSkillMap(t.ws.id, { topic: "t", technical: true, subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
	const exercise = (format: "terminal" | "text") =>
		t.store.showWidget(t.ws.id, { payload: { kind: "exercise", check: "probe", title: "Shell", task: "Do it", format, subskillIds: ["a"] } });
	const waitReply = async () => {
		for (let i = 0; i < 200 && !t.replies.length; i++) await Bun.sleep(25);
		return t.replies.shift() as Record<string, unknown>;
	};
	return { ...t, exercise, waitReply };
}

test("run: runs the command in scratch, logs it, and replies with the entry", async () => {
	const { send, ws, store, exercise, waitReply } = terminalSetup();
	const w = exercise("terminal");
	expect(send({ type: "learn.run", workspaceId: ws.id, widgetId: w.id, command: "echo hi; pwd" })).toBe(true);
	const reply = await waitReply();
	expect(reply.type).toBe("learn.ran");
	expect(reply.widgetId).toBe(w.id);
	const entry = reply.entry as { command: string; output: string; exitCode: number; cwd: string; seq: number };
	expect(entry).toMatchObject({ command: "echo hi; pwd", exitCode: 0, cwd: ".", seq: 1 });
	expect(entry.output).toStartWith("hi\n");
	expect(entry.output).toContain("scratch");
	expect(store.terminalLog(ws.id, w.id)).toHaveLength(1);
});

test("run: refusals", async () => {
	const { send, ws, store, exercise } = terminalSetup();
	const text = exercise("text");
	const w = exercise("terminal"); // showing a widget supersedes the one before
	const run = (msg: Record<string, unknown>) => refused(send, { type: "learn.run", workspaceId: ws.id, widgetId: w.id, command: "echo", ...msg });
	expect(run({ command: "" })).toContain("empty");
	expect(run({ command: "  \n " })).toContain("empty");
	expect(run({ command: 5 })).toContain("text");
	expect(run({ command: "x".repeat(MAX_COMMAND_CHARS + 1) })).toContain("at most");
	expect(run({ widgetId: "1" })).toContain("widget id");
	expect(run({ widgetId: 99 })).toContain("no widget #99");
	expect(run({ widgetId: text.id })).toContain("not a terminal exercise");
	store.submitWidget(ws.id, w.id, {});
	expect(run({})).toContain("not open");
	// no runner: terminal exercises are off
	const off = setup();
	expect(refused(off.send, { type: "learn.run", workspaceId: off.ws.id, widgetId: 1, command: "ls" })).toContain("--no-run-code");
});

test("run: a terminal exercise's shell is closed once the widget is no longer open, however it closes", async () => {
	const { send, ws, store, exercise, waitReply, replies } = terminalSetup();
	const runner = runners.at(-1)!;
	const opened = async () => {
		const w = exercise("terminal");
		send({ type: "learn.run", workspaceId: ws.id, widgetId: w.id, command: "V=1" });
		expect((await waitReply()).type).toBe("learn.ran");
		expect(runner.live(ws.id)).toEqual([w.id]);
		return w;
	};
	// Submitted from the page.
	const a = await opened();
	send({ type: "learn.submit", workspaceId: ws.id, widgetId: a.id, sessionId: "s1", answers: {} });
	expect(runner.live(ws.id)).toEqual([]);
	replies.splice(0);
	// Superseded by the tutor's next widget.
	await opened();
	exercise("text");
	expect(runner.live(ws.id)).toEqual([]);
	// Graded from plain chat while still open.
	const c = await opened();
	store.gradeWidget(ws.id, c.id, { grades: [{ questionId: "answer", verdict: "correct", feedback: "ok" }] });
	expect(runner.live(ws.id)).toEqual([]);
});

test("run: at MAX_TERMINAL_ENTRIES the command is refused before it runs", () => {
	const { send, ws, store, exercise } = terminalSetup();
	const runner = runners.at(-1)!;
	const w = exercise("terminal");
	for (let i = 0; i < MAX_TERMINAL_ENTRIES; i++) store.addTerminalEntry(ws.id, w.id, { command: `echo ${i}`, output: "", exitCode: 0, cwd: ".", durationMs: 1 });
	let ran = 0;
	const run = runner.run;
	runner.run = (...args) => (ran++, run(...args));
	expect(refused(send, { type: "learn.run", workspaceId: ws.id, widgetId: w.id, command: "echo one more" })).toContain(`${MAX_TERMINAL_ENTRIES} commands`);
	expect(ran).toBe(0);
});

test("run: a widget submitted while the command ran is rejected, not logged", async () => {
	const { send, ws, store, exercise, waitReply } = terminalSetup();
	const w = exercise("terminal");
	send({ type: "learn.run", workspaceId: ws.id, widgetId: w.id, command: "sleep 0.3" });
	store.submitWidget(ws.id, w.id, {});
	const reply = await waitReply();
	expect(reply.type).toBe("rejected");
	expect(store.terminalLog(ws.id, w.id)).toHaveLength(0);
});

// --- several users ---

function multiSetup(multiUser = true) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-page-multi-")));
	dirs.push(base);
	const store = new LearnStore(join(base, "home"));
	stores.push(store);
	const live = new Map<string, { cwd: string; owner?: string }>();
	const calls: string[] = [];
	const session = (id: string, cwd: string) => ({ cwd, busy: false, after: async () => void calls.push(id) });
	const sessions = {
		all: (principal?: string) => [...live].filter(([, s]) => principal === undefined || s.owner === principal).map(([id, s]) => ({ id, owner: s.owner, session: session(id, s.cwd) })),
	};
	const opened: [string, string | undefined][] = [];
	const page = learnPage(store, { sessions, openWorkspace: (id, p) => (opened.push([id, p]), { sessionId: `session-${id}` }), multiUser, onError: () => {} });
	const replies: any[] = [];
	const as = (principal: string | undefined) => (msg: Record<string, unknown>) => page.onMessage(msg as never, { reply: (m) => void replies.push(m), principal });
	const alice = store.createWorkspace({ name: "Alice course", owner: "alice" });
	const bob = store.createWorkspace({ name: "Bob course", owner: "bob" });
	live.set("sa", { cwd: store.dirOf(alice.id), owner: "alice" });
	live.set("sb", { cwd: store.dirOf(bob.id), owner: "bob" });
	live.set("la", { cwd: store.rootOf("alice"), owner: "alice" });
	live.set("lb", { cwd: store.rootOf("bob"), owner: "bob" });
	return { store, page, as, replies, alice, bob, opened, calls, live };
}

test("a principal's list holds only their workspaces and their own root", () => {
	const { as, replies, store, alice, page } = multiSetup();
	as("alice")({ type: "learn.list" });
	expect(replies[0].workspaces.map((w: any) => w.id)).toEqual([alice.id]);
	expect(replies[0].root).toBe(store.rootOf("alice"));
	const sent: any[] = [];
	page.onConnect((m) => sent.push(m), { sessionId: "la", session: { cwd: store.rootOf("alice") }, principal: "alice" });
	expect(sent.map((m) => m.type)).toEqual(["learn.workspaces", "learn.plan"]);
	expect(sent[0].root).toBe(store.rootOf("alice"));
	const inWs: any[] = [];
	page.onConnect((m) => inWs.push(m), { sessionId: "sa", session: { cwd: store.dirOf(alice.id) }, principal: "alice" });
	expect(inWs.map((m) => m.type)).toEqual(["learn.workspaces", "learn.workspace"]);
});

test("another user's workspace is refused like an unknown id, by every handler", () => {
	const { as, bob, alice } = multiSetup();
	const send = as("alice");
	const unknown = (type: string, extra: Record<string, unknown> = {}) => {
		const a = refused(send, { type, workspaceId: "nope", sessionId: "sa", ...extra });
		const b = refused(send, { type, workspaceId: bob.id, sessionId: "sa", ...extra });
		expect(b).toBe(a.replace("nope", bob.id));
		expect(b).toContain("There is no workspace");
	};
	unknown("learn.get");
	unknown("learn.update", { name: "x" });
	unknown("learn.open");
	unknown("learn.addFile", { name: "a.txt", data: "" });
	unknown("learn.addNote", { title: "t", text: "x" });
	unknown("learn.addLink", { url: "https://example.com" });
	unknown("learn.removeReference", { referenceId: 1 });
	unknown("learn.startPlacement");
	unknown("learn.submit", { widgetId: 1, answers: {} });
	unknown("learn.run", { widgetId: 1, command: "ls" });
	expect(send({ type: "learn.get", workspaceId: alice.id })).toBe(true);
});

test("sessions of another user can't be used: submit/placement need the principal's own session, planning their own lobby", () => {
	const { as, alice, calls } = multiSetup();
	const send = as("alice");
	// bob's session in alice's workspace folder is invisible to alice
	expect(refused(send, { type: "learn.startPlacement", workspaceId: alice.id, sessionId: "sb" })).toContain("not open any more");
	expect(send({ type: "learn.startPlacement", workspaceId: alice.id, sessionId: "sa" })).toBe(true);
	expect(calls).toEqual(["sa"]);
	expect(refused(send, { type: "learn.getPlan", sessionId: "lb" })).toContain("not open any more");
	expect(refused(send, { type: "learn.getPlan", sessionId: "sa" })).toContain("lobby");
	expect(send({ type: "learn.getPlan", sessionId: "la" })).toBe(true);
	// a lobby of another owner is not alice's lobby even when the session is hers
	const { as: as2, live, store } = multiSetup();
	live.set("odd", { cwd: store.rootOf("bob"), owner: "alice" });
	expect(refused(as2("alice"), { type: "learn.getPlan", sessionId: "odd" })).toContain("lobby");
});

test("opening and creating a course pass the principal on", () => {
	const { as, alice, opened, store, replies } = multiSetup();
	as("alice")({ type: "learn.open", workspaceId: alice.id });
	expect(opened).toEqual([[alice.id, "alice"]]);
	store.savePlan("la", { name: "Plan", goal: "g", target: 4, topic: "t", technical: false, subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] }, "alice");
	as("alice")({ type: "learn.createFromPlan", sessionId: "la" });
	const made = replies.at(-1);
	expect(store.workspace(made.workspaceId)?.owner).toBe("alice");
	expect(opened.at(-1)).toEqual([made.workspaceId, "alice"]);
});

test("publishTo sends an owner's changes to that owner only", () => {
	const { page, store, alice, bob } = multiSetup();
	const sent: [any, string | undefined][] = [];
	const stop = page.publishTo((m, p) => void sent.push([m, p]));
	store.addNote(alice.id, { title: "t", text: "x" });
	expect(sent.map(([m, p]) => [m.type, p])).toEqual([["learn.workspaces", "alice"], ["learn.workspace", "alice"]]);
	expect(sent[0]![0].workspaces.map((w: any) => w.id)).toEqual([alice.id]);
	sent.length = 0;
	store.addNote(bob.id, { title: "t", text: "x" });
	expect(sent.map(([, p]) => p)).toEqual(["bob", "bob"]);
	sent.length = 0;
	store.savePlan("la", { name: "P", goal: "g", target: 4, topic: "t", technical: false, subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] }, "alice");
	expect(sent.map(([m, p]) => [m.type, p])).toEqual([["learn.plan", "alice"]]);
	stop();
	sent.length = 0;
	store.addNote(alice.id, { title: "u", text: "x" });
	expect(sent).toEqual([]);
});

test("publishTo: unowned changes reach everyone, but not in multiUser mode", () => {
	for (const multiUser of [false, true]) {
		const { page, store } = multiSetup(multiUser);
		const legacy = store.createWorkspace({ name: "Legacy" });
		const sent: [any, string | undefined][] = [];
		page.publishTo((m, p) => void sent.push([m, p]));
		store.addNote(legacy.id, { title: "t", text: "x" });
		store.savePlan("some-session", { name: "P", goal: "g", target: 4, topic: "t", technical: false, subskills: [{ id: "a", name: "A", description: "d" }, { id: "b", name: "B", description: "d" }] });
		if (multiUser) expect(sent).toEqual([]);
		else {
			expect(sent.map(([m, p]) => [m.type, p])).toEqual([["learn.workspaces", undefined], ["learn.workspace", undefined], ["learn.plan", undefined]]);
			// the full list, every owner's included
			expect(sent[0]![0].workspaces).toHaveLength(3);
		}
	}
});

test("publishTo: draft files attached before any plan reach their owner in multiUser mode", () => {
	const { page, as, replies } = multiSetup();
	const sent: [any, string | undefined][] = [];
	page.publishTo((m, p) => void sent.push([m, p]));
	as("alice")({ type: "learn.addDraftFile", sessionId: "la", name: "notes.md", data: b64("hello") });
	expect(replies.at(-1).type).toBe("learn.ok");
	expect(sent.map(([m, p]) => [m.type, p])).toEqual([["learn.plan", "alice"]]);
	expect(sent[0]![0].snapshot.files.map((f: any) => f.name)).toEqual(["notes.md"]);
	sent.length = 0;
	as("alice")({ type: "learn.removeDraftFile", sessionId: "la", name: "notes.md" });
	expect(sent.map(([m, p]) => [m.type, p])).toEqual([["learn.plan", "alice"]]);
	expect(sent[0]![0].snapshot.files).toEqual([]);
});

test("onConnect sends no snapshot of a workspace the principal doesn't own", () => {
	const { page, store, bob } = multiSetup();
	const sent: any[] = [];
	page.onConnect((m) => sent.push(m), { sessionId: "x", session: { cwd: store.dirOf(bob.id) }, principal: "alice" });
	expect(sent.map((m) => m.type)).toEqual(["learn.workspaces"]);
});
