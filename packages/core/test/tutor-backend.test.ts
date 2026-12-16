import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeBackend, FEEDBACK_LIST_TOOL, FEEDBACK_SERVER, FEEDBACK_TOOL, SUGGEST_TOOL } from "@get-ouroboros/ouroboros-core";
import { LearnStore } from "../src/db.ts";
import { FEEDBACK_NOTE, lobbyLearnerPrompt, lobbySidePrompt, plannerPrompt, SIDE_APPEND } from "../src/prompts.ts";
import { createTutorBackend, linkHosts, NO_PERMISSION_PROMPTS, resolveExerciseKnobs, SANDBOX_DENY_READ, scratchDir, tutorBackendOptions, tutorOptions } from "../src/tutor-backend.ts";
import { LEARN_SERVER, learnTool, PLAN_SERVER, PLAN_TOOLS, planTool, SIDE_TOOLS, TUTOR_TOOLS } from "../src/tools.ts";

const dirs: string[] = [];
const stores: LearnStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-backend-")));
	dirs.push(home);
	const store = new LearnStore(home);
	stores.push(store);
	const ws = store.createWorkspace({ name: "Linear algebra", goal: "eigen" });
	return { store, ws, dir: realpathSync(store.dirOf(ws.id)) };
}

const noop: HookCallback = async () => ({});
/** What upstream's ClaudeBackend hands configure for a read-only turn with the feedback tool on, reviewers and
 *  readOnlyBash off (as tutorBackendOptions sets them): no Bash, no Agent, no agents, no gates for them. */
const upstream = (cwd: string): Options => ({
	cwd,
	model: "claude-opus-5-5",
	tools: ["Read", "Grep", "Glob"],
	mcpServers: { [FEEDBACK_SERVER]: { type: "sdk", name: FEEDBACK_SERVER } as never },
	hooks: {
		PreToolUse: [
			{ matcher: FEEDBACK_TOOL, hooks: [noop] },
			{ matcher: FEEDBACK_LIST_TOOL, hooks: [noop] },
			{ matcher: "AskUserQuestion", hooks: [noop] },
		],
		PostToolUse: [{ hooks: [noop] }],
	},
});

const allow = (o: Options) => (o.settings as { permissions: { allow: string[] } }).permissions.allow;
const prompt = (o: Options) => (o.systemPrompt as { append: string }).append;

test("the tutor turn: tools, learn server, allow rules, prompt, isolation", () => {
	const { store, ws, dir } = setup();
	store.addLink(ws.id, { url: "https://docs.example.com/a/b" });
	store.addLink(ws.id, { url: "https://docs.example.com/c", title: "again" });
	store.addLink(ws.id, { url: "https://other.org/x" });
	store.addNote(ws.id, { title: "n", text: "hello" });
	const o = tutorOptions({ store, workspaceId: ws.id, sessionId: "s1" }, upstream(scratchDir(dir)), false);
	expect(o.tools).toEqual(["Read", "Grep", "Glob", "WebFetch", "Bash", "Write", "Edit"]);
	expect(o.agents).toBeUndefined();
	expect(Object.keys(o.mcpServers!).toSorted()).toEqual([FEEDBACK_SERVER, LEARN_SERVER].toSorted());
	expect(o.settingSources).toEqual(["user"]);
	expect(o.strictMcpConfig).toBe(true);
	expect(o.settings).toMatchObject({ disableClaudeAiConnectors: true, includeGitInstructions: false });
	expect(allow(o)).toEqual([...TUTOR_TOOLS.map(learnTool), `Read(/${dir}/**)`]);
	// no WebFetch allow rules (the Bash sandbox would merge them into its network allowlist)
	expect(allow(o).some((r) => r.startsWith("WebFetch"))).toBe(false);
	expect(allow(o)).toContain("mcp__learn__show_exam");
	expect(prompt(o)).toContain("Linear algebra");
	expect(prompt(o)).toContain(FEEDBACK_NOTE);
	expect(o.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
	// thinking is never summarized into the page
	expect(o.thinking).toEqual({ type: "adaptive", display: "omitted" });
	// upstream's other options survive
	expect(o.model).toBe("claude-opus-5-5");
});

const fetchVerdict = async (o: Options, url: unknown) => {
	const hook = o.hooks!.PreToolUse!.find((m) => m.matcher === "WebFetch")!.hooks[0]!;
	const r = (await hook({ hook_event_name: "PreToolUse", tool_name: "WebFetch", tool_input: { url } } as never, undefined, { signal: new AbortController().signal })) as {
		hookSpecificOutput?: { permissionDecision?: string };
	};
	return r.hookSpecificOutput?.permissionDecision;
};

test("WebFetch: a hook allows the workspace's link hosts only; their hosts are denied to the sandbox", async () => {
	const { store, ws, dir } = setup();
	store.addLink(ws.id, { url: "https://docs.example.com/a/b" });
	const o = tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false);
	expect(await fetchVerdict(o, "https://docs.example.com/other/page")).toBe("allow");
	expect(await fetchVerdict(o, "https://evil.example.org/x")).toBeUndefined();
	expect(await fetchVerdict(o, "https://docs.example.com.evil.org/x")).toBeUndefined();
	expect(await fetchVerdict(o, "not a url")).toBeUndefined();
	expect(await fetchVerdict(o, undefined)).toBeUndefined();
	expect(o.sandbox!.network!.deniedDomains).toEqual(["docs.example.com"]);
	expect(o.sandbox!.network!.allowedDomains).toEqual([]);
	// a link added after the options were built applies to the next fetch
	store.addLink(ws.id, { url: "https://later.example.net/p" });
	expect(await fetchVerdict(o, "https://later.example.net/q")).toBe("allow");
	// a side chat has no WebFetch at all
	expect(tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), true).hooks!.PreToolUse!.some((m) => m.matcher === "WebFetch")).toBe(false);
});

test("links added later apply on the next query", () => {
	const { store, ws, dir } = setup();
	expect(allow(tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false)).some((r) => r.startsWith("WebFetch"))).toBe(false);
	store.addLink(ws.id, { url: "https://later.example.net/p" });
	expect(linkHosts(store, ws.id)).toEqual(["later.example.net"]);
	expect(tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false).sandbox!.network!.deniedDomains).toEqual(["later.example.net"]);
});

const asksTerminal = () => true;

test("resolveExerciseKnobs: code, vm and the host terminal each have their own meaning", () => {
	expect(resolveExerciseKnobs({})).toEqual({ code: "sandbox", vm: false, hostTerminal: true });
	expect(resolveExerciseKnobs({ code: "open", vm: false, terminal: false })).toEqual({ code: "open", vm: false, hostTerminal: false });
	// code off: no host terminal whatever is asked, but vm stays as asked (default off)
	expect(resolveExerciseKnobs({ code: "off", terminal: true })).toEqual({ code: "off", vm: false, hostTerminal: false });
	expect(resolveExerciseKnobs({ code: "off", vm: true })).toEqual({ code: "off", vm: true, hostTerminal: false });
	expect(resolveExerciseKnobs({ code: "off", vm: false })).toEqual({ code: "off", vm: false, hostTerminal: false });
	// a function is kept, not called, and dropped with code off

	expect(resolveExerciseKnobs({ terminal: asksTerminal }).hostTerminal).toBe(asksTerminal);
	expect(resolveExerciseKnobs({ code: "off", terminal: asksTerminal }).hostTerminal).toBe(false);
});

test("code off with vm on: VM exercises only, no Bash, no scratch hooks, no Running code section", () => {
	const { store, ws, dir } = setup();
	const o = tutorOptions({ store, workspaceId: ws.id, code: "off", vm: true }, upstream(scratchDir(dir)), false);
	expect(o.tools).not.toContain("Bash");
	expect(o.sandbox).toBeUndefined();
	const p = prompt(o);
	expect(p).toContain("# Terminal exercises");
	expect(p).toContain("Host terminal exercises are off in this session");
	expect(p).not.toContain("# Running code");
	expect(p).toContain("You cannot edit files or run commands");
	// a host-terminal function is never asked with code off
	const asked = tutorOptions({ store, workspaceId: ws.id, code: "off", vm: true, hostTerminal: () => { throw new Error("asked"); } }, upstream(scratchDir(dir)), false);
	expect(prompt(asked)).not.toContain("**host**");
	// side chats never get exercise tools, so no vm terminal section either
	expect(prompt(tutorOptions({ store, workspaceId: ws.id, vm: true }, upstream(scratchDir(dir)), true))).not.toContain("# Terminal exercises");
});

test("the prompt offers host terminal exercises unless code is off, and VM ones follow vm", () => {
	const { store, ws, dir } = setup();
	expect(prompt(tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false))).toContain("# Terminal exercises");
	expect(prompt(tutorOptions({ store, workspaceId: ws.id, code: "open" }, upstream(scratchDir(dir)), false))).toContain("# Terminal exercises");
	const off = prompt(tutorOptions({ store, workspaceId: ws.id, code: "off", vm: false }, upstream(scratchDir(dir)), false));
	expect(off).not.toContain("# Terminal exercises");
	expect(off).toContain("Terminal exercises are off");
});

test("upstream's hooks stay, metalearn's are appended", () => {
	const { store, ws, dir } = setup();
	const o = tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false);
	const pre = o.hooks!.PreToolUse!;
	expect(pre.map((m) => m.matcher)).toEqual([FEEDBACK_TOOL, FEEDBACK_LIST_TOOL, "AskUserQuestion", "Write|Edit", "WebFetch"]);
	expect(tutorOptions({ store, workspaceId: ws.id, code: "off" }, upstream(scratchDir(dir)), false).hooks!.PreToolUse!.map((m) => m.matcher)).toEqual([FEEDBACK_TOOL, FEEDBACK_LIST_TOOL, "AskUserQuestion", "WebFetch"]);
	expect(o.hooks!.PostToolUse).toHaveLength(1);
});

test("the feedback list note follows only when list_feedback is on; no feedback tool, no note", () => {
	const { store, ws, dir } = setup();
	const up = upstream(scratchDir(dir));
	expect(prompt(tutorOptions({ store, workspaceId: ws.id }, up, false))).toContain("list_feedback");
	const without: Options = { ...up, mcpServers: {}, hooks: { PreToolUse: [] } };
	expect(prompt(tutorOptions({ store, workspaceId: ws.id }, without, false))).not.toContain(FEEDBACK_NOTE);
	const noList: Options = { ...up, hooks: { PreToolUse: up.hooks!.PreToolUse!.filter((m) => m.matcher !== FEEDBACK_LIST_TOOL) } };
	expect(prompt(tutorOptions({ store, workspaceId: ws.id }, noList, false))).not.toContain("list_feedback");
	expect(o(without).hooks!.PreToolUse!.map((m) => m.matcher)).toEqual(["Write|Edit", "WebFetch"]);
	function o(x: Options) {
		return tutorOptions({ store, workspaceId: ws.id }, x, false);
	}
});

test("a side chat: read tools, the read-only learn tools, no WebFetch, no subagents", () => {
	const { store, ws, dir } = setup();
	store.addLink(ws.id, { url: "https://docs.example.com/a" });
	const o = tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), true);
	expect(o.tools).toEqual(["Read", "Grep", "Glob"]);
	expect(o.agents).toBeUndefined();
	expect(allow(o)).toEqual([...SIDE_TOOLS.map(learnTool), `Read(/${dir}/**)`]);
	expect(o.systemPrompt).toMatchObject({ append: SIDE_APPEND, snapshot: false });
	expect(LEARN_SERVER in o.mcpServers!).toBe(true);
	expect(o.thinking).toEqual({ type: "adaptive", display: "omitted" });
});

test("the lobby's side chat gets no tools, no servers and its own prompt", () => {
	const { store } = setup();
	const o = tutorOptions({ store, sessionId: "lobby-1" }, upstream(store.workspacesRoot), true);
	expect(o.tools).toEqual([]);
	expect(LEARN_SERVER in o.mcpServers!).toBe(false);
	expect(PLAN_SERVER in o.mcpServers!).toBe(false);
	expect(allow(o)).toEqual([]);
	expect(prompt(o)).toContain(lobbySidePrompt());
	expect(o.agents).toBeUndefined();
});

test("the lobby: the Planner gets the plan tools, Read/Grep/Glob on the draft folder only and the planner prompt", () => {
	const { store } = setup();
	const o = tutorOptions({ store, sessionId: "lobby-1" }, upstream(store.workspacesRoot), false);
	expect(o.tools).toEqual(["Read", "Grep", "Glob"]);
	expect(Object.keys(o.mcpServers!).toSorted()).toEqual([FEEDBACK_SERVER, PLAN_SERVER].toSorted());
	expect(LEARN_SERVER in o.mcpServers!).toBe(false);
	const d = store.draftDir("lobby-1");
	expect(allow(o)).toEqual([...PLAN_TOOLS.map(planTool), `Read(/${d}/**)`]);
	expect(existsSync(d)).toBe(false);
	expect(planTool("plan_save")).toBe("mcp__plan__plan_save");
	expect(prompt(o)).toContain(plannerPrompt());
	expect(prompt(o)).toContain(FEEDBACK_NOTE);
	expect(o.sandbox).toBeUndefined();
	expect(o.agents).toBeUndefined();
	expect(o.settingSources).toEqual(["user"]);
});

test("configure: an idle query gets the isolation only; the backend is upstream's", () => {
	const { store, ws, dir } = setup();
	const opts = tutorBackendOptions({ role: "tutor", cwd: scratchDir(dir), model: "m", store, workspaceId: ws.id });
	expect(opts.readOnly).toBe(true);
	expect(opts.readOnlySandbox).toBe(false);
	expect(opts.taskNote).toBe(false);
	expect(opts.preToolText).toBe("narration");
	expect(tutorBackendOptions({ role: "tutor", cwd: dir, model: "m", store, preToolText: "text" } as never).preToolText).toBe("narration");
	const idle = opts.configure!({ cwd: dir }, { idle: true, side: false });
	expect(idle.settingSources).toEqual(["user"]);
	expect(idle.mcpServers).toBeUndefined();
	expect(idle.tools).toBeUndefined();
	const turn = opts.configure!(upstream(scratchDir(dir)), { idle: false, side: false });
	expect(turn.tools).toContain("WebFetch");
	expect(opts.reviewers).toBe(false);
	expect(opts.readOnlyBash).toBe(false);
	expect(createTutorBackend({ role: "tutor", cwd: dir, model: "m", readOnly: true, store } as never)).toBeInstanceOf(ClaudeBackend);
});

test("no research mode: the page never offers /research and a saved research flag is ignored", () => {
	const { store, ws, dir } = setup();
	const backend = createTutorBackend({ role: "tutor", cwd: scratchDir(dir), model: "m", store, workspaceId: ws.id, research: true });
	expect(backend.setResearch).toBeUndefined();
});

class Probe extends ClaudeBackend {
	options(): Options {
		return this.buildOptions(new AbortController());
	}
}

test("end to end: upstream's buildOptions brings no suggest or questions tool, no Bash or reviewer agent, no gates for them", () => {
	const { store, ws, dir } = setup();
	const probe = (side: boolean) =>
		new Probe(
			tutorBackendOptions({
				role: "tutor",
				cwd: scratchDir(dir),
				model: "claude-opus-5-5",
				store,
				workspaceId: ws.id,
				side,
				onFeedback: async () => ({ id: "f" }) as never,
			}),
		).options();
	for (const side of [false, true]) {
		const o = probe(side);
		// Exactly metalearn's servers: no "questions" or "chat": Session's features
		// (questions, suggestions off) keep upstream from passing outstandingQuestions and suggestSessions.
		expect(Object.keys(o.mcpServers ?? {}).toSorted()).toEqual([FEEDBACK_SERVER, LEARN_SERVER].toSorted());
		const matchers = (o.hooks?.PreToolUse ?? []).map((m) => m.matcher);
		expect(matchers.filter((m) => m?.startsWith("mcp__") && !m.startsWith(`mcp__${FEEDBACK_SERVER}__`) && !m.startsWith(`mcp__${LEARN_SERVER}__`))).toEqual([]);
		expect(matchers).not.toContain(SUGGEST_TOOL);
		// upstream's Bash gate and reviewer gate are never there; metalearn's own hooks are fine
		expect(matchers).not.toContain("Bash");
		expect(matchers).not.toContain("^(Agent|Task)$");
		expect(o.agents).toBeUndefined();
		expect(o.tools).not.toContain("Agent");
		expect(prompt(o)).not.toContain("suggest_new_session");
	}
	// the tutor's Bash comes from tutorOptions, not from upstream
	expect(probe(false).tools).toContain("Bash");
});

const hookFor = (o: Options) => o.hooks!.PreToolUse!.find((m) => m.matcher === "Write|Edit")!.hooks[0]!;
const verdict = async (o: Options, file: unknown, cwd: string) => {
	const r = (await hookFor(o)({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: file }, cwd } as never, undefined, { signal: new AbortController().signal })) as {
		hookSpecificOutput?: { permissionDecision?: string };
	};
	return r.hookSpecificOutput?.permissionDecision;
};

test("run code (default): scratch folder, sandbox block, tools", () => {
	const { store, ws, dir } = setup();
	const o = tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false);
	const scratch = scratchDir(dir);
	expect(existsSync(scratch)).toBe(true);
	expect(o.tools).toEqual(expect.arrayContaining(["Bash", "Write", "Edit"]));
	expect(o.sandbox).toEqual({
		enabled: true,
		failIfUnavailable: true,
		allowUnsandboxedCommands: false,
		autoAllowBashIfSandboxed: false,
		network: { allowedDomains: [], deniedDomains: [], strictAllowlist: true },
		filesystem: { allowWrite: [scratch], denyWrite: [`${dir}/references`], denyRead: SANDBOX_DENY_READ },
	});
	expect(allow(o).some((r) => r.startsWith("Bash"))).toBe(false);
	expect(allow(o)).toContain(`Read(/${dir}/**)`);
	expect(prompt(o)).toContain(scratch);
	expect(prompt(o)).not.toContain("you cannot edit files");
});

test("the Write/Edit hook: inside scratch yes; outside, references, relative escapes and symlinks no", async () => {
	const { store, ws, dir } = setup();
	const o = tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false);
	const scratch = scratchDir(dir);
	expect(await verdict(o, join(scratch, "a.py"), dir)).toBeUndefined();
	expect(await verdict(o, join(scratch, "sub", "new", "a.py"), dir)).toBeUndefined();
	expect(await verdict(o, "a.py", scratch)).toBeUndefined();
	expect(await verdict(o, join(dir, "references", "x.md"), dir)).toBe("deny");
	expect(await verdict(o, join(dir, "x.md"), dir)).toBe("deny");
	expect(await verdict(o, "../x.md", scratch)).toBe("deny");
	expect(await verdict(o, join(scratch, "..", "x.md"), dir)).toBe("deny");
	expect(await verdict(o, undefined, dir)).toBe("deny");
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-out-")));
	dirs.push(outside);
	symlinkSync(outside, join(scratch, "link"));
	expect(await verdict(o, join(scratch, "link", "evil.txt"), dir)).toBe("deny");
	mkdirSync(join(dir, "references", "d"), { recursive: true });
	symlinkSync(join(dir, "references"), join(scratch, "refs"));
	expect(await verdict(o, join(scratch, "refs", "d", "n.txt"), dir)).toBe("deny");
});

test("the Write/Edit hook: dangling symlinks, symlinked homes and loops", async () => {
	const { store, ws, dir } = setup();
	const o = tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false);
	const scratch = scratchDir(dir);
	// a dangling link out of scratch to a not-yet-existing reference
	symlinkSync("../references/x.md", join(scratch, "out.md"));
	expect(await verdict(o, join(scratch, "out.md"), dir)).toBe("deny");
	symlinkSync(join(dir, "references", "y.md"), join(scratch, "abs.md"));
	expect(await verdict(o, join(scratch, "abs.md"), dir)).toBe("deny");
	// ".." after a link applies to the link's real target
	symlinkSync(join(dir, "references"), join(scratch, "r"));
	expect(await verdict(o, `${scratch}/r/../x.md`, dir)).toBe("deny");
	// a link that stays inside scratch is fine
	symlinkSync("sub", join(scratch, "inner"));
	expect(await verdict(o, join(scratch, "inner", "a.py"), dir)).toBeUndefined();
	// a loop fails closed
	symlinkSync("loop-b", join(scratch, "loop-a"));
	symlinkSync("loop-a", join(scratch, "loop-b"));
	expect(await verdict(o, join(scratch, "loop-a"), dir)).toBe("deny");
});

test("the Write/Edit hook: a home under a symlinked path still allows scratch writes", async () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-link-")));
	dirs.push(base);
	mkdirSync(join(base, "real"));
	symlinkSync("real", join(base, "link"));
	const store = new LearnStore(join(base, "link", "home"));
	stores.push(store);
	const ws = store.createWorkspace({ name: "W" });
	const dir = store.dirOf(ws.id);
	expect(dir.startsWith(join(base, "link"))).toBe(true);
	const o = tutorOptions({ store, workspaceId: ws.id }, upstream(scratchDir(dir)), false);
	expect(await verdict(o, join(dir, "scratch", "a.py"), dir)).toBeUndefined();
	expect(await verdict(o, join(dir, "references", "a.md"), dir)).toBe("deny");
});

test("--no-sandbox: Bash, Write and Edit and the hook, but no sandbox block", () => {
	const { store, ws, dir } = setup();
	const o = tutorOptions({ store, workspaceId: ws.id, code: "open" }, upstream(scratchDir(dir)), false);
	expect(o.tools).toEqual(expect.arrayContaining(["Bash", "Write", "Edit"]));
	expect(o.sandbox).toBeUndefined();
	expect(hookFor(o)).toBeDefined();
	expect(existsSync(scratchDir(dir))).toBe(true);
	expect(prompt(o)).toContain(scratchDir(dir));
});

test("--no-run-code: no write hook, no sandbox, says it cannot run code", () => {
	const { store, ws, dir } = setup();
	const o = tutorOptions({ store, workspaceId: ws.id, code: "off" }, upstream(scratchDir(dir)), false);
	expect(o.tools).toEqual(["Read", "Grep", "Glob", "WebFetch"]);
	expect(o.sandbox).toBeUndefined();
	expect(o.cwd).toBe(scratchDir(dir));
	expect(prompt(o)).toContain("cannot edit files or run commands");
});

test("side chat and lobby get no code tools, sandbox or scratch even when code is on", () => {
	const { store, ws, dir } = setup();
	const side = tutorOptions({ store, workspaceId: ws.id, code: "sandbox" }, upstream(scratchDir(dir)), true);
	expect(side.tools).toEqual(["Read", "Grep", "Glob"]);
	expect(side.sandbox).toBeUndefined();
	expect(side.hooks!.PreToolUse!.some((m) => m.matcher === "Write|Edit")).toBe(false);
	expect(existsSync(scratchDir(dir))).toBe(false);
	const lobby = tutorOptions({ store, sessionId: "lobby-1" }, upstream(store.workspacesRoot), false);
	expect(lobby.tools).toEqual(["Read", "Grep", "Glob"]);
	expect(lobby.sandbox).toBeUndefined();
});

test("the tutor turn gets the question Stop hook after upstream's; a side chat and the lobby do not", () => {
	const { store, ws, dir } = setup();
	const up = upstream(scratchDir(dir));
	up.hooks = { ...up.hooks, Stop: [{ hooks: [noop] }] };
	const tutor = tutorOptions({ store, workspaceId: ws.id }, up, false);
	expect(tutor.hooks!.Stop).toHaveLength(2);
	expect(tutor.hooks!.Stop![0]!.hooks[0]).toBe(noop);
	expect(typeof tutor.hooks!.Stop![1]!.hooks[0]).toBe("function");
	expect(tutorOptions({ store, workspaceId: ws.id }, up, true).hooks!.Stop).toHaveLength(1);
	expect(tutorOptions({ store, sessionId: "lobby-1" }, up, false).hooks!.Stop).toHaveLength(1);
});

const readVerdict = async (o: Options, tool: string, input: Record<string, unknown>, cwd: string) => {
	const hook = o.hooks!.PreToolUse!.find((m) => m.matcher === "Read|Grep|Glob")!.hooks[0]!;
	const r = (await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, cwd } as never, undefined, { signal: new AbortController().signal })) as {
		hookSpecificOutput?: { permissionDecision?: string };
	};
	return r.hookSpecificOutput?.permissionDecision;
};

test("the Planner's read hook: only the draft folder; no folder, no reads, and none is created", async () => {
	const { store } = setup();
	const o = tutorOptions({ store, sessionId: "lobby-1" }, upstream(store.workspacesRoot), false);
	const drafts = store.draftDir("lobby-1");
	expect(existsSync(drafts)).toBe(false);
	expect(await readVerdict(o, "Read", { file_path: join(drafts, "a.md") }, store.workspacesRoot)).toBe("deny");
	expect(await readVerdict(o, "Glob", { path: drafts }, store.workspacesRoot)).toBe("deny");
	expect(existsSync(drafts)).toBe(false);

	store.addDraftFile("lobby-1", { name: "a.md", data: new TextEncoder().encode("x") });
	expect(await readVerdict(o, "Read", { file_path: join(drafts, "a.md") }, store.workspacesRoot)).toBe("allow");
	expect(await readVerdict(o, "Read", { file_path: "a.md" }, drafts)).toBe("allow");
	expect(await readVerdict(o, "Grep", { path: drafts, pattern: "x" }, store.workspacesRoot)).toBe("allow");
	expect(await readVerdict(o, "Glob", { path: drafts, pattern: "*" }, store.workspacesRoot)).toBe("allow");
	expect(await readVerdict(o, "Grep", { pattern: "x" }, drafts)).toBe("deny");
	// A Glob pattern is resolved against its path, so one that is absolute or climbs out is refused.
	for (const pattern of ["../../workspaces/**", "/etc/*", "~/.ssh/*", "sub/../../x", ""]) expect(await readVerdict(o, "Glob", { path: drafts, pattern }, drafts)).toBe("deny");
	expect(await readVerdict(o, "Glob", { pattern: "*" }, drafts)).toBe("deny");
	expect(await readVerdict(o, "Read", {}, drafts)).toBe("deny");
	expect(await readVerdict(o, "Read", { file_path: join(store.workspacesRoot, "x.md") }, drafts)).toBe("deny");
	expect(await readVerdict(o, "Read", { file_path: "../x.md" }, drafts)).toBe("deny");
	expect(await readVerdict(o, "Glob", { path: store.workspacesRoot }, drafts)).toBe("deny");
	expect(await readVerdict(o, "Grep", { path: join(drafts, "..", ".."), pattern: "x" }, drafts)).toBe("deny");
});

test("configure: env is merged over process.env (and the options' own), for idle queries too", () => {
	const { store, dir } = setup();
	process.env.ML_TEST_KEEP = "kept";
	process.env.ML_TEST_OVER = "old";
	try {
		let extra: Record<string, string> | undefined = { ML_TEST_OVER: "new", ANTHROPIC_BASE_URL: "http://meter" };
		const opts = tutorBackendOptions({ role: "tutor", cwd: dir, model: "m", store, env: () => extra });
		for (const idle of [true, false]) {
			const out = opts.configure!({ cwd: dir, env: { OWN: "1", ML_TEST_OVER: "own", GONE: undefined } }, { idle, side: false });
			expect(out.env).toMatchObject({ ML_TEST_KEEP: "kept", ML_TEST_OVER: "new", ANTHROPIC_BASE_URL: "http://meter", OWN: "1" });
			expect("GONE" in out.env!).toBe(false);
		}
		extra = { ANTHROPIC_BASE_URL: "http://other" };
		expect(opts.configure!({ cwd: dir }, { idle: true, side: false }).env!.ANTHROPIC_BASE_URL).toBe("http://other");
		const plain = tutorBackendOptions({ role: "tutor", cwd: dir, model: "m", store, env: { A: "b" } });
		expect(plain.configure!({ cwd: dir }, { idle: true, side: true }).env).toMatchObject({ A: "b", ML_TEST_KEEP: "kept" });
	} finally {
		delete process.env.ML_TEST_KEEP;
		delete process.env.ML_TEST_OVER;
	}
});

test("configure: hostTerminal is read at every query and the prompt follows it", () => {
	const { store, dir } = setup();
	let host = true;
	for (const vm of [true, false]) {
		const opts = tutorBackendOptions({ role: "tutor", cwd: dir, model: "m", store, workspaceId: store.listWorkspaces()[0]!.id, vm, hostTerminal: () => host });
		const q = () => opts.configure!({ cwd: dir }, { idle: false, side: false });
		host = true;
		expect(prompt(q())).toContain("# Terminal exercises");
		expect(prompt(q())).toContain(vm ? "**host**" : "REAL and NOT sandboxed");
		host = false;
		const p = prompt(q());
		if (vm) {
			expect(p).toContain("# Terminal exercises");
			expect(p).not.toContain("**host**");
			expect(p).toContain("Host terminal exercises are off in this session");
		} else {
			expect(p).not.toContain("# Terminal exercises");
			expect(p).toContain("Terminal exercises are off in this session");
		}
		host = true;
		expect(prompt(q())).toContain("# Terminal exercises");
	}
});

test("configure: a forced model and effort win at real queries only, and are read each time", () => {
	const { store, dir } = setup();
	let forced: { model?: string; effort?: "low" | "high" } | undefined = { model: "claude:forced-1", effort: "low" };
	const opts = tutorBackendOptions({ role: "tutor", cwd: dir, model: "m", store, forced: () => forced });
	const q = (idle: boolean) => opts.configure!({ cwd: dir, model: "own", effort: "high" }, { idle, side: false });
	expect(q(false)).toMatchObject({ model: "forced-1", effort: "low" });
	expect(q(true)).toMatchObject({ model: "own", effort: "high" });
	forced = { model: "bare-2" };
	expect(q(false)).toMatchObject({ model: "bare-2", effort: "high" });
	forced = undefined;
	expect(q(false)).toMatchObject({ model: "own", effort: "high" });
	// an agy model is not a Claude model: ignored
	forced = { model: "agy:x" };
	expect(q(false).model).toBe("own");
});

test("configure: without env or forced, nothing changes", () => {
	const { store, dir } = setup();
	const opts = tutorBackendOptions({ role: "tutor", cwd: dir, model: "m", store });
	const out = opts.configure!({ cwd: dir, model: "own", effort: "high" }, { idle: false, side: false });
	expect(out).toMatchObject({ model: "own", effort: "high" });
	expect(out.env).toBeUndefined();
});

// --- host options ---

const base = (store: LearnStore, extra: object = {}) => ({ role: "tutor", cwd: store.workspacesRoot, model: "m", store, ...extra }) as never;

test("userSettings: false leaves settingSources empty for turns, side chats and idle queries", () => {
	const { store, ws, dir } = setup();
	const opts = tutorBackendOptions(base(store, { workspaceId: ws.id, userSettings: false }));
	expect(opts.configure!({ cwd: dir }, { idle: true, side: false }).settingSources).toEqual([]);
	expect(opts.configure!(upstream(scratchDir(dir)), { idle: false, side: false }).settingSources).toEqual([]);
	expect(opts.configure!(upstream(scratchDir(dir)), { idle: false, side: true }).settingSources).toEqual([]);
	const lobby = tutorBackendOptions(base(store, { sessionId: "l1", userSettings: false }));
	expect(lobby.configure!(upstream(store.workspacesRoot), { idle: false, side: false }).settingSources).toEqual([]);
	const on = tutorBackendOptions(base(store, { workspaceId: ws.id }));
	expect(on.configure!({ cwd: dir }, { idle: true, side: false }).settingSources).toEqual(["user"]);
});

test("permissionPrompts: false makes askPermission deny with a message, never asking the page", async () => {
	const { store, ws } = setup();
	const on = tutorBackendOptions(base(store, { workspaceId: ws.id, askPermission: async () => true }));
	expect(await on.askPermission!({} as never)).toBe(true);
	const ask: string[] = [];
	const opts = tutorBackendOptions(base(store, { workspaceId: ws.id, permissionPrompts: false, askPermission: async () => (ask.push("asked"), true) }));
	expect(await opts.askPermission!({} as never)).toEqual({ allow: false, message: NO_PERMISSION_PROMPTS });
	expect(ask).toEqual([]);
	expect(NO_PERMISSION_PROMPTS).toContain("not allowed");
	const lobby = tutorBackendOptions(base(store, { sessionId: "l1", permissionPrompts: false }));
	expect(await lobby.askPermission!({} as never)).toEqual({ allow: false, message: NO_PERMISSION_PROMPTS });
});

test("canAuthor false: the lobby gets no tools, no plan server and no draft reading, and the learner prompt", () => {
	const { store } = setup();
	let author = false;
	const o = tutorOptions({ store, sessionId: "lobby-1", canAuthor: () => author }, upstream(store.workspacesRoot), false);
	expect(o.tools).toEqual([]);
	expect(Object.keys(o.mcpServers ?? {})).toEqual([FEEDBACK_SERVER]);
	expect(PLAN_SERVER in (o.mcpServers ?? {})).toBe(false);
	expect(allow(o)).toEqual([]);
	expect(JSON.stringify(o.hooks)).not.toContain("Read|Grep|Glob");
	expect(prompt(o)).toContain(lobbyLearnerPrompt());
	expect(prompt(o)).toContain(FEEDBACK_NOTE);
	expect(prompt(o)).not.toContain(plannerPrompt());
	// read at each query: once allowed, the Planner is back
	author = true;
	expect(tutorOptions({ store, sessionId: "lobby-1", canAuthor: () => author }, upstream(store.workspacesRoot), false).tools).toEqual(["Read", "Grep", "Glob"]);
	// a workspace is unaffected
	const w = store.createWorkspace({ name: "x" });
	expect(tutorOptions({ store, workspaceId: w.id, sessionId: "s", canAuthor: () => false }, upstream(scratchDir(store.dirOf(w.id))), false).tools).toContain("WebFetch");
});

test("showWork summarizes the Planner's thinking only: not a workspace tutor's, a side chat's or a chat that can't author", () => {
	const { store, ws, dir } = setup();
	const showWork = () => true;
	const think = (o: Options) => (o.thinking as { display: string }).display;
	expect(think(tutorOptions({ store, sessionId: "l", showWork }, upstream(store.workspacesRoot), false))).toBe("summarized");
	expect(think(tutorOptions({ store, sessionId: "l" }, upstream(store.workspacesRoot), false))).toBe("omitted");
	expect(think(tutorOptions({ store, sessionId: "l", showWork: () => false }, upstream(store.workspacesRoot), false))).toBe("omitted");
	expect(think(tutorOptions({ store, sessionId: "l", showWork }, upstream(store.workspacesRoot), true))).toBe("omitted");
	expect(think(tutorOptions({ store, sessionId: "l", showWork, canAuthor: () => false }, upstream(store.workspacesRoot), false))).toBe("omitted");
	expect(think(tutorOptions({ store, workspaceId: ws.id, sessionId: "s", showWork }, upstream(scratchDir(dir)), false))).toBe("omitted");
	expect(think(tutorOptions({ store, workspaceId: ws.id, sessionId: "s", showWork }, upstream(scratchDir(dir)), true))).toBe("omitted");
});
