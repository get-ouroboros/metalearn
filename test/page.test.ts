import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LearnStore } from "../src/db.ts";
import { learnPage } from "../src/page.ts";
import { createTerminalRunner, type TerminalRunner } from "../src/terminal.ts";
import { formatSubmission, PLACEMENT_REQUEST } from "../src/prompts.ts";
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
	expect(lobby.map((m) => m.type)).toEqual(["learn.workspaces"]);
});

test("other message types are not ours", () => {
	const { send } = setup();
	expect(send({ type: "send" })).toBe(false);
	expect(send({ type: "learn.nothing" })).toBe(false);
});

test("list, get, create, open reply", () => {
	const { send, replies, ws, store, opened } = setup();
	expect(send({ type: "learn.list" })).toBe(true);
	expect((replies.at(-1) as any).type).toBe("learn.workspaces");
	send({ type: "learn.get", workspaceId: ws.id });
	expect((replies.at(-1) as any).snapshot.workspace.id).toBe(ws.id);
	send({ type: "learn.create", name: "  Calculus ", goal: "limits", target: 5 });
	const created = store.listWorkspaces().find((w) => w.name === "Calculus")!;
	expect(created).toMatchObject({ goal: "limits", target: 5 });
	expect(replies.at(-1)).toEqual({ type: "learn.opened", workspaceId: created.id, sessionId: `session-${created.id}` });
	send({ type: "learn.open", workspaceId: ws.id });
	expect(replies.at(-1)).toEqual({ type: "learn.opened", workspaceId: ws.id, sessionId: `session-${ws.id}` });
	expect(opened).toEqual([created.id, ws.id]);
});

test("validation: create, update, get, open", () => {
	const { send, ws } = setup();
	expect(refused(send, { type: "learn.create" })).toContain("name is missing");
	expect(refused(send, { type: "learn.create", name: "  " })).toContain("can't be empty");
	expect(refused(send, { type: "learn.create", name: 5 })).toContain("must be text");
	expect(refused(send, { type: "learn.create", name: "x".repeat(500) })).toContain("at most");
	expect(refused(send, { type: "learn.create", name: "ok", goal: 3 })).toContain("goal must be text");
	expect(refused(send, { type: "learn.create", name: "ok", target: 9 })).toContain("target level");
	expect(refused(send, { type: "learn.create", name: "ok", target: "4" })).toContain("target level");
	expect(refused(send, { type: "learn.get" })).toContain("workspaceId");
	expect(refused(send, { type: "learn.get", workspaceId: "nope" })).toContain('no workspace "nope"');
	expect(refused(send, { type: "learn.open", workspaceId: 4 })).toContain("workspaceId");
	expect(refused(send, { type: "learn.update", workspaceId: ws.id })).toContain("Give a name");
	expect(refused(send, { type: "learn.update", workspaceId: ws.id, name: "" })).toContain("can't be empty");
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
