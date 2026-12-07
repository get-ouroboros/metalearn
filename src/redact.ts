// What the page may see of the tutor's work. The learner reads the page, and the session history is replayed to it, so
// anything the tutor's backend streams there is shown: its reasoning and its tool calls' inputs and outputs (answer
// keys, computed answers) would give answers away. Only text, widgets and notices get through. Narration (the one-line
// summary of prose the tutor wrote before a tool call) is dropped like thinking: the tutor puts what the learner should
// read in a widget's intro, and nothing checks that such prose holds no answer. The learn tools' own calls (grading,
// levels, notes, reading the workspace) are the tutor's bookkeeping, not part of the conversation, so they do not show
// at all; the widget calls stay only as the anchors the page puts their cards after (and hides).
// The messages the harness sends the tutor for the learner go hidden; saved transcripts that predate that are marked too.

import type { AgentEvent, Backend, SessionEvent } from "@get-ouroboros/ouroboros-server";
import { isHarnessMessage } from "./prompts.ts";
import { LEARN_SERVER, LEARN_TOOLS, type LearnToolName } from "./tools.ts";

type ToolEvent = Extract<AgentEvent, { type: "tool" }>;

/** A learn tool's bare name ("show_exam") from the raw MCP name ("mcp__learn__show_exam") or a prettified one
 *  ("show exam", "learn grade"); undefined for any other tool. */
function learnName(name: string): string | undefined {
	const prefix = `mcp__${LEARN_SERVER}__`;
	if (name.startsWith(prefix)) return name.slice(prefix.length);
	const bare = name.replace(/^learn /, "").replaceAll(" ", "_");
	return (LEARN_TOOLS as readonly string[]).includes(bare) ? bare : undefined;
}

/** The tools that show a widget: their input holds the answer key. */
const WIDGET_TOOLS: ReadonlySet<string> = new Set<LearnToolName>(["show_exam", "show_question", "show_exercise"]);

const GENERIC: Record<string, string> = {
	Bash: "ran code in the scratch folder",
	Write: "wrote a scratch file",
	Edit: "wrote a scratch file",
	Read: "read a file",
	Grep: "searched files",
	Glob: "searched files",
	WebFetch: "fetched a link",
};

function redactTool(e: ToolEvent): ToolEvent | undefined {
	const learn = learnName(e.name);
	if (learn !== undefined && WIDGET_TOOLS.has(learn)) {
		// Only the completed call gets through, as the (hidden) row the page puts the card after: it finds the widget by
		// call id or by the marker in the output. Its input is the model's raw arguments, sent before validation, so a
		// malformed call can carry an answer key anywhere in it; the summary upstream made from it may be the key too. A
		// started call would also show its name in the progress line, and a failed one has no card.
		if (e.status !== "completed") return undefined;
		const { input: _i, output, description: _d, ...rest } = e;
		return { ...rest, summary: "", ...(output !== undefined && { output }) };
	}
	// Every other learn tool, known or not: not shown at all.
	if (learn !== undefined) return undefined;
	// Any other tool: nothing but the fact that it ran.
	const { input: _i, output: _o, description: _d, ...rest } = e;
	return { ...rest, summary: GENERIC[e.name] ?? "" };
}

/** What the page may see of one backend event: undefined drops it. */
export function redactEvent(e: AgentEvent): AgentEvent | undefined {
	switch (e.type) {
		case "thinking":
		case "narration":
		case "tool-summary":
		case "agent-message":
			return undefined;
		case "image":
		case "text":
			return e.parentId ? undefined : e;
		case "task": {
			const { command: _c, summary: _s, output: _o, ...rest } = e;
			return { ...rest, description: "Background command" };
		}
		case "tool":
			return redactTool(e);
		default:
			return e;
	}
}

/** The backend with `send` replaced. Other members pass through, functions bound to the backend, and `instanceof`
 *  still holds. */
export function withSend<B extends Backend>(backend: B, send: Backend["send"]): B {
	return new Proxy(backend, {
		get(target, prop) {
			if (prop === "send") return send;
			const v = Reflect.get(target, prop, target);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

/** The backend with its events redacted before anything sees them (the session, the page, the saved history). */
export function redacting<B extends Backend>(backend: B): B {
	return withSend(backend, (prompt, onEvent, images) =>
		backend.send(
			prompt,
			(e) => {
				const r = redactEvent(e);
				if (r) onEvent(r);
			},
			images,
		),
	);
}

/** A saved transcript with the same redaction, for sessions saved before it existed. Also marks the harness's own
 *  messages hidden (see isHarnessMessage), for sessions saved before they were sent hidden. */
export function redactHistory(events: SessionEvent[]): SessionEvent[] {
	const out: SessionEvent[] = [];
	for (const s of events) {
		if (s.type === "user" && (s.source === "chat" || s.source === "steer") && !s.hidden && isHarnessMessage(s.text)) {
			out.push({ ...s, hidden: true });
			continue;
		}
		if (s.type !== "agent") {
			out.push(s);
			continue;
		}
		const event = redactEvent(s.event);
		if (event) out.push({ ...s, event });
	}
	return out;
}
