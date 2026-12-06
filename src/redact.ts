// What the page may see of the tutor's work. The learner reads the page, and the session history is replayed to it, so
// anything the tutor's backend streams there is shown: its reasoning and its tool calls' inputs and outputs (answer
// keys, computed answers) would give answers away. Only text, widgets and notices get through.

import type { AgentEvent, Backend, SessionEvent } from "@get-ouroboros/ouroboros-server";
import { LEARN_SERVER, type LearnToolName } from "./tools.ts";

type ToolEvent = Extract<AgentEvent, { type: "tool" }>;

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A learn tool's bare name ("show_exam") from the raw MCP name ("mcp__learn__show_exam") or the prettified one
 *  ("show exam"); undefined for any other tool. */
function learnName(name: string): string | undefined {
	const prefix = `mcp__${LEARN_SERVER}__`;
	if (name.startsWith(prefix)) return name.slice(prefix.length);
	const m = /^(?:learn )?(show[ _](?:exam|question|exercise)|widget[ _]get)$/.exec(name);
	return m ? m[1]!.replace(" ", "_") : undefined;
}

/** Learn tools whose input and output hold nothing the learner should not see (grades and notes come after the answer). */
const SAFE_LEARN: ReadonlySet<string> = new Set<LearnToolName>(["workspace_status", "skill_map_save", "grade", "record_attempt", "set_level", "set_focus", "set_phase", "misconception_add", "misconception_resolve"]);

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

/** A filter for one backend's events: undefined drops the event. Stateful, because a widget call's later events repeat
 *  the summary upstream made from its input (which may be the answer key), and only its "started" event has the input
 *  to make a safe one from. */
export function createRedactor(): (e: AgentEvent) => AgentEvent | undefined {
	const widgetSummaries = new Map<string, string>();
	const redactTool = (e: ToolEvent): ToolEvent => {
		const learn = learnName(e.name);
		if (learn !== undefined && SAFE_LEARN.has(learn)) return e;
		if (learn === "widget_get") {
			// Its output holds the answer keys.
			const { output: _o, ...rest } = e;
			return rest;
		}
		const { input, output, description: _d, ...rest } = e;
		if (learn !== undefined && WIDGET_TOOLS.has(learn)) {
			// The input is the model's raw arguments, sent before validation, so a malformed call can carry an answer key
			// anywhere in it; and a failed call's row stays on the page. The page draws widgets from the store and finds
			// them by call id or by the marker in the output, which is kept.
			const args = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
			const summary = widgetSummaries.get(e.id) ?? str(args.title ?? args.check);
			if (e.status === "started") widgetSummaries.set(e.id, summary);
			else widgetSummaries.delete(e.id);
			return { ...rest, summary, ...(output !== undefined && { output }) };
		}
		// Any other tool, or a learn tool we do not know: nothing but the fact that it ran.
		return { ...rest, summary: GENERIC[e.name] ?? "" };
	};
	return (e) => {
		switch (e.type) {
			case "thinking":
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
	};
}

/** The backend with its events redacted before anything sees them (the session, the page, the saved history). Other
 *  members pass through, functions bound to the backend, and `instanceof` still holds. */
export function redacting<B extends Backend>(backend: B): B {
	const redact = createRedactor();
	const send: Backend["send"] = (prompt, onEvent, images) =>
		backend.send(
			prompt,
			(e) => {
				const r = redact(e);
				if (r) onEvent(r);
			},
			images,
		);
	return new Proxy(backend, {
		get(target, prop) {
			if (prop === "send") return send;
			const v = Reflect.get(target, prop, target);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

/** A saved transcript with the same redaction, for sessions saved before it existed. */
export function redactHistory(events: SessionEvent[]): SessionEvent[] {
	const redact = createRedactor();
	const out: SessionEvent[] = [];
	for (const s of events) {
		if (s.type !== "agent") {
			out.push(s);
			continue;
		}
		const event = redact(s.event);
		if (event) out.push({ ...s, event });
	}
	return out;
}
