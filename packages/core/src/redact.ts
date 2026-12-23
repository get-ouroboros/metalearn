// What the page may see of the tutor's work. The learner reads the page, and the session history is replayed to it, so
// anything the tutor's backend streams there is shown: its reasoning and its tool calls' inputs and outputs (answer
// keys, computed answers) would give answers away. Only text, widgets and notices get through. Narration (the one-line
// summary of prose the tutor wrote before a tool call) is dropped like thinking: the tutor puts what the learner should
// read in a widget's intro, and nothing checks that such prose holds no answer. The learn and plan tools' own calls (grading,
// levels, notes, reading the workspace) are the tutor's bookkeeping, not part of the conversation, so they do not show
// at all; the widget calls (and plan_save, the plan card's) stay only as the completed calls the page's tool renderers replace with their cards.
// Prose before a tool call is never shown. Within one API response the backend tells it apart itself (preToolText:
// "narration", see tutor-backend.ts) and sends it as narration. Across responses it cannot: a response can end on text
// and the tutor still call a tool in the same turn (askInWidgets' Stop hook sends it back to put a plain-chat question
// in a widget). So top-level text is also held until the turn settles, and dropped when the tutor made a tool call
// after it or once a widget is out (nothing is shown under a widget). What stays is the chat text that ends a turn with
// no widget; it is not streamed live.
// Exception: the host may show the lobby Planner's work (redacting's `show`, redactHistory's `show`): it has no answer keys.
// The messages the harness sends the tutor for the learner go hidden; saved transcripts that predate that are marked too.

import type { AgentEvent, Backend, SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { isHarnessMessage } from "./prompts.ts";
import { LEARN_SERVER, LEARN_TOOLS, type LearnToolName, PLAN_SERVER, PLAN_TOOLS } from "./tools.ts";

type ToolEvent = Extract<AgentEvent, { type: "tool" }>;

/** A learn tool's bare name ("show_exam") from the raw MCP name ("mcp__learn__show_exam") or a prettified one
 *  ("show exam", "learn grade"); undefined for any other tool. */
function learnName(name: string): string | undefined {
	const prefix = `mcp__${LEARN_SERVER}__`;
	if (name.startsWith(prefix)) return name.slice(prefix.length);
	const bare = name.replace(/^learn /, "").replaceAll(" ", "_");
	return (LEARN_TOOLS as readonly string[]).includes(bare) ? bare : undefined;
}

/** A Planner tool's bare name ("plan_save") from the raw MCP name ("mcp__plan__plan_save") or a prettified one ("plan save",
 *  "plan plan save"); undefined for any other tool. */
function planName(name: string): string | undefined {
	const prefix = `mcp__${PLAN_SERVER}__`;
	if (name.startsWith(prefix)) return name.slice(prefix.length);
	const spaced = name.replaceAll(" ", "_");
	return [spaced, spaced.replace(/^plan_/, "")].find((bare) => (PLAN_TOOLS as readonly string[]).includes(bare));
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
	const plan = planName(e.name);
	// plan_save is kept like a widget call: the page's tool renderer shows the plan card in place of the call.
	if ((learn !== undefined && WIDGET_TOOLS.has(learn)) || plan === "plan_save") {
		// Only the completed call gets through, as the call a tool renderer replaces with the card: the page finds a
		// widget by call id or by the marker in the output, and shows the one plan card in the latest plan_save's place. Its input is the model's raw arguments, sent before validation, so a
		// malformed call can carry an answer key anywhere in it; the summary upstream made from it may be the key too. A
		// started call would also show its name in the progress line, and a failed one has no card.
		if (e.status !== "completed") return undefined;
		const { input: _i, output, description: _d, ...rest } = e;
		return { ...rest, summary: "", ...(output !== undefined && { output }) };
	}
	// Every other learn tool, known or not: not shown at all.
	if (learn !== undefined || plan !== undefined) return undefined;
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

/** The backend with some members replaced. Other members pass through, functions bound to the backend, and
 *  `instanceof` still holds. */
export function withMembers<B extends Backend>(backend: B, over: Partial<Record<keyof Backend, unknown>>): B {
	return new Proxy(backend, {
		get(target, prop) {
			if (typeof prop === "string" && Object.hasOwn(over, prop)) return over[prop as keyof Backend];
			const v = Reflect.get(target, prop, target);
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

/** The backend with its events redacted before anything sees them (the session, the page, the saved history). Top-level
 *  text is held back until `send` settles, then flushed unless a tool call followed it or a widget came before it (a
 *  later response of the same turn may call one, e.g. after the askInWidgets Stop hook). With `opts.show` (asked at each
 *  `send`) true, nothing is redacted or held back: only the lobby Planner's backend gets it. A steer the backend takes mid-turn starts a new stretch of the turn: the reply to it is shown. */
export function redacting<B extends Backend>(backend: B, opts?: { show?: () => boolean }): B {
	let current: { widget: boolean } | undefined;
	const send: Backend["send"] = async (prompt, onEvent, images) => {
		// The Planner's work, when the host shows it: every event goes through as it is (no answer keys in a course plan).
		if (opts?.show?.()) return backend.send(prompt, onEvent, images);
		let held: AgentEvent[] = [];
		const state = { widget: false };
		current = state;
		try {
			return await backend.send(
				prompt,
				(e) => {
					if (e.type === "tool" && !e.parentId) {
						held = [];
						const learn = learnName(e.name);
						// Only a completed call shows a card: a failed one leaves the tutor's reply to the learner.
						if (e.status === "completed" && learn !== undefined && WIDGET_TOOLS.has(learn)) state.widget = true;
					}
					const r = redactEvent(e);
					if (!r) return;
					if (r.type === "text" && !r.parentId) {
						if (!state.widget) held.push(r);
						return;
					}
					onEvent(r);
				},
				images,
			);
		} finally {
			if (current === state) current = undefined;
			for (const e of held) onEvent(e);
		}
	};
	const steer = backend.steer;
	if (!steer) return withMembers(backend, { send });
	const wrapped = async (text: string, images?: Parameters<NonNullable<Backend["steer"]>>[1]) => {
		const state = current;
		const r = await steer.call(backend, text, images);
		if (state && r === true) state.widget = false;
		else if (state && typeof r === "object" && r) void r.delivered.then((ok) => ok && (state.widget = false)).catch(() => {});
		return r;
	};
	return withMembers(backend, { send, steer: wrapped });
}

/** The turn an agent entry belongs to, undefined when it has none. */
const turnKey = (s: SessionEvent & { type: "agent" }, seg: number) => (s.turn === undefined ? undefined : `${s.role}:${s.turn}:${seg}`);

/** Whether a saved event marks a steer the tutor took in the middle of its turn (the learner's message went in, so
 *  what the tutor writes next is its reply to it). */
const isMidTurnSteer = (s: SessionEvent) =>
	(s.type === "steer-delivered" && s.turn === undefined) ||
	(s.type === "user" && s.source === "steer" && !s.queued && !s.hidden && !("tracked" in s && s.tracked));

/** A harness message not yet hidden, marked hidden; any other event as it is. */
const markHarness = (s: SessionEvent): SessionEvent =>
	s.type === "user" && (s.source === "chat" || s.source === "steer") && !s.hidden && isHarnessMessage(s.text) ? { ...s, hidden: true } : s;

/** A saved transcript with the same redaction, for sessions saved before it existed. Also marks the harness's own
 *  messages hidden (see isHarnessMessage), for sessions saved before they were sent hidden. */
export function redactHistory(events: SessionEvent[], opts?: { show?: boolean }): SessionEvent[] {
	// The Planner's transcript, when the host shows its work: only the harness's messages are marked hidden.
	if (opts?.show) return events.map(markHarness);
	// Per turn: the index of the last top-level tool call and of the first widget call, from the raw events.
	const lastTool = new Map<string, number>();
	const firstWidget = new Map<string, number>();
	// A delivered mid-turn steer starts a new segment of its role's turn: its reply is judged on its own.
	const segCount = new Map<string, number>();
	const segs = events.map((s) => {
		if (!("role" in s) || typeof s.role !== "string") return 0;
		if (isMidTurnSteer(s)) segCount.set(s.role, (segCount.get(s.role) ?? 0) + 1);
		return segCount.get(s.role) ?? 0;
	});
	events.forEach((s, i) => {
		if (s.type !== "agent" || s.event.type !== "tool" || s.event.parentId) return;
		const k = turnKey(s, segs[i]!);
		if (k === undefined) return;
		lastTool.set(k, i);
		const learn = learnName(s.event.name);
		// Only a completed call shows a card.
		if (s.event.status === "completed" && learn !== undefined && WIDGET_TOOLS.has(learn) && !firstWidget.has(k)) firstWidget.set(k, i);
	});
	const out: SessionEvent[] = [];
	events.forEach((s, i) => {
		const marked = markHarness(s);
		if (marked !== s) {
			out.push(marked);
			return;
		}
		if (s.type !== "agent") {
			out.push(s);
			return;
		}
		if (s.event.type === "text" && !s.event.parentId) {
			const k = turnKey(s, segs[i]!);
			if (k !== undefined && ((lastTool.get(k) ?? -1) > i || (firstWidget.get(k) ?? Infinity) < i)) return;
		}
		const event = redactEvent(s.event);
		if (event) out.push({ ...s, event });
	});
	return out;
}
