import { expect, test } from "bun:test";
import type { AgentEvent, Backend, SessionEvent } from "@get-ouroboros/ouroboros-server";
import { formatSubmission, PLACEMENT_REQUEST } from "../src/prompts.ts";
import { redactEvent as r, redactHistory, redacting } from "../src/redact.ts";

type Tool = Extract<AgentEvent, { type: "tool" }>;
const tool = (name: string, over: Partial<Tool> = {}): Tool => ({ type: "tool", id: "c1", name, summary: "s", status: "started", ...over });

test("reasoning, tool summaries, agent messages and subagent output are dropped", () => {
	expect(r({ type: "thinking", text: "it is 4" })).toBeUndefined();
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

test("the tutor's own narration is shown, a subagent's is not", () => {
	expect(r({ type: "narration", text: "Checking the answer" })).toEqual({ type: "narration", text: "Checking the answer" });
	expect(r({ type: "narration", text: "x", parentId: "p" })).toBeUndefined();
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
		{ type: "agent", role: "tutor", turn: 1, event: { type: "narration", text: "kept" } },
		{ type: "agent", role: "tutor", turn: 1, event: { type: "narration", text: "dropped", parentId: "p" } },
		{ type: "notice", text: "n" },
	] as unknown as SessionEvent[];
	const out = redactHistory(events);
	expect(out).toHaveLength(4);
	expect(JSON.stringify(out)).toContain("kept");
	expect(JSON.stringify(out)).not.toContain("dropped");
	expect(JSON.stringify(out)).not.toContain("secret");
	expect(JSON.stringify(out)).not.toContain('"command"');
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
