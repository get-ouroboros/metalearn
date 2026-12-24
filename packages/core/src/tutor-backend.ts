// The tutor (and its /btw side chat) on upstream's ClaudeBackend. Streaming, steering, interrupts, usage and context
// reporting are all upstream's; this file only adjusts the query() options, through ClaudeBackendOptions.configure.

import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import type { HookCallback, McpSdkServerConfigWithInstance, Options } from "@anthropic-ai/claude-agent-sdk";
import { AcpBackend, type AcpBackendOptions } from "@get-ouroboros/ouroboros-acp";
import { ClaudeBackend, type ClaudeBackendOptions, FEEDBACK_LIST_NOTE, FEEDBACK_LIST_TOOL, FEEDBACK_SERVER, parseModelSpec } from "@get-ouroboros/ouroboros-core";
import type { Backend, BackendOptions, Effort } from "@get-ouroboros/ouroboros-protocol";
import type { AgyToolBridge } from "./agy-tools.ts";
import { TASK_WAIT_MS } from "./defaults.ts";
import { FEEDBACK_NOTE, lobbyLearnerPrompt, lobbySidePrompt, plannerPrompt, SIDE_APPEND, tutorPrompt } from "./prompts.ts";
import { askInWidgets } from "./question-guard.ts";
import { withMembers } from "./redact.ts";
import { createLearnServer, createPlanServer, LEARN_SERVER, learnTool, type LearnToolName, PLAN_SERVER, PLAN_TOOLS, planTool, SIDE_TOOLS, TUTOR_TOOLS } from "./tools.ts";
import { type CodeMode, type ExerciseSettings, type LearnStoreApi, SCRATCH_DIR } from "@get-ouroboros/metalearn-protocol";

/** The tutor's built-in tools: read the references, fetch the links. No subagents, no questions; a shell and edits only
 *  through RUN_BUILTIN_TOOLS. */
export const TUTOR_BUILTIN_TOOLS = ["Read", "Grep", "Glob", "WebFetch"];
/** What the tutor adds when it may run code: a shell, and file writes (confined to the scratch folder by a hook). */
export const RUN_BUILTIN_TOOLS = ["Bash", "Write", "Edit"];
/** A side chat's built-in tools. */
export const SIDE_BUILTIN_TOOLS = ["Read", "Grep", "Glob"];
/** The lobby Planner's built-in tools: it reads the files attached to the chat, nothing else. */
export const PLANNER_BUILTIN_TOOLS = ["Read", "Grep", "Glob"];

/** Options every query() of the harness shares (a fresh object per call). The workspace holds the learner's
 *  uploads, which are untrusted data, so nothing in it may configure the agent, and the user's own unrelated
 *  integrations stay out of reach. */
function isolation(userSettings = true) {
	return {
		// User settings only (sign-in helpers, permission rules, the user's own hooks): "project" and "local" would load
		// the workspace's .claude/ settings, hooks, agents, skills and CLAUDE.md files. None when the host turned user
		// settings off (a shared host's account settings and skills must not reach its users' tutors).
		settingSources: userSettings ? ["user"] : [],
		// Only the servers passed in mcpServers: no .mcp.json from the workspace, no user or plugin MCP servers.
		strictMcpConfig: true,
		settings: {
			// claude.ai connectors (mail, documents, trackers) are configured on the account, not in a settings file.
			disableClaudeAiConnectors: true,
			// The tutor never commits; Claude Code's commit and pull request instructions are noise here.
			includeGitInstructions: false,
		},
		...(process.env.METALEARN_DEBUG && { stderr: (data: string) => process.stderr.write(data) }),
	} satisfies Partial<Options>;
}

/** What the tutor's backend needs besides upstream's options. */
export interface TutorBackendConfig {
	/** Whether the Planner's thinking is summarized (so the page can show it), read at each query. Only the lobby Planner's
	 *  turns use it: a workspace tutor's and a side chat's thinking is never produced. */
	showWork?: () => boolean;
	/** The store its tools read and write. */
	store: LearnStoreApi;
	/** The ouroboros session it belongs to, recorded with the widgets it shows. */
	sessionId?: string;
	/** The workspace it tutors; absent for the lobby. The backend's cwd is the workspace's scratch folder, so the
	 *  workspace cannot be derived from it. */
	workspaceId?: string;
	/** The user the session is for (the plans it saves get this owner); absent in single-user use. */
	owner?: string;
	/** Whether the tutor runs code: "sandbox" (default): Bash, Write and Edit, Bash inside the SDK sandbox; "open": the
	 *  same without the sandbox (--no-sandbox); "off": no Bash, Write or Edit (--no-run-code). Only the tutor's own code
	 *  running: VM exercises do not depend on it (see `vm`), host terminal exercises do (see `hostTerminal`). */
	code?: CodeMode;
	/** Whether terminal exercises may run in the learner's browser VM (environment vm), whatever `code` is: they need
	 *  nothing from the tutor's own tools. Default false: the server turns it on where it serves the VM (startMetalearn, the CLI). */
	vm?: boolean;
	/** Added to the environment of every query, idle ones (model list, plan usage) included: for a host that routes the
	 *  tutor's API calls elsewhere (ANTHROPIC_BASE_URL). A function is called at each query, so a change applies from the
	 *  next one. The Agent SDK's `env` replaces the subprocess environment, so these are merged over process.env and any
	 *  env already in the options; undefined values are dropped. */
	env?: Record<string, string> | (() => Record<string, string> | undefined);
	/** A model (`claude:<id>` or a bare id) and effort that win over the session's own at every real (non-idle) query,
	 *  read each time so a change applies from the next turn. For a host whose admins choose them. */
	forced?: () => { model?: string; effort?: Effort } | undefined;
	/** Whether a tool call that needs approval may be put to the learner on the page; default true. False: no permission
	 *  prompt is ever shown, and such a call is denied with a message to the agent (turns and side chats). */
	permissionPrompts?: boolean;
	/** Whether the claude CLI's user settings (and the skills in them) load; default true. False: none do
	 *  (`settingSources: []`), for turns and idle queries alike. */
	userSettings?: boolean;
	/** Whether the session's owner may author courses, read at each query; default: yes. When it returns false the lobby
	 *  chat gets no plan tools and no draft reading (lobbyLearnerPrompt). */
	canAuthor?: () => boolean;
	/** Whether terminal exercises may run on the learner's own computer (environment host), read at each query; default:
	 *  yes, but never with `code` "off" (the tutor prepares the scratch folder with its own tools; the function is not
	 *  asked). With it off the tutor sets only VM exercises (when `vm` is on), or none. */
	hostTerminal?: () => boolean;
}

/** What the agent is told when a tool call is denied because permission prompts are off. */
export const NO_PERMISSION_PROMPTS = "Tool calls that need approval are not allowed here.";

export type { CodeMode };

/** The exercise settings, each with its own meaning:
 *  - `code`: only the tutor's own code running (Bash and friends, the scratch-folder Write/Edit hooks, the sandbox) and
 *    the "Running code" prompt section. Default "sandbox".
 *  - `vm`: terminal exercises in the learner's browser VM (environment vm; setup, verify, vm_features and vm_nodes all run
 *    there). Independent of `code`. Default false, matching learnPage: the server that serves the VM turns it on.
 *  - `terminal`: host terminal exercises (environment host). They need `code` not "off", because the tutor prepares and
 *    inspects the scratch folder with its own tools: with code "off" the result is false and a function is never asked.
 *    Default true. A function is kept as it is, for the caller to ask. */
export function resolveExerciseKnobs<T extends boolean | ((...args: any[]) => boolean)>(o: { code?: CodeMode; vm?: boolean; terminal?: T }): { code: CodeMode; vm: boolean; hostTerminal: T | boolean } {
	const code = o.code ?? "sandbox";
	return { code, vm: !!o.vm, hostTerminal: code === "off" ? false : (o.terminal ?? true) };
}

/** The exercise settings a query of this backend gets now (what tutorOptions builds the prompt from); asks the
 *  `hostTerminal` function. A side chat has no code, vm or terminal. */
export function currentExerciseSettings(o: Pick<TutorBackendConfig, "code" | "vm" | "hostTerminal">, side = false): ExerciseSettings {
	const knobs = resolveExerciseKnobs({ code: side ? "off" : o.code, vm: side ? false : o.vm, terminal: o.hostTerminal });
	const hostTerminal = knobs.hostTerminal === true || (typeof knobs.hostTerminal === "function" && knobs.hostTerminal());
	return knobs.code === "off" ? { code: "off", vm: knobs.vm, hostTerminal: false } : { code: knobs.code, vm: knobs.vm, hostTerminal };
}

/** The bare model id of a forced model: `claude:<id>` or `<id>`; undefined for another kind or an empty one. */
export function forcedModelId(model: string | undefined): string | undefined {
	if (!model?.trim()) return undefined;
	const { kind, model: id } = parseModelSpec(model.trim());
	return kind === "claude" && id ? id : undefined;
}

/** The host's additions to a query's options: env merged (not replaced) and, for a real query, the forced model/effort. */
function hostOptions(options: Options, idle: boolean, env: TutorBackendConfig["env"], forced: TutorBackendConfig["forced"]): Options {
	let out = options;
	const extra = typeof env === "function" ? env() : env;
	if (extra && Object.keys(extra).length) {
		const merged: Record<string, string> = {};
		for (const [k, v] of Object.entries({ ...process.env, ...out.env, ...extra })) if (v !== undefined) merged[k] = v;
		out = { ...out, env: merged };
	}
	if (!idle) {
		const f = forced?.();
		const model = forcedModelId(f?.model);
		if (model) out = { ...out, model };
		if (f?.effort) out = { ...out, effort: f.effort };
	}
	return out;
}

/** Upstream's options (`side`: a /btw side chat, read-only) and ours. */
export interface TutorBackendOptions extends Omit<ClaudeBackendOptions, "readOnly" | "configure" | "taskNote" | "taskWaitMs" | "reviewers" | "readOnlyBash" | "readOnlySandbox" | "preToolText">, TutorBackendConfig {}

/** Upstream's ClaudeBackend options for the tutor (or its side chat): `configure` puts metalearn's tools and isolation
 *  in place. An idle query (model list, plan usage; never a turn) gets the isolation only: it runs in the workspace, so
 *  without it the workspace's settings and hooks would load.
 *  readOnly: should `configure` ever not be applied, upstream gives no edits.
 *  reviewers, readOnlyBash: false leaves out the reviewer agent, the Agent tool, Bash and their hooks, which a read-only
 *  backend would otherwise carry (the tutor has no subagents; its Bash comes from tutorOptions, with the sandbox).
 *  readOnlySandbox: false, since there is no read-only Bash to sandbox (upstream ignores it without readOnlyBash).
 *  preToolText: "narration": prose before a tool call reads as a comment on the previous graded card, so it must not
 *  be shown. The backend holds the text of each API response until it knows whether the response calls a tool, and
 *  emits it as narration (dropped by redactEvent like thinking) if so, else as text, a response at a time. Text that
 *  ends a response and is followed by a tool call in a later one is still caught by redacting (redact.ts).
 *  taskNote: false keeps the note upstream puts in front of prompts, written for coding tasks, off.
 *  Session's `features` (metalearn passes questions, suggestions and research off) keep upstream from giving the backend
 *  outstandingQuestions, suggestSessions or research: they would add the submit_question and suggest_new_session tools and
 *  coding-oriented prompts the replaced system prompt does not mention. readOnly leaves setResearch off anyway. */
export function tutorBackendOptions(opts: TutorBackendOptions): ClaudeBackendOptions {
	const { store, sessionId, workspaceId, code, vm, owner, env, forced, permissionPrompts, userSettings, canAuthor, hostTerminal, showWork, ...upstream } = opts;
	const config: TutorBackendConfig = { store, sessionId, workspaceId, code, vm, owner, userSettings, canAuthor, hostTerminal, showWork };
	const prompts = permissionPrompts !== false;
	return {
		...upstream,
		// Upstream's canUseTool asks askPermission for what its permission mode escalates; a denial with a message means no
		// prompt reaches the page and the agent is told why.
		...(!prompts && { askPermission: async () => ({ allow: false as const, message: NO_PERMISSION_PROMPTS }) }),
		readOnly: true,
		reviewers: false,
		readOnlyBash: false,
		readOnlySandbox: false,
		taskNote: false,
		taskWaitMs: TASK_WAIT_MS,
		preToolText: "narration",
		configure: (options, { idle, side }) => hostOptions(idle ? { ...options, ...isolation(userSettings) } : tutorOptions(config, options, side), idle, env, forced),
	};
}

/** The tutor's (or its side chat's) backend: upstream's ClaudeBackend, configured by tutorBackendOptions. */
export const createTutorBackend = (opts: TutorBackendOptions): ClaudeBackend => new ClaudeBackend(tutorBackendOptions(opts));

/** `Read(//<abs path>/**)`: a leading "//" makes a rule's path filesystem-absolute (a single "/" would be relative to
 *  the settings file). */
export const readRule = (dir: string) => `Read(/${dir}/**)`;

/** The hosts of the workspace's link references, deduplicated. A reference that is not a parseable URL is skipped. */
export function linkHosts(store: LearnStoreApi, workspaceId: string): string[] {
	const hosts = new Set<string>();
	for (const r of store.listReferences(workspaceId)) {
		if (r.kind !== "link" || !r.url) continue;
		try {
			const host = new URL(r.url).hostname;
			if (host) hosts.add(host);
		} catch {
			// not a URL: nothing to allow
		}
	}
	return [...hosts];
}

/** `dir`'s realpath, or `dir` itself when it can't be resolved. */
export const realDir = (dir: string) => {
	try {
		return realpathSync(dir);
	} catch {
		return dir;
	}
};

/** The tutor's scratch folder inside a workspace folder: where it writes and runs code. */
export const scratchDir = (dir: string) => join(dir, SCRATCH_DIR);

const MAX_LINK_HOPS = 40;

/** The realpath `path` would have, resolved component by component: every symlink is followed even when its target
 *  does not exist (a dangling link is where a write would land), relative targets against the link's directory, and
 *  components that do not exist are kept as they are. undefined on any error (a loop, no permission): callers fail closed. */
export function realTarget(path: string): string | undefined {
	try {
		if (!isAbsolute(path)) return undefined;
		const parts = path.split(sep).filter((p) => p && p !== ".");
		let cur: string = sep;
		let hops = 0;
		while (parts.length) {
			const part = parts.shift()!;
			// ".." applies to the real directory reached so far, as the OS does, not lexically.
			if (part === "..") {
				cur = dirname(cur);
				continue;
			}
			const next = join(cur, part);
			let st: ReturnType<typeof lstatSync> | undefined;
			try {
				st = lstatSync(next);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
			}
			if (st?.isSymbolicLink()) {
				if (++hops > MAX_LINK_HOPS) return undefined;
				const target = readlinkSync(next);
				parts.unshift(...target.split(sep).filter((p) => p && p !== "."));
				// A relative target starts in the link's directory (cur), an absolute one at the root.
				if (isAbsolute(target)) cur = sep;
			} else cur = next;
		}
		return cur;
	} catch {
		return undefined;
	}
}

const isWithin = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

const denyTool = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } });

/** A PreToolUse hook denying Write and Edit outside `scratch` (a realpath), symlinks resolved. A guard rail: the
 *  sandbox does not cover these tools. Hooks run in every permission mode, --yolo included. */
export const scratchOnly =
	(scratch: string): HookCallback =>
	async (h) => {
		const input = h as { tool_input?: { file_path?: unknown }; cwd?: string };
		const file = input.tool_input?.file_path;
		if (typeof file !== "string" || !file) return denyTool(`Give file_path as an absolute path under ${scratch}.`);
		const target = realTarget(isAbsolute(file) ? file : `${input.cwd ?? process.cwd()}${sep}${file}`);
		if (target === undefined || !isWithin(scratch, target)) return denyTool(`You may write only under ${scratch} (the scratch folder), never elsewhere in the workspace.`);
		return {};
	};

/** A PreToolUse hook confining Read, Grep and Glob to `drafts` (the chat's draft folder) and the folders `more` names,
 *  asked at each call (a course's references, once the chat is its planner; the folders of the files sent in the chat,
 *  which can arrive mid-query); a folder that does not exist is ignored.
 *  Symlinks are followed. Denies a path outside them, a Grep/Glob without a path (it would search the cwd), a Glob
 *  pattern that is absolute or climbs out with "..", and everything when none of the folders exists; allows the rest, so
 *  reads inside never prompt. */
export const draftsOnly =
	(drafts: string, ...more: (() => string | readonly string[] | undefined)[]): HookCallback =>
	async (h) => {
		const input = h as { tool_name?: string; tool_input?: { file_path?: unknown; path?: unknown; pattern?: unknown }; cwd?: string };
		const roots = [drafts, ...more.flatMap((f) => f() ?? [])]
			.map((dir) => realTarget(dir))
			.filter((root): root is string => root !== undefined && existsSync(root));
		if (!roots.length) return denyTool("There are no attached files to read.");
		const where = roots.join(" or ");
		const given = input.tool_name === "Read" ? input.tool_input?.file_path : input.tool_input?.path;
		if (typeof given !== "string" || !given) return denyTool(`Give a path under ${where}.`);
		const target = realTarget(isAbsolute(given) ? given : `${input.cwd ?? process.cwd()}${sep}${given}`);
		if (target === undefined || !roots.some((root) => isWithin(root, target))) return denyTool(`You may read only the attached files under ${where}.`);
		if (input.tool_name === "Glob") {
			// A Glob pattern is resolved against `path`, so an absolute, home-relative or ".." pattern would leave the folder.
			const pattern = input.tool_input?.pattern;
			if (typeof pattern !== "string" || !pattern || /^[/\\~]/.test(pattern) || pattern.split(/[\\/]/).includes("..")) return denyTool(`Give a relative Glob pattern without ".." segments; it is matched under ${where}.`);
		}
		return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, permissionDecisionReason: "A file of this planning chat." } };
	};

/** A PreToolUse hook that allows WebFetch of the workspace's link references (their hosts, looked up per call so a
 *  link added since the last turn counts) and decides nothing for any other URL. It replaces WebFetch allow rules,
 *  which the Bash sandbox merges into its network allowlist. */
export const linkFetchAllowed =
	(store: LearnStoreApi, workspaceId: string): HookCallback =>
	async (h) => {
		const url = (h as { tool_input?: { url?: unknown } }).tool_input?.url;
		if (typeof url !== "string") return {};
		let host: string;
		try {
			host = new URL(url).hostname.toLowerCase();
		} catch {
			return {};
		}
		if (!linkHosts(store, workspaceId).some((x) => x.toLowerCase() === host)) return {};
		return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, permissionDecisionReason: "A link of this workspace." } };
	};

/** Credential stores sandboxed commands may not read (`~` is expanded by the sandbox). */
export const SANDBOX_DENY_READ = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gh", "~/.netrc", "~/.docker", "~/.kube", "~/Library/Keychains"];

/** The SDK sandbox for the tutor's Bash: writes only in the scratch folder (its cwd; and never references/), no
 *  network (`blocked`, the workspace's link hosts, stay denied even if some allow rule would open them), no
 *  unsandboxed escape, and a refusal to run at all where the sandbox is unavailable. */
export function sandboxFor(dir: string, scratch: string, blocked: string[] = []): NonNullable<Options["sandbox"]> {
	return {
		enabled: true,
		failIfUnavailable: true,
		allowUnsandboxedCommands: false,
		// Auto mode's classifier (or the user, in the page) still decides each command.
		autoAllowBashIfSandboxed: false,
		// No allowedDomains, and strictAllowlist so an unlisted host is denied rather than prompted for.
		network: { allowedDomains: [], deniedDomains: blocked, strictAllowlist: true },
		filesystem: { allowWrite: [scratch], denyWrite: [join(dir, "references")], denyRead: SANDBOX_DENY_READ },
	};
}

/** What a query of the tutor is given, whichever backend runs it: the system prompt's text and the MCP servers. Chosen once
 *  here so the Claude and agy backends cannot drift apart. Creates no folders. */
export type TutorSetup =
	/** A workspace tutor or side chat: its folders, the exercise settings in force and the learn tools it has. */
	| { kind: "workspace"; prompt: string; servers: McpSdkServerConfigWithInstance[]; workspace: { id: string; dir: string; scratch: string; exercise: ExerciseSettings; tools: readonly LearnToolName[] } }
	/** The lobby Planner: the chat's draft folder (as the store names it; it may not exist) and, asked when needed since a
	 *  chat can get its course or a message's files mid-conversation, the references folder of the course it plans and the
	 *  folders of the files sent in this chat. */
	| { kind: "planner"; prompt: string; servers: McpSdkServerConfigWithInstance[]; drafts: string; references: () => string | undefined; sent: () => string[] }
	/** A lobby side chat, or a chat that can't author: the lobby prompt and no servers. */
	| { kind: "lobby"; prompt: string; servers: [] };

/** The prompt and servers of a query: workspace tutor (tutorPrompt + learn server with TUTOR_TOOLS), workspace side chat
 *  (SIDE_APPEND + learn server with SIDE_TOOLS), lobby Planner (plannerPrompt + plan server), and for a lobby side chat, a
 *  chat without a session id or a learner who may not author courses, the lobby prompt and no servers.
 *  `agy`: the backend can't write the scratch folder or run the host's terminal, so code is "off" and hostTerminal false
 *  (vm as configured). */
export function tutorSetup(o: TutorBackendConfig, side: boolean, agy = false): TutorSetup {
	const workspace = o.workspaceId === undefined ? undefined : o.store.workspace(o.workspaceId);
	if (!workspace) {
		const author = o.canAuthor?.() ?? true;
		if (side || !o.sessionId || !author) return { kind: "lobby", prompt: author ? lobbySidePrompt() : lobbyLearnerPrompt(), servers: [] };
		const sessionId = o.sessionId;
		const references = () => {
			const course = o.store.plan(sessionId)?.workspaceId;
			return course === undefined ? undefined : join(o.store.dirOf(course), "references");
		};
		// each message's own folder, never the attachments root they share
		const sent = () => [...new Set(o.store.chatFiles(sessionId).map((f) => dirname(f.path)))];
		return { kind: "planner", prompt: plannerPrompt(), servers: [createPlanServer(o.store, sessionId, o.owner)], drafts: o.store.draftDir(sessionId), references, sent };
	}
	// The backend's cwd is the scratch folder (the sandbox makes the cwd writable); the workspace folder is `dir`.
	const dir = realDir(o.store.dirOf(workspace.id));
	const scratch = scratchDir(dir);
	// Side chats get no code and no exercise tools (SIDE_TOOLS has no show_exercise), so no vm either.
	const exercise = agy ? ({ code: "off", vm: side ? false : !!o.vm, hostTerminal: false } satisfies ExerciseSettings) : currentExerciseSettings(o, side);
	const tools = side ? SIDE_TOOLS : TUTOR_TOOLS;
	// One server per query: an MCP server instance serves a single connection at a time.
	const servers = [createLearnServer(o.store, workspace.id, { sessionId: o.sessionId, tools, hostTerminal: exercise.hostTerminal, vm: exercise.vm })];
	const prompt = side ? SIDE_APPEND : tutorPrompt({ name: workspace.name, dir, scratch, canRun: exercise.code !== "off", sandbox: exercise.code === "sandbox", hostTerminal: exercise.hostTerminal, vm: exercise.vm });
	return { kind: "workspace", prompt, servers, workspace: { id: workspace.id, dir, scratch, exercise, tools } };
}

const byName = (servers: McpSdkServerConfigWithInstance[]) => Object.fromEntries(servers.map((s) => [s.name, s]));

/** Upstream's options for a turn (the tutor's, or a side chat's when `side`) with metalearn's tools and isolation in
 *  place of upstream's. Kept from upstream: cwd, model, fallback, effort, resume, abort, streaming, the
 *  permission mode with its canUseTool, and the feedback server and every hook (the feedback tool's, AskUserQuestion's).
 *  The workspace tutor (not a side chat) gets one more Stop hook, after upstream's: askInWidgets.
 *  Upstream's tools are replaced; it brings no agents, as tutorBackendOptions leaves the reviewers out.
 *  A session without a workspace (the lobby) gets the Planner: the `plan` tools (PLAN_TOOLS), Read, Grep and Glob
 *  limited to the chat's draft and sent files (and its course's references), no shell, no edits. Its /btw side chat has no tools at all.
 *  The prompt and servers come from tutorSetup, shared with the agy backend. */
export function tutorOptions(o: TutorBackendConfig, up: Options, side: boolean): Options {
	const iso = isolation(o.userSettings);
	const upPre = up.hooks?.PreToolUse ?? [];
	const feedback = !side && FEEDBACK_SERVER in (up.mcpServers ?? {});
	const listFeedback = feedback && upPre.some((m) => m.matcher === FEEDBACK_LIST_TOOL);
	const withFeedback = (prompt: string) => (feedback ? `${prompt}\n\n${FEEDBACK_NOTE}${listFeedback ? ` ${FEEDBACK_LIST_NOTE}` : ""}` : prompt);
	const setup = tutorSetup(o, side);

	// Thinking stays adaptive but is not summarized: the page would show the tutor's reasoning, answers included. The
	// Planner has no answer keys, so when the host asks for it (showWork) its thinking is summarized for the page.
	const display = !side && setup.kind === "planner" && o.showWork?.() ? "summarized" : "omitted";
	const options: Options = { ...up, ...iso, thinking: { type: "adaptive", display } };
	// Upstream's hooks stay as given (options spreads them); metalearn's are appended below.
	if (setup.servers.length) options.mcpServers = { ...up.mcpServers, ...byName(setup.servers) };

	if (setup.kind !== "workspace") {
		if (setup.kind === "lobby") {
			// A lobby side chat (or one without a session id, or the chat of a user who may not author courses): nothing to
			// read, nothing to call.
			options.tools = [];
			options.systemPrompt = { type: "preset", preset: "claude_code", append: side ? setup.prompt : withFeedback(setup.prompt), ...(side && { snapshot: false }) };
			options.settings = { ...iso.settings, permissions: { allow: [] } };
			return options;
		}
		// The Planner: its tools read and save the course plan, Read/Grep/Glob reach only the chat's attached files (drafts
		// and the folders of those sent with messages) and, once it plans a course, that course's references (not its
		// scratch folder).
		// The folder may not exist (nothing attached, or the course was created): it is never created here.
		const drafts = realTarget(setup.drafts) ?? setup.drafts;
		options.tools = [...PLANNER_BUILTIN_TOOLS];
		const references = setup.references();
		options.settings = { ...iso.settings, permissions: { allow: [...PLAN_TOOLS.map(planTool), readRule(drafts), ...(references ? [readRule(realDir(references))] : [])] } };
		options.hooks = { ...options.hooks, PreToolUse: [...upPre, { matcher: "Read|Grep|Glob", hooks: [draftsOnly(setup.drafts, setup.references, setup.sent)] }] };
		options.systemPrompt = { type: "preset", preset: "claude_code", append: withFeedback(setup.prompt) };
		return options;
	}

	const { id, dir, scratch, exercise, tools } = setup.workspace;
	const code = exercise.code;
	if (code !== "off") {
		mkdirSync(scratch, { recursive: true });
		options.hooks = { ...options.hooks, PreToolUse: [...(options.hooks?.PreToolUse ?? []), { matcher: "Write|Edit", hooks: [scratchOnly(realDir(scratch))] }] };
		if (code === "sandbox") options.sandbox = sandboxFor(dir, realDir(scratch), linkHosts(o.store, id));
	}
	if (!side) {
		options.hooks = {
			...options.hooks,
			PreToolUse: [...(options.hooks?.PreToolUse ?? []), { matcher: "WebFetch", hooks: [linkFetchAllowed(o.store, id)] }],
			// Sends the tutor back once when its turn ends on a plain-chat question with no widget open.
			Stop: [...(options.hooks?.Stop ?? []), { hooks: [askInWidgets(o.store, id)] }],
		};
	}
	options.tools = side ? [...SIDE_BUILTIN_TOOLS] : [...TUTOR_BUILTIN_TOOLS, ...(code === "off" ? [] : RUN_BUILTIN_TOOLS)];
	// SDK servers' tools need an allow rule (their own permission policy is ignored) or they would prompt. As flag
	// settings rather than allowedTools, which makes the SDK warn on every query that canUseTool is bypassed. No
	// WebFetch(domain:) rules: the Bash sandbox merges those into its network allowlist (see linkFetchAllowed).
	options.settings = { ...iso.settings, permissions: { allow: [...tools.map(learnTool), readRule(dir)] } };
	options.systemPrompt = side ? { type: "preset", preset: "claude_code", append: setup.prompt, snapshot: false } : { type: "preset", preset: "claude_code", append: withFeedback(setup.prompt) };
	return options;
}

/** What the agy tutor backend needs: upstream's BackendOptions (readOnly is always on) and metalearn's config. The
 *  Claude-only options (env, forced, userSettings, onApiUsage, configure, preToolText, the feedback and question tools,
 *  hooks such as askInWidgets) have no agy counterpart and are not taken. */
export interface AgyTutorBackendOptions extends Omit<BackendOptions, "readOnly" | "onFeedback" | "listFeedback" | "outstandingQuestions" | "suggestSessions">, Omit<TutorBackendConfig, "env" | "forced" | "userSettings" | "code" | "hostTerminal" | "showWork"> {
	/** Whether this is a /btw side chat: no code, vm or terminal; its tools are SIDE_TOOLS. */
	side?: boolean;
	/** Serves the tutor's tools to agy over HTTP. */
	bridge: AgyToolBridge;
	/** Names this backend's servers in the bridge: stable across the backend's life (and across a restart of the same
	 *  conversation, so agy's saved MCP URLs keep working). */
	key: string;
}

/** Options for the tutor on agy (Google Antigravity, over ACP). agy runs read-only, always (side chats too): sandboxed,
 *  it writes nothing and reaches only Google's APIs and the MCP hosts, so it has no code, no scratch folder and no host
 *  terminal; VM exercises need nothing from the tutor's own tools. Its tools are the same servers the Claude tutor has,
 *  served by the bridge; calls to them are allowed without a prompt, anything else goes to askPermission. The prompt and
 *  servers are read when a conversation starts, so canAuthor is read then. */
export function agyTutorBackendOptions(opts: AgyTutorBackendOptions): AcpBackendOptions {
	const { store, sessionId, workspaceId, vm, owner, canAuthor, permissionPrompts, side, bridge, key, askPermission, ...upstream } = opts;
	const config: TutorBackendConfig = { store, sessionId, workspaceId, vm, owner, canAuthor };
	const own = [LEARN_SERVER, PLAN_SERVER].map((name) => `mcp__${name}__`);
	return {
		...upstream,
		readOnly: true,
		askPermission: async (req) => {
			if (own.some((prefix) => req.tool.startsWith(prefix))) return true;
			if (permissionPrompts === false || !askPermission) return { allow: false as const, message: NO_PERMISSION_PROMPTS };
			return askPermission(req);
		},
		instructions: () => tutorSetup(config, !!side, true).prompt,
		mcpServers: () => bridge.servers(key, () => tutorSetup(config, !!side, true).servers),
	};
}

/** The tutor's (or its side chat's) backend on agy: upstream's AcpBackend, configured by agyTutorBackendOptions. */
export const createAgyTutorBackend = (opts: AgyTutorBackendOptions): AcpBackend => new AcpBackend(agyTutorBackendOptions(opts));

/** How an agy-kind model that runs on OpenCode is spelled (`opencode:<provider>/<model>`). */
export const OPENCODE_PREFIX = "opencode:";
/** Why OpenCode models are refused: upstream's AcpBackend lets only agy call the host's MCP tools (a read-only OpenCode
 *  refuses them), and the tutor can't work without its tools. */
export const OPENCODE_REFUSED = "metalearn can't run OpenCode models yet: OpenCode can't call the tutor's tools.";
export const isOpenCodeModel = (model: string) => model.trim().startsWith(OPENCODE_PREFIX);

/** The agy backend without OpenCode: upstream's Session switches between models of one kind with the backend's own
 *  setModel (never asking the backend factory), so the refusal must be here too, and the model list leaves them out. */
export function noOpenCode<B extends Backend>(backend: B): B {
	return withMembers(backend, {
		setModel: async (id: string) => {
			if (isOpenCodeModel(id)) throw new Error(OPENCODE_REFUSED);
			return backend.setModel(id);
		},
		listModels: async () => (await backend.listModels()).filter((m) => !isOpenCodeModel(m.id)),
	});
}
