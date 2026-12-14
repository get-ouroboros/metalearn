import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, TurnResult } from "@get-ouroboros/ouroboros-protocol";
import { LearnStore } from "../src/db.ts";
import { TUTOR } from "../src/defaults.ts";
import { exerciseSettingsNote } from "../src/prompts.ts";
import { backendFactory, SessionStores, type SessionDeps } from "../src/session.ts";
import { FakeTutor } from "../src/testing.ts";
import type { TutorBackendOptions } from "../src/tutor-backend.ts";

const dirs: string[] = [];
const stores: LearnStore[] = [];
afterEach(() => {
	for (const s of stores.splice(0)) s.close();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A tutor that keeps its Claude conversation: a resumed one stays on its id, a fresh one gets "c-new" on its first send. */
class Keeper extends FakeTutor {
	private id: string | undefined;
	constructor(o: TutorBackendOptions) {
		super(o);
		this.id = o.resumeSessionId;
	}
	override async send(prompt: string, onEvent: (e: AgentEvent) => void): Promise<TurnResult> {
		this.prompts.push(prompt);
		this.id ??= "c-new";
		this.opts.onSessionId?.(this.id);
		onEvent({ type: "text", text: "ok" });
		return { text: "ok", stopReason: "end_turn" };
	}
}

function setup(over: Partial<SessionDeps> = {}) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-note-")));
	dirs.push(base);
	const store = new LearnStore(join(base, "home"));
	stores.push(store);
	const made: Keeper[] = [];
	const deps: SessionDeps = {
		store,
		tutor: { spec: "claude:claude-opus-5-5", effort: "medium" },
		yolo: false,
		sessionsDir: join(base, "sessions"),
		stores: new SessionStores(),
		createTutor: (o) => (made.push(new Keeper(o)), made.at(-1)!),
		...over,
	};
	const ws = store.createWorkspace({ name: "W" });
	const dir = store.dirOf(ws.id);
	const ask = { askPermission: async () => true, askQuestion: async () => undefined };
	const create = (resume?: { sessionId: string; costUsd: number }, d = deps) => backendFactory(d, "s1", dir, d.stores.get("s1")!, resume)("claude", { role: TUTOR, model: "m", effort: "low", ...ask });
	return { store, deps, dir, made, create, ask };
}

const OFF = { code: "sandbox", vm: false, hostTerminal: false } as const;

test("a fresh conversation's first turn gets no note and records the settings", async () => {
	const { store, create, made } = setup({ vm: true, hostTerminal: () => false });
	const b = create();
	await b.send("hi", () => {});
	expect(made[0]!.prompts).toEqual(["hi"]);
	expect(store.promptSettings("c-new")).toEqual({ code: "sandbox", vm: true, hostTerminal: false });
});

test("a chat started with terminal exercises off is told when they turn on, then again when they turn off", async () => {
	let host = false;
	const { store, create, made } = setup({ hostTerminal: () => host });
	store.setPromptSettings("c-0", OFF);
	const b = create({ sessionId: "c-0", costUsd: 0 });
	await b.send("one", () => {});
	expect(made[0]!.prompts[0]).toBe("one");
	host = true;
	await b.send("two", () => {});
	const p = made[0]!.prompts[1]!;
	expect(p.startsWith("<system-reminder>")).toBe(true);
	expect(p).toContain("# Terminal exercises");
	expect(p.endsWith("\n\ntwo")).toBe(true);
	expect(store.promptSettings("c-0")).toEqual({ code: "sandbox", vm: false, hostTerminal: true });
	await b.send("three", () => {});
	expect(made[0]!.prompts[2]).toBe("three");
	host = false;
	await b.send("four", () => {});
	expect(made[0]!.prompts[3]).toContain("Terminal exercises are off in this session: do not use the terminal format.");
	expect(store.promptSettings("c-0")).toEqual(OFF);
});

test("a conversation with no stored settings gets the note once", async () => {
	const { create, made } = setup({ hostTerminal: () => false });
	const b = create({ sessionId: "c-old", costUsd: 0 });
	await b.send("a", () => {});
	await b.send("b", () => {});
	expect(made[0]!.prompts[0]).toStartWith("<system-reminder>");
	expect(made[0]!.prompts[1]).toBe("b");
});

test("a failed turn does not record the settings", async () => {
	const { store, create, made } = setup({ vm: true });
	store.setPromptSettings("c-0", OFF);
	const b = create({ sessionId: "c-0", costUsd: 0 });
	made[0]!.send = async (prompt) => (made[0]!.prompts.push(prompt), { text: "", stopReason: "error" });
	await b.send("x", () => {});
	expect(store.promptSettings("c-0")).toEqual(OFF);
	await b.send("y", () => {});
	expect(made[0]!.prompts[1]).toStartWith("<system-reminder>");
});

test("a cancelled or rejected turn does not record the settings", async () => {
	const { store, create, made } = setup({ vm: true });
	store.setPromptSettings("c-0", OFF);
	const b = create({ sessionId: "c-0", costUsd: 0 });
	made[0]!.send = async (prompt) => (made[0]!.prompts.push(prompt), { text: "", stopReason: "cancelled" });
	await b.send("x", () => {});
	expect(store.promptSettings("c-0")).toEqual(OFF);
	made[0]!.send = async (prompt) => {
		made[0]!.prompts.push(prompt);
		throw new Error("boom");
	};
	await expect(b.send("y", () => {})).rejects.toThrow("boom");
	expect(store.promptSettings("c-0")).toEqual(OFF);
	expect(made[0]!.prompts.every((p) => p.startsWith("<system-reminder>"))).toBe(true);
});

test("side chats and the lobby tutor are not wrapped", async () => {
	const { store, deps, ask, create, made } = setup({ vm: true });
	const side = backendFactory(deps, "s1", store.rootOf(undefined), deps.stores.get("s1")!)("claude", { role: TUTOR, model: "m", effort: "low", side: true, ...ask });
	void create;
	await side.send("q", () => {});
	expect(made[0]!.prompts).toEqual(["q"]);
	const lobby = backendFactory(deps, "s1", store.rootOf(undefined), deps.stores.get("s1")!, { sessionId: "c-9", costUsd: 0 })("claude", { role: TUTOR, model: "m", effort: "low", ...ask });
	await lobby.send("p", () => {});
	expect(made[1]!.prompts).toEqual(["p"]);
	expect(store.promptSettings("c-9")).toBeUndefined();
});

test("a side chat in a workspace is not wrapped", async () => {
	const { deps, dir, ask, made } = setup({ vm: true });
	const side = backendFactory(deps, "s1", dir, deps.stores.get("s1")!, { sessionId: "c-9", costUsd: 0 })("claude", { role: TUTOR, model: "m", effort: "low", side: true, ...ask });
	await side.send("q", () => {});
	expect(made[0]!.prompts).toEqual(["q"]);
});

test("exerciseSettingsNote: terminal on and off, code on and off", () => {
	const on = exerciseSettingsNote({ code: "sandbox", hostTerminal: true, vm: false }, "/w/scratch");
	expect(on).toStartWith("<system-reminder>");
	expect(on).toEndWith("</system-reminder>");
	expect(on).toContain("replaces everything your system prompt says about running code and terminal exercises");
	expect(on).toContain("# Running code");
	expect(on).toContain("# Terminal exercises");
	expect(on).toContain("workspace_status");
	expect(on).not.toContain("Terminal exercises are off");
	const off = exerciseSettingsNote({ code: "off", hostTerminal: false, vm: false }, "/w/scratch");
	expect(off).toContain("You cannot run code");
	expect(off).not.toContain("# Running code");
	expect(off).not.toContain("# Terminal exercises");
	expect(off).toContain("Terminal exercises are off in this session: do not use the terminal format.");
	const vm = exerciseSettingsNote({ code: "off", hostTerminal: false, vm: true }, "/w/scratch");
	expect(vm).toContain("# Terminal exercises");
	expect(vm).toContain("environment: \"vm\"");
	expect(vm).toContain("You cannot run code");
});
