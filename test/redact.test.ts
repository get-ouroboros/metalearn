import { expect, test } from "bun:test";
import type { AgentEvent, Backend, SessionEvent } from "@get-ouroboros/ouroboros-server";
import { createRedactor, redactHistory, redacting } from "../src/redact.ts";

type Tool = Extract<AgentEvent, { type: "tool" }>;
const tool = (name: string, over: Partial<Tool> = {}): Tool => ({ type: "tool", id: "c1", name, summary: "s", status: "started", ...over });

test("reasoning, tool summaries, agent messages and subagent output are dropped", () => {
	const r = createRedactor();
	expect(r({ type: "thinking", text: "it is 4" })).toBeUndefined();
	expect(r({ type: "tool-summary", summary: "x", toolIds: [] })).toBeUndefined();
	expect(r({ type: "agent-message", id: "a", to: "b", text: "x" })).toBeUndefined();
	expect(r({ type: "image", mimeType: "image/png", data: "x", parentId: "p" })).toBeUndefined();
	expect(r({ type: "text", text: "x", parentId: "p" })).toBeUndefined();
	const img: AgentEvent = { type: "image", mimeType: "image/png", data: "x" };
	expect(r(img)).toEqual(img);
	expect(r({ type: "text", text: "hi" })).toEqual({ type: "text", text: "hi" });
	expect(r({ type: "notice", text: "n" })).toEqual({ type: "notice", text: "n" });
});

test("a task keeps its state but not its command or output", () => {
	const r = createRedactor();
	const out = r({ type: "task", id: "k", status: "completed", kind: "local_bash", description: "echo 42", command: "echo 42", summary: "42", output: "42", toolId: "t", startedAt: 1, endedAt: 2 });
	expect(out).toEqual({ type: "task", id: "k", status: "completed", kind: "local_bash", description: "Background command", toolId: "t", startedAt: 1, endedAt: 2 });
});

test("show_exam, show_question and show_exercise lose their input and description, keep their output", () => {
	const r = createRedactor();
	const exam = { title: "Exam", questions: [{ id: "q1", answer_key: "A" }] };
	const e = r(tool("mcp__learn__show_exam", { input: exam, summary: "A", description: "A" })) as Tool;
	expect(e).toEqual({ type: "tool", id: "c1", name: "mcp__learn__show_exam", summary: "Exam", status: "started" });
	expect(exam.questions[0]!.answer_key).toBe("A"); // not mutated
	const q = r(tool("mcp__learn__show_question", { id: "c2", input: { check: "recall", question: { id: "q", answer_key: "x" } } })) as Tool;
	expect(q.input).toBeUndefined();
	expect(q.summary).toBe("recall");
	const x = r(tool("show exercise", { id: "c3", input: { title: "T", answer_key: "z", prompt: "p" }, summary: "z" })) as Tool;
	expect(x.input).toBeUndefined();
	expect(x.summary).toBe("T");
	// the completed call has no input: it gets the summary from its start, and its output stays
	const done = r(tool("mcp__learn__show_exercise", { id: "c3", status: "completed", summary: "z", output: "<!--widget-->" })) as Tool;
	expect(done.summary).toBe("T");
	expect(done.output).toBe("<!--widget-->");
});

test("a malformed widget call (raw, unvalidated input) shows no answer key, started or failed", () => {
	const r = createRedactor();
	const raw = { title: "Quiz", questions: '[{"id":"q1","prompt":"2+2?","answer_key":"4"}]', answer_key: "4" };
	const start = r(tool("mcp__learn__show_exam", { id: "m1", input: raw, summary: "4" }));
	const failed = r(tool("mcp__learn__show_exam", { id: "m1", status: "failed", summary: "4", output: "Invalid input" }));
	expect(JSON.stringify([start, failed])).not.toContain("4");
	expect((failed as Tool).summary).toBe("Quiz");
	expect(r(tool("mcp__learn__show_question", { id: "m2", input: "answer_key: 4", summary: "answer_key: 4" }))).toEqual({ type: "tool", id: "m2", name: "mcp__learn__show_question", summary: "", status: "started" });
});

test("widget_get loses its output; the known learn tools pass unchanged, an unknown one is redacted", () => {
	const r = createRedactor();
	const g = r(tool("mcp__learn__widget_get", { status: "completed", output: "Answer key: 4" })) as Tool;
	expect(g.output).toBeUndefined();
	const grade = tool("mcp__learn__grade", { input: { verdict: "correct" }, output: "ok" });
	expect(r(grade)).toEqual(grade);
	const unknown = r(tool("mcp__learn__answer_reveal", { id: "c9", input: { answer: "4" }, output: "4" })) as Tool;
	expect(unknown).toEqual({ type: "tool", id: "c9", name: "mcp__learn__answer_reveal", summary: "", status: "started" });
});

test("any other tool loses input, output and description", () => {
	const r = createRedactor();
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
		{ type: "notice", text: "n" },
	] as unknown as SessionEvent[];
	const out = redactHistory(events);
	expect(out).toHaveLength(3);
	expect(JSON.stringify(out)).not.toContain("secret");
	expect(JSON.stringify(out)).not.toContain('"command"');
});
