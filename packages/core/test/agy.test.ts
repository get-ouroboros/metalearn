import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Backend } from "@get-ouroboros/ouroboros-protocol";
import { AGY_MCP_PATH, AgyToolBridge, agyKey } from "../src/agy-tools.ts";
import { LearnStore } from "../src/db.ts";
import { TUTOR } from "../src/defaults.ts";
import { lobbyLearnerPrompt, lobbySidePrompt, plannerPrompt, SIDE_APPEND } from "../src/prompts.ts";
import { backendFactory, buildSession, createSessionManager, type SessionDeps, SessionStores, tutorRole } from "../src/session.ts";
import { FakeTutor } from "../src/testing.ts";
import { type AgyTutorBackendOptions, agyTutorBackendOptions, NO_PERMISSION_PROMPTS } from "../src/tutor-backend.ts";
import { createLearnServer, createPlanServer, LEARN_SERVER, PLAN_SERVER, SIDE_TOOLS } from "../src/tools.ts";

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const c of closers.splice(0)) await c();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-agy-")));
	dirs.push(home);
	const store = new LearnStore(join(home, "home"));
	closers.push(() => store.close());
	return { home, store };
}

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const rpc = (body: unknown) => ({ method: "POST", headers: MCP_HEADERS, body: JSON.stringify(body) });

test("the bridge serves a server's tools over MCP and answers unknown methods with a JSON-RPC error", async () => {
	const { store } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const bridge = new AgyToolBridge();
	const make = () => [createLearnServer(store, ws.id, { tools: SIDE_TOOLS })];
	expect(() => bridge.servers("k", make)).toThrow();
	bridge.setBase("http://127.0.0.1:4318/t/tok/");
	const [server] = bridge.servers("k", make);
	expect(server).toMatchObject({ type: "http", name: LEARN_SERVER, headers: [] });
	const url = new URL((server as { url: string }).url);
	expect(url.href.startsWith(`http://127.0.0.1:4318/t/tok${AGY_MCP_PATH}`)).toBe(true);
	// upstream strips the /t/<token> prefix before the bridge sees the path
	const local = new URL(url.pathname.replace("/t/tok", ""), url.origin);

	const list = await bridge.handle(new Request(url, rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })), local);
	expect(list!.status).toBe(200);
	const tools = ((await list!.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
	expect(tools.toSorted()).toEqual(SIDE_TOOLS.toSorted());

	const unknown = await bridge.handle(new Request(url, rpc({ jsonrpc: "2.0", id: 2, method: "server/discover" })), local);
	const body = (await unknown!.json()) as { error?: { code: number } };
	expect(body.error?.code).toBeDefined();

	// a second request works on a fresh server instance
	const again = await bridge.handle(new Request(url, rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" })), local);
	expect(again!.status).toBe(200);
});

test("the bridge: wrong secret or name 404, other paths are not its own, secrets are stable per key", async () => {
	const { store } = setup();
	const bridge = new AgyToolBridge();
	bridge.setBase("http://127.0.0.1:1");
	const make = () => [createPlanServer(store, "s1")];
	const a = (bridge.servers("a", make)[0] as { url: string }).url;
	expect((bridge.servers("a", make)[0] as { url: string }).url).toBe(a);
	expect((bridge.servers("b", make)[0] as { url: string }).url).not.toBe(a);
	const path = new URL(a).pathname;
	const req = (p: string) => bridge.handle(new Request(`http://x${p}`, rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })), new URL(`http://x${p}`));
	expect((await req(path))!.status).toBe(200);
	expect((await req(path.replace(/\/[^/]+\/plan$/, "/wrong/plan")))!.status).toBe(404);
	expect((await req(`${path.slice(0, -4)}nope`))!.status).toBe(404);
	expect(await req("/ext/other")).toBeUndefined();
	// the base can change (restart on another port) and the secret stays
	bridge.setBase("http://127.0.0.1:2");
	expect((bridge.servers("a", make)[0] as { url: string }).url).toBe(a.replace(":1/", ":2/"));
});

function agyOpts(store: LearnStore, over: Partial<AgyTutorBackendOptions> = {}): AgyTutorBackendOptions {
	const bridge = new AgyToolBridge();
	bridge.setBase("http://127.0.0.1:1");
	return { role: TUTOR, cwd: "/tmp", model: "m", store, bridge, key: "k", ...over };
}
const names = (o: ReturnType<typeof agyTutorBackendOptions>) => (typeof o.mcpServers === "function" ? o.mcpServers() : (o.mcpServers ?? [])).map((s) => s.name);
const instructions = (o: ReturnType<typeof agyTutorBackendOptions>) => (typeof o.instructions === "function" ? o.instructions() : o.instructions);

test("agy tutor options: read-only; prompt and servers per case", () => {
	const { store } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const tutor = agyTutorBackendOptions(agyOpts(store, { workspaceId: ws.id, sessionId: "s1", vm: true }));
	expect(tutor.readOnly).toBe(true);
	expect(names(tutor)).toEqual([LEARN_SERVER]);
	const p = instructions(tutor)!;
	expect(p).not.toBe(SIDE_APPEND);
	expect(p).toContain("A");
	const side = agyTutorBackendOptions(agyOpts(store, { workspaceId: ws.id, sessionId: "s1", side: true }));
	expect(side.readOnly).toBe(true);
	expect(instructions(side)).toBe(SIDE_APPEND);
	expect(names(side)).toEqual([LEARN_SERVER]);

	expect(instructions(agyTutorBackendOptions(agyOpts(store, { sessionId: "s1" })))).toBe(plannerPrompt());
	expect(names(agyTutorBackendOptions(agyOpts(store, { sessionId: "s1" })))).toEqual([PLAN_SERVER]);
	const lobbySide = agyTutorBackendOptions(agyOpts(store, { sessionId: "s1", side: true }));
	expect([instructions(lobbySide), names(lobbySide)]).toEqual([lobbySidePrompt(), []]);
	let author = false;
	const learner = agyTutorBackendOptions(agyOpts(store, { sessionId: "s1", canAuthor: () => author }));
	expect([instructions(learner), names(learner)]).toEqual([lobbyLearnerPrompt(), []]);
	// read at the time it is asked
	author = true;
	expect(names(learner)).toEqual([PLAN_SERVER]);
	expect(names(agyTutorBackendOptions(agyOpts(store)))).toEqual([]);
});

test("agy tutor options: its own tools are allowed, anything else goes to askPermission or is denied", async () => {
	const { store } = setup();
	const asked: string[] = [];
	const ask = async (r: { tool: string; summary: string }) => (asked.push(r.tool), false);
	const o = agyTutorBackendOptions(agyOpts(store, { askPermission: ask }));
	expect(await o.askPermission!({ tool: "mcp__learn__show_exam", summary: "" })).toBe(true);
	expect(await o.askPermission!({ tool: "mcp__plan__plan_save", summary: "" })).toBe(true);
	expect(await o.askPermission!({ tool: "mcp__other__x", summary: "" })).toBe(false);
	expect(asked).toEqual(["mcp__other__x"]);
	const none = agyTutorBackendOptions(agyOpts(store, { askPermission: ask, permissionPrompts: false }));
	expect(await none.askPermission!({ tool: "mcp__learn__show_exam", summary: "" })).toBe(true);
	expect(await none.askPermission!({ tool: "mcp__other__x", summary: "" })).toEqual({ allow: false, message: NO_PERMISSION_PROMPTS });
	expect(asked).toEqual(["mcp__other__x"]);
});

test("the backend factory builds agy backends only with deps.agy; side chats too", () => {
	const { home, store } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const made: AgyTutorBackendOptions[] = [];
	const fake = (o: AgyTutorBackendOptions): Backend => {
		made.push(o);
		return new FakeTutor(o as never);
	};
	const base: SessionDeps = { store, tutor: { spec: "claude:m", effort: "medium" }, yolo: false, sessionsDir: join(home, "sessions"), stores: new SessionStores(), createTutor: (o) => new FakeTutor(o), createAgyTutor: fake, generateTitle: async () => undefined };
	const manager = createSessionManager(base);
	closers.push(() => manager.closeAll());
	const dir = store.dirOf(ws.id);
	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	const st = (deps: SessionDeps) => (deps.stores.get("s1") ?? (manager.add("s1", undefined, dir), deps.stores.get("s1")!));
	expect(() => backendFactory(base, "s1", dir, st(base))("agy", { role: TUTOR, model: "x", effort: undefined, ...ask })).toThrow("Claude models only");

	const deps = { ...base, agy: new AgyToolBridge() };
	const create = backendFactory(deps, "s1", dir, st(base));
	create("agy", { role: TUTOR, model: "x", effort: undefined, ...ask });
	create("agy", { role: TUTOR, model: "x", effort: undefined, side: true, ...ask });
	expect(made.map((m) => m.key)).toEqual(["s1:tutor", "s1:side"]);
	expect(made[0]!.bridge).toBe(deps.agy);
	expect(made[1]!.side).toBe(true);
	expect("env" in made[0]!).toBe(false);
	expect(() => create("claude", { role: TUTOR, model: "x", effort: undefined, ...ask })).not.toThrow();
});

test("a saved agy role is restored only where agy is enabled; the session declares its kinds", () => {
	const config = { spec: "claude:m", effort: "low" as const };
	expect(tutorRole(config, { spec: "agy:g" }).spec).toBe("claude:m");
	expect(tutorRole(config, { spec: "agy:g" }, undefined, true).spec).toBe("agy:g");
	expect(tutorRole(config, { spec: "opencode:p/m" }, undefined, true).spec).toBe("claude:m");
	expect(tutorRole(config, { spec: "claude:o" }).spec).toBe("claude:o");
});

test("bridge.remove: the key's URLs 404 and the others keep working", async () => {
	const { store } = setup();
	const bridge = new AgyToolBridge();
	bridge.setBase("http://127.0.0.1:1");
	const make = () => [createPlanServer(store, "s1")];
	const a = new URL((bridge.servers("a", make)[0] as { url: string }).url);
	const b = new URL((bridge.servers("b", make)[0] as { url: string }).url);
	const req = (u: URL) => bridge.handle(new Request(u, rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })), u);
	expect((await req(a))!.status).toBe(200);
	bridge.remove("a");
	expect((await req(a))!.status).toBe(404);
	expect((await req(b))!.status).toBe(200);
});

test("closing a session removes its tutor and side-chat URLs from the bridge", async () => {
	const { home, store } = setup();
	const ws = store.createWorkspace({ name: "A" });
	const bridge = new AgyToolBridge();
	bridge.setBase("http://127.0.0.1:1");
	const deps: SessionDeps = { store, tutor: { spec: "claude:m", effort: "medium" }, yolo: false, sessionsDir: join(home, "sessions"), stores: new SessionStores(), createTutor: (o) => new FakeTutor(o), generateTitle: async () => undefined, agy: bridge };
	const manager = createSessionManager(deps);
	closers.push(() => manager.closeAll());
	manager.add("s1", undefined, store.dirOf(ws.id));
	const make = () => [createPlanServer(store, "s1")];
	const urls = [agyKey("s1", false), agyKey("s1", true)].map((k) => new URL((bridge.servers(k, make)[0] as { url: string }).url));
	const req = (u: URL) => bridge.handle(new Request(u, rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })), u);
	expect((await req(urls[0]!))!.status).toBe(200);
	await manager.close("s1");
	for (const u of urls) expect((await req(u))!.status).toBe(404);
});

test("the factory refuses OpenCode models on agy, but not agy ones (the model list's probe)", () => {
	const { home, store } = setup();
	const deps: SessionDeps = { store, tutor: { spec: "claude:m", effort: "medium" }, yolo: false, sessionsDir: join(home, "sessions"), stores: new SessionStores(), createTutor: (o) => new FakeTutor(o), createAgyTutor: (o) => new FakeTutor(o as never), generateTitle: async () => undefined, agy: new AgyToolBridge() };
	const manager = createSessionManager(deps);
	closers.push(() => manager.closeAll());
	const dir = store.dirOf(store.createWorkspace({ name: "A" }).id);
	manager.add("s1", undefined, dir);
	const create = backendFactory(deps, "s1", dir, deps.stores.get("s1")!);
	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	expect(() => create("agy", { role: TUTOR, model: "opencode:x/y", effort: undefined, ...ask })).toThrow("OpenCode");
	expect(() => create("agy", { role: TUTOR, model: "opencode:x/y", effort: undefined, side: true, ...ask })).toThrow("OpenCode");
	expect(() => create("agy", { role: TUTOR, model: "gemini-4-neon-medium", effort: undefined, side: true, ...ask })).not.toThrow();
});

test("an agy backend can't switch to OpenCode in place, and its model list leaves OpenCode out", async () => {
	const { home, store } = setup();
	const models = [{ id: "gemini-4-neon-high", name: "Neon" }, { id: "opencode:google-ai-plan/gemini-4-neon-high", name: "Neon (OpenCode)" }];
	const switched: string[] = [];
	const fake = (o: AgyTutorBackendOptions) => Object.assign(new FakeTutor(o as never), { listModels: async () => models, setModel: async (id: string) => void switched.push(id) });
	const deps: SessionDeps = { store, tutor: { spec: "claude:m", effort: "medium" }, yolo: false, sessionsDir: join(home, "sessions"), stores: new SessionStores(), createTutor: (o) => new FakeTutor(o), createAgyTutor: fake, generateTitle: async () => undefined, agy: new AgyToolBridge() };
	const manager = createSessionManager(deps);
	closers.push(() => manager.closeAll());
	const dir = store.dirOf(store.createWorkspace({ name: "A" }).id);
	manager.add("s1", undefined, dir);
	const create = backendFactory(deps, "s1", dir, deps.stores.get("s1")!);
	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	for (const side of [false, true]) {
		const b = create("agy", { role: TUTOR, model: "gemini-4-neon-high", effort: undefined, side, ...ask });
		expect((await b.listModels()).map((m) => m.id)).toEqual(["gemini-4-neon-high"]);
		await expect(b.setModel("opencode:google-ai-plan/gemini-4-neon-high")).rejects.toThrow("OpenCode");
		await b.setModel("gemini-4-neon-low");
	}
	expect(switched).toEqual(["gemini-4-neon-low", "gemini-4-neon-low"]);
});

// SessionStore keeps its data private; the saved role is what a later resume reads.
const roleOf = (d: SessionDeps, id: string) => (d.stores.get(id) as unknown as { data: { roles: Record<string, unknown> } }).data.roles[TUTOR];

test("a session saved on another kind of backend resumes without its backend conversation", () => {
	const { home, store } = setup();
	const mk = (agy: boolean): SessionDeps => ({ store, tutor: { spec: "claude:m", effort: "medium" }, yolo: false, sessionsDir: join(home, "sessions"), stores: new SessionStores(), createTutor: (o) => new FakeTutor(o), generateTitle: async () => undefined, ...(agy && { agy: new AgyToolBridge() }) });
	const resume = { sessionId: "a-1", costUsd: 2, role: { spec: "agy:g" }, yolo: true };
	// agy off: the role falls back to Claude, so the agy conversation can't continue
	const off = mk(false);
	buildSession(off, "s1", () => undefined, undefined, resume);
	expect(roleOf(off, "s1")).toMatchObject({ spec: "claude:m", sessionId: undefined, costUsd: undefined });
	// agy on: same kind, so it continues
	const on = mk(true);
	buildSession(on, "s2", () => undefined, undefined, resume);
	expect(roleOf(on, "s2")).toMatchObject({ spec: "agy:g", sessionId: "a-1", costUsd: 2 });
});
