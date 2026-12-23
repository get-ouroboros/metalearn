import { expect, test } from "bun:test";
import type { AgentEvent, Backend, SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { formatSubmission, PLACEMENT_REQUEST } from "../src/prompts.ts";
import { redactEvent as r, redactHistory, redacting } from "../src/redact.ts";

type Tool = Extract<AgentEvent, { type: "tool" }>;
const tool = (name: string, over: Partial<Tool> = {}): Tool => ({ type: "tool", id: "c1", name, summary: "s", status: "started", ...over });

test("reasoning, narration, tool summaries, agent messages and subagent output are dropped", () => {
	expect(r({ type: "thinking", text: "it is 4" })).toBeUndefined();
	expect(r({ type: "narration", text: "The answer is 4; showing the question" })).toBeUndefined();
	expect(r({ type: "tool-summary", summary: "x", toolIds: [] })).toBeUndefined();
	expect(r({ type: "agent-message", id: "a", to: "b", text: "x" })).toBeUndefined();
	expect(r({ type: "image", mimeType: "image/png", data: "x", parentId: "p" })).toBeUndefined();
	expect(r({ type: "text", text: "x", parentId: "p" })).toBeUndefined();
	expect(r({ type: "narration", text: "x", parentId: "p" })).toBeUndefined();
	const img: AgentEvent = { type: "image", mimeType: "image/png", data: "x" };
	expect(r(img)).toEqual(img);
	expect(r({ type: "text", text: "hi" })).toEqual({ type: "text", text: "hi" });
	expect(r({ type: "notice", text: "n" })).toEqual({ type: "notice", text: "n" });
});

test("a task keeps its state but not its command or output", () => {
	const out = r({ type: "task", id: "k", status: "completed", kind: "local_bash", description: "echo 42", command: "echo 42", summary: "42", output: "42", toolId: "t", startedAt: 1, endedAt: 2 });
	expect(out).toEqual({ type: "task", id: "k", status: "completed", kind: "local_bash", description: "Background command", toolId: "t", startedAt: 1, endedAt: 2 });
});

test("a widget call gets through only completed, with its output and nothing from its input", () => {
	const exam = { title: "Exam", questions: [{ id: "q1", answer_key: "A" }] };
	expect(r(tool("mcp__learn__show_exam", { input: exam, summary: "A", description: "A" }))).toBeUndefined();
	const done = r(tool("mcp__learn__show_exam", { status: "completed", input: exam, summary: "A", description: "A", output: "[metalearn-widget:1]" }));
	expect(done).toEqual({ type: "tool", id: "c1", name: "mcp__learn__show_exam", summary: "", status: "completed", output: "[metalearn-widget:1]" });
	expect(exam.questions[0]!.answer_key).toBe("A"); // not mutated
	const q = r(tool("mcp__learn__show_question", { id: "c2", status: "completed", input: { check: "recall", question: { answer_key: "x" } }, summary: "x" })) as Tool;
	expect(q.input).toBeUndefined();
	expect(q.summary).toBe("");
	expect(r(tool("show exercise", { id: "c3", status: "completed", summary: "z" }))).toEqual({ type: "tool", id: "c3", name: "show exercise", summary: "", status: "completed" });
});

test("a malformed widget call (raw, unvalidated input) is dropped, started or failed", () => {
	const raw = { title: "Quiz", questions: '[{"id":"q1","prompt":"2+2?","answer_key":"4"}]', answer_key: "4" };
	expect(r(tool("mcp__learn__show_exam", { id: "m1", input: raw, summary: "4" }))).toBeUndefined();
	expect(r(tool("mcp__learn__show_exam", { id: "m1", status: "failed", summary: "4", output: "Invalid input" }))).toBeUndefined();
	expect(r(tool("mcp__learn__show_question", { id: "m2", input: "answer_key: 4" }))).toBeUndefined();
});

test("every learn tool call but the widget ones is dropped, known or not", () => {
	expect(r(tool("mcp__learn__widget_get", { status: "completed", output: "Answer key: 4" }))).toBeUndefined();
	expect(r(tool("mcp__learn__grade", { input: { verdict: "correct" }, output: "ok" }))).toBeUndefined();
	expect(r(tool("mcp__learn__record_attempt", { status: "completed" }))).toBeUndefined();
	expect(r(tool("mcp__learn__workspace_status"))).toBeUndefined();
	expect(r(tool("learn set level"))).toBeUndefined();
	expect(r(tool("widget get"))).toBeUndefined();
	expect(r(tool("mcp__learn__answer_reveal", { id: "c9", input: { answer: "4" }, output: "4" }))).toBeUndefined();
});

test("any other tool loses input, output and description", () => {
	const start = r(tool("Bash", { input: { command: "echo 42" }, description: "compute", summary: "echo 42", parentId: "p", model: "m" })) as Tool;
	expect(start).toEqual({ type: "tool", id: "c1", name: "Bash", summary: "ran code in the scratch folder", status: "started", parentId: "p", model: "m" });
	const done = r(tool("Bash", { status: "completed", output: "42", summary: "echo 42" })) as Tool;
	expect(done.output).toBeUndefined();
	expect(done.summary).toBe("ran code in the scratch folder");
	expect((r(tool("Write", { id: "w" })) as Tool).summary).toBe("wrote a scratch file");
	expect((r(tool("Grep", { id: "g" })) as Tool).summary).toBe("searched files");
	expect((r(tool("WebFetch", { id: "f" })) as Tool).summary).toBe("fetched a link");
	expect((r(tool("Feedback", { id: "x", input: { a: 1 } })) as Tool).summary).toBe("");
});

test("redacting() filters a backend's events and stays the same class", async () => {
	class B {
		n = 0;
		async send(_p: string, onEvent: (e: AgentEvent) => void) {
			this.n++;
			onEvent({ type: "thinking", text: "secret" });
			onEvent(tool("Bash", { input: { command: "x" } }));
			onEvent(tool("mcp__learn__grade", { id: "c2", input: { verdict: "correct" } }));
			return { text: "", stopReason: "end_turn" };
		}
		count() {
			return this.n;
		}
	}
	const b = redacting(new B() as unknown as Backend & B);
	const got: AgentEvent[] = [];
	await b.send("hi", (e) => got.push(e));
	expect(got).toHaveLength(1);
	expect((got[0] as Tool).input).toBeUndefined();
	expect(b.count()).toBe(1);
	expect(b).toBeInstanceOf(B);
});

test("redactHistory redacts the agent events of a saved list", () => {
	const events = [
		{ type: "agent", role: "tutor", turn: 1, event: { type: "thinking", text: "secret" } },
		{ type: "agent", role: "tutor", turn: 1, event: tool("Bash", { input: { command: "x" } }) },
		{ type: "agent", role: "tutor", turn: 1, event: { type: "text", text: "hi" } },
		{ type: "agent", role: "tutor", turn: 1, event: { type: "narration", text: "narrated" } },
		{ type: "notice", text: "n" },
	] as unknown as SessionEvent[];
	const out = redactHistory(events);
	expect(out).toHaveLength(3);
	expect(JSON.stringify(out)).not.toContain("narrated");
	expect(JSON.stringify(out)).not.toContain("secret");
	expect(JSON.stringify(out)).not.toContain('"command"');
});

const say = (t: string, over: object = {}): AgentEvent => ({ type: "text", text: t, ...over }) as AgentEvent;

async function sent(events: AgentEvent[], fail = false): Promise<AgentEvent[]> {
	const b = redacting({
		async send(_p: string, onEvent: (e: AgentEvent) => void) {
			for (const e of events) onEvent(e);
			if (fail) throw new Error("boom");
			return { text: "", stopReason: "end_turn" };
		},
	} as unknown as Backend);
	const got: AgentEvent[] = [];
	await b.send("hi", (e) => got.push(e)).catch(() => {});
	return got;
}
const texts = (es: AgentEvent[]) => es.flatMap((e) => (e.type === "text" ? [e.text] : []));

test("text before a tool call is dropped, whatever the tool", async () => {
	expect(texts(await sent([say("next up"), tool("mcp__learn__show_question", { status: "completed" })]))).toEqual([]);
	expect(texts(await sent([say("let me check"), tool("Bash"), say("done")]))).toEqual(["done"]);
	expect(texts(await sent([say("graded"), tool("mcp__learn__grade"), say("ok")]))).toEqual(["ok"]);
});

test("narration before a tool call is dropped; the text after the tool goes through", async () => {
	const nar = { type: "narration", text: "showing the next question" } as AgentEvent;
	expect(texts(await sent([nar, tool("mcp__learn__grade"), say("ok")]))).toEqual(["ok"]);
});

test("text after a widget is dropped, and the widget row still goes through", async () => {
	const got = await sent([say("intro"), tool("mcp__learn__show_question", { status: "completed" }), say("\n\nOn screen."), tool("mcp__learn__set_level"), say("more")]);
	expect(texts(got)).toEqual([]);
	expect(got.filter((e) => e.type === "tool")).toHaveLength(1);
});

test("the final text of a turn with no widget is flushed when send settles", async () => {
	expect(texts(await sent([say("a"), say("\n\nb")]))).toEqual(["a", "\n\nb"]);
	expect(texts(await sent([say("a")], true))).toEqual(["a"]);
});

test("subagent text stays dropped and does not count as a tool call or widget", async () => {
	const got = await sent([say("sub", { parentId: "p" }), tool("mcp__learn__show_question", { status: "completed", parentId: "p" }), say("final")]);
	expect(texts(got)).toEqual(["final"]);
});

const ev = (event: AgentEvent, turn = 1) => ({ type: "agent", role: "tutor", turn, event }) as unknown as SessionEvent;
const kept = (out: SessionEvent[]) => out.flatMap((s) => (s.type === "agent" && s.event.type === "text" ? [s.event.text] : []));

test("redactHistory drops text before a tool call and text after a widget, per turn", () => {
	const widget = tool("mcp__learn__show_question", { status: "completed" });
	const out = redactHistory([
		ev(say("both correct")),
		ev(tool("mcp__learn__grade")),
		ev(say("next")),
		ev(widget),
		ev(say("on screen")),
		ev(say("final of turn 2"), 2),
		ev(say("sub", { parentId: "p" }), 2),
		ev(say("before bash", {}), 3),
		ev(tool("Bash"), 3),
		ev(say("after bash"), 3),
	]);
	expect(kept(out)).toEqual(["final of turn 2", "after bash"]);
});

test("a widget call that failed shows no card, so the closing text stays", async () => {
	const failed = [tool("mcp__learn__show_question"), tool("mcp__learn__show_question", { status: "failed" })];
	expect(texts(await sent([...failed, say("Sorry, retrying")]))).toEqual(["Sorry, retrying"]);
	const out = redactHistory([ev(tool("mcp__learn__show_question")), ev(tool("mcp__learn__show_question", { status: "failed" })), ev(say("Sorry"))]);
	expect(kept(out)).toEqual(["Sorry"]);
});

test("a steer taken mid-turn lets the reply after a widget through", async () => {
	let onEvent!: (e: AgentEvent) => void;
	let release!: () => void;
	let delivered!: (ok: boolean) => void;
	const inner = {
		async send(_p: string, cb: (e: AgentEvent) => void) {
			onEvent = cb;
			cb(tool("mcp__learn__show_question", { status: "completed" }));
			cb(say("hidden"));
			await new Promise<void>((done) => (release = done));
			return { text: "", stopReason: "end_turn" };
		},
		steer: async (_t: string) => ({ delivered: new Promise<boolean>((done) => (delivered = done)) }),
	};
	const b = redacting(inner as unknown as Backend);
	const got: AgentEvent[] = [];
	const p = b.send("hi", (e) => got.push(e));
	await b.steer!("question?");
	delivered(true);
	await Promise.resolve();
	await Promise.resolve();
	onEvent(say("reply"));
	release();
	await p;
	expect(texts(got)).toEqual(["reply"]);
	// A backend without steer keeps it undefined.
	expect((redacting({ send: async () => ({ text: "", stopReason: "end_turn" }) } as unknown as Backend) as { steer?: unknown }).steer).toBeUndefined();
	// A plain boolean true resets too.
	const holder: { b?: Backend } = {};
	const b2 = redacting({
		async send(_p: string, cb: (e: AgentEvent) => void) {
			cb(tool("mcp__learn__show_question", { status: "completed" }));
			await holder.b!.steer!("x");
			cb(say("r2"));
			return { text: "", stopReason: "end_turn" };
		},
		steer: async () => true,
	} as unknown as Backend);
	holder.b = b2;
	const got2: AgentEvent[] = [];
	await b2.send("hi", (e) => got2.push(e));
	expect(texts(got2)).toEqual(["r2"]);
});

test("redactHistory starts a new segment at a delivered mid-turn steer", () => {
	const widget = tool("mcp__learn__show_question", { status: "completed" });
	const steered = { type: "user", role: "tutor", source: "steer", id: "s1", queued: false, turn: 1, text: "why?" } as unknown as SessionEvent;
	const out = redactHistory([ev(widget), ev(say("hidden")), steered, ev(say("reply"))]);
	expect(kept(out)).toEqual(["reply"]);
	const tracked = { type: "user", role: "tutor", source: "steer", id: "s2", queued: false, tracked: true, turn: 1, text: "why?" } as unknown as SessionEvent;
	const delivered = { type: "steer-delivered", role: "tutor", ids: ["s2"] } as unknown as SessionEvent;
	expect(kept(redactHistory([ev(widget), tracked, ev(say("hidden")), delivered, ev(say("reply"))]))).toEqual(["reply"]);
	expect(kept(redactHistory([ev(widget), tracked, ev(say("hidden"))]))).toEqual([]);
});

type UserEvent = Extract<SessionEvent, { type: "user" }>;
const chat = (text: string, over: object = {}): UserEvent => ({ type: "user", role: "tutor", source: "chat", text, ...over }) as UserEvent;
const steer = (text: string): UserEvent => ({ type: "user", role: "tutor", source: "steer", id: "s1", queued: true, text }) as UserEvent;

test("redactHistory hides the harness's own messages saved before they were sent hidden", () => {
	const submission = formatSubmission({ id: 3, workspaceId: "w", payload: { kind: "question", question: { prompt: "p", format: "text" } }, status: "submitted", createdAt: "2026-01-01T00:00:00Z" } as never, { q1: "x" });
	const hiddenAlready = chat(PLACEMENT_REQUEST, { hidden: true } as never);
	const out = redactHistory([chat(PLACEMENT_REQUEST), steer(submission), chat("what is a group?"), hiddenAlready]);
	expect(out[0]).toEqual({ ...chat(PLACEMENT_REQUEST), hidden: true } as never);
	expect(out[1]).toEqual({ ...steer(submission), hidden: true } as never);
	expect(out[2]).toEqual(chat("what is a group?"));
	expect(out[3]).toBe(hiddenAlready);
});


test("the Planner's calls: plan_save stays, for the plan card to replace, once completed, plan_get and a failed plan_save are dropped", () => {
	const input = { name: "x", subskills: [] };
	expect(r(tool("mcp__plan__plan_save", { input, summary: "x" }))).toBeUndefined();
	expect(r(tool("mcp__plan__plan_get", { status: "completed", output: "plan text" }))).toBeUndefined();
	expect(r(tool("plan get", { status: "completed", output: "plan text" }))).toBeUndefined();
	expect(r(tool("mcp__plan__plan_save", { status: "failed", input, output: "refused" }))).toBeUndefined();
	for (const name of ["mcp__plan__plan_save", "plan save", "plan plan save", "plan_save"]) {
		expect(r(tool(name, { id: "p1", status: "completed", input, description: "d", summary: "s", output: "Saved. [metalearn-plan:3]" }))).toEqual({ type: "tool", id: "p1", name, summary: "", status: "completed", output: "Saved. [metalearn-plan:3]" });
	}
});

test("the Planner's archive_extract and pdf_read calls are dropped, under raw and prettified names", () => {
	for (const name of ["mcp__plan__pdf_read", "mcp__plan__archive_extract", "plan pdf read", "plan archive extract", "pdf_read"]) {
		expect(r(tool(name, { status: "completed", input: { file: "x" }, output: "page text" }))).toBeUndefined();
	}
});

test("redacting() with show on passes every event through unchanged, held text included; off redacts as before", async () => {
	let show = true;
	const events: AgentEvent[] = [
		{ type: "thinking", text: "plan it" },
		{ type: "text", text: "Let me look." },
		tool("Read", { input: { file_path: "a.md" }, output: "body" }),
		tool("mcp__plan__plan_save", { status: "completed", input: { x: 1 }, output: "saved" }),
	];
	const inner = { send: async (_p: string, on: (e: AgentEvent) => void) => (events.forEach(on), { text: "", stopReason: "end_turn" }) } as unknown as Backend;
	const b = redacting(inner, { show: () => show });
	const seen: AgentEvent[] = [];
	await b.send("hi", (e) => seen.push(e));
	expect(seen).toEqual(events);
	show = false;
	const hidden: AgentEvent[] = [];
	await b.send("hi", (e) => hidden.push(e));
	expect(JSON.stringify(hidden)).not.toContain("thinking");
	expect(JSON.stringify(hidden)).not.toContain("a.md");
});

test("redactHistory() with show keeps every event and still hides harness messages", () => {
	const ev = (event: AgentEvent): SessionEvent => ({ type: "agent", role: "tutor", turn: 1, event }) as SessionEvent;
	const events = [ev({ type: "thinking", text: "t" }), ev(tool("Read", { input: { file_path: "a.md" } })), ev({ type: "text", text: "hi" })];
	expect(redactHistory(events, { show: true })).toEqual(events);
	expect(JSON.stringify(redactHistory(events))).not.toContain("a.md");
	const harness = { type: "user", source: "chat", text: PLACEMENT_REQUEST } as SessionEvent;
	expect(redactHistory([harness], { show: true })).toEqual([{ ...harness, hidden: true } as SessionEvent]);
});
