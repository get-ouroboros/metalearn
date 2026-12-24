// The voice call messages and the speech route, with a fake key store and a fake ElevenLabs: no network, no keychain.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallRegistry, DEFAULT_VOICE_ID, type ElevenLabsClient, fixedKeyStore, LearnStore, VoiceError, type VoiceKeyStore } from "@get-ouroboros/metalearn-core";
import { MAX_SAY_CHARS, MAX_SPEECH_CHARS, SPEECH_PATH, spokenMessage, TUTOR } from "@get-ouroboros/metalearn-protocol";
import { startMetalearn, type MetalearnOptions } from "../src/embed.ts";
import { learnPage, voicePageCsp } from "../src/page.ts";
import { FakeTutor } from "../src/testing.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).toReversed()) await c();
});

const tempDir = () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-voice-")));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

function setup({ key, managed, persists = true, off = false }: { key?: string; managed?: boolean; persists?: boolean; off?: boolean } = {}) {
	const store = new LearnStore(join(tempDir(), "home"));
	cleanups.push(() => store.close());
	const state = { key, reads: 0 };
	const keys: VoiceKeyStore = {
		...(managed && { managed }),
		get: async () => (state.reads++, state.key),
		set: async (k) => ((state.key = k), persists),
		delete: async () => void (state.key = undefined),
	};
	const spoken: { key: string; text: string; voiceId?: string }[] = [];
	const failing: { token?: Error; voices?: Error; speech?: Error } = {};
	const client: ElevenLabsClient = {
		token: async (k) => {
			if (k === "bad" || failing.token) throw failing.token ?? new VoiceError("ElevenLabs rejected the API key.", 502);
			return `token-for-${k}`;
		},
		voices: async () => {
			if (failing.voices) throw failing.voices;
			return [{ id: "abc", name: "Ann" }];
		},
		speech: async (k, r) => {
			if (failing.speech) throw failing.speech;
			spoken.push({ key: k, ...r });
			return new Response("mp3").body!;
		},
	};
	const calls = new CallRegistry();
	const alice = store.createWorkspace({ name: "Algebra", goal: "groups", owner: "alice" });
	const bob = store.createWorkspace({ name: "Biology", goal: "cells", owner: "bob" });
	const said: { id: string; role: string; text: string; options?: unknown }[] = [];
	const live = [
		{ id: "a1", owner: "alice", cwd: store.dirOf(alice.id) },
		{ id: "b1", owner: "bob", cwd: store.dirOf(bob.id) },
	];
	const page = learnPage(store, {
		sessions: {
			all: (principal) => live.filter((s) => principal === undefined || s.owner === principal).map((s) => ({ id: s.id, owner: s.owner, session: { cwd: s.cwd, busy: false, rename: () => {}, stop: async () => {}, history: () => [], after: async (role, text, _i, _f, options) => void said.push({ id: s.id, role, text, options }) } })),
		},
		openWorkspace: () => ({ sessionId: "x" }),
		newChat: () => ({ sessionId: "x" }),
		...(!off && { voice: { keys, client, calls } }),
	});
	const replies: any[] = [];
	const send = async (msg: Record<string, unknown>, principal = "alice") => {
		await page.onMessage(msg as never, { principal, reply: (m) => void replies.push(m) });
		return replies.at(-1);
	};
	const chat = { workspaceId: alice.id, sessionId: "a1" };
	const extension = page.extension({} as never);
	const speech = (body: unknown, init: RequestInit = {}) => {
		const url = new URL(`http://x${SPEECH_PATH}`);
		const req = new Request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body), ...init });
		return extension.onRequest!(req, url, {});
	};
	return { page, store, send, chat, calls, said, state, spoken, failing, speech, extension, alice, bobs: bob };
}

test("without voice: not offered, every message refused, no speech route", async () => {
	const { page, send, chat, extension, store, alice } = setup({ off: true });
	const sent: any[] = [];
	page.onConnect((m) => sent.push(m), { sessionId: "a1", principal: "alice", session: { cwd: store.dirOf(alice.id) } });
	expect(sent[0]).toEqual({ type: "learn.config", demos: false });
	for (const type of ["voiceStatus", "setVoiceKey", "removeVoiceKey", "listVoices", "startCall", "renewCall", "endCall", "say", "resumeSay"])
		await expect(send({ type: `learn.${type}`, ...chat, key: "k", text: "hi" })).rejects.toThrow("Voice calls are off");
	expect(extension.onRequest).toBeUndefined();
});

test("connecting offers voice without reading the key", async () => {
	const { page, store, alice, state } = setup({ key: "sk" });
	const sent: any[] = [];
	page.onConnect((m) => sent.push(m), { sessionId: "a1", principal: "alice", session: { cwd: store.dirOf(alice.id) } });
	expect(sent[0]).toEqual({ type: "learn.config", demos: false, voice: true });
	expect(state.reads).toBe(0);
});

test("the key: set after a check, a rejected one not saved, removed; persisted false is reported", async () => {
	const { send, state } = setup();
	expect(await send({ type: "learn.voiceStatus" })).toEqual({ type: "learn.voiceStatus", configured: false });
	await expect(send({ type: "learn.listVoices" })).rejects.toThrow("Add an ElevenLabs API key");
	expect(await send({ type: "learn.setVoiceKey", key: " sk-1 " })).toEqual({ type: "learn.voiceStatus", configured: true });
	await expect(send({ type: "learn.setVoiceKey", key: "bad" })).rejects.toThrow("rejected");
	await expect(send({ type: "learn.setVoiceKey", key: "a b" })).rejects.toThrow("API key");
	await expect(send({ type: "learn.setVoiceKey", key: "  " })).rejects.toThrow("empty");
	expect(state.key).toBe("sk-1");
	expect(await send({ type: "learn.removeVoiceKey" })).toEqual({ type: "learn.voiceStatus", configured: false });
	expect(state.key).toBeUndefined();

	const memory = setup({ persists: false });
	expect(await memory.send({ type: "learn.setVoiceKey", key: "sk" })).toEqual({ type: "learn.voiceStatus", configured: true, persisted: false });
	expect(await memory.send({ type: "learn.voiceStatus" })).toEqual({ type: "learn.voiceStatus", configured: true, persisted: false });
});

test("a managed key can't be set or removed", async () => {
	const { send } = setup({ key: "host", managed: true });
	expect(await send({ type: "learn.voiceStatus" })).toEqual({ type: "learn.voiceStatus", configured: true, managed: true });
	await expect(send({ type: "learn.setVoiceKey", key: "mine" })).rejects.toThrow("provided by the host");
	await expect(send({ type: "learn.removeVoiceKey" })).rejects.toThrow("provided by the host");
	await expect(fixedKeyStore("host").delete()).rejects.toThrow("provided by the host");
});

test("voices: listed with the default; a key without access to them says calls still work", async () => {
	const { send, failing } = setup({ key: "sk" });
	expect(await send({ type: "learn.listVoices" })).toEqual({ type: "learn.voices", voices: [{ id: "abc", name: "Ann" }], defaultVoiceId: DEFAULT_VOICE_ID });
	failing.voices = new VoiceError("Could not reach ElevenLabs.", 502);
	await expect(send({ type: "learn.listVoices" })).rejects.toThrow("Could not reach");
	failing.voices = new VoiceError("ElevenLabs rejected the API key.", 502, true);
	await expect(send({ type: "learn.listVoices" })).rejects.toThrow("default voice");
});

test("a call: start, renew, say as hidden speech, end", async () => {
	const { send, chat, calls, said, store, bobs } = setup({ key: "sk" });
	await expect(send({ type: "learn.say", ...chat, text: "hi" })).rejects.toThrow("call has ended");
	await expect(send({ type: "learn.renewCall", ...chat })).rejects.toThrow("call has ended");
	expect(await send({ type: "learn.startCall", ...chat })).toEqual({ type: "learn.call", token: "token-for-sk" });
	expect(await send({ type: "learn.startCall", ...chat })).toEqual({ type: "learn.call", token: "token-for-sk" });
	expect(await send({ type: "learn.renewCall", ...chat })).toEqual({ type: "learn.ok" });
	await send({ type: "learn.say", ...chat, text: "  / /clear the air  " });
	expect(said).toEqual([{ id: "a1", role: TUTOR, text: spokenMessage("clear the air"), options: { hidden: true } }]);
	await expect(send({ type: "learn.say", ...chat, text: " // " })).rejects.toThrow("empty");
	await expect(send({ type: "learn.say", ...chat, text: "a".repeat(MAX_SAY_CHARS + 1) })).rejects.toThrow("at most");
	await send({ type: "learn.say", ...chat, text: "all of it", replaces: true });
	expect(said.at(-1)!.text).toBe(spokenMessage("all of it", { replaces: true }));
	// The widget they had heard goes with it, if it is one of this chat's.
	const ask = (workspaceId: string, sessionId: string) => {
		if (store.workspace(workspaceId)?.phase === "setup") store.setPhase(workspaceId, "placement", "learner");
		store.saveSkillMap(workspaceId, { topic: "T", subskills: ["a", "b", "c"].map((s) => ({ id: s, name: s, description: s })) });
		return store.showWidget(workspaceId, { sessionId, payload: { kind: "exam", purpose: "placement", title: "P", questions: ["a", "b", "c"].map((s) => ({ id: s, prompt: "Why?", format: "short_answer", subskillIds: [s] })) } }).id;
	};
	const heard = ask(chat.workspaceId, "a1");
	const otherChat = ask(chat.workspaceId, "a2");
	const foreign = ask(bobs.id, "a1");
	await send({ type: "learn.say", ...chat, text: "because", widgetId: heard });
	expect(said.at(-1)!.text).toBe(spokenMessage("because", { widgetId: heard }));
	for (const widgetId of [otherChat, foreign, 999, 0, 1.5, "1", null]) {
		await send({ type: "learn.say", ...chat, text: "because", widgetId });
		expect(said.at(-1)!.text).toBe(spokenMessage("because"));
	}
	// An idle session has no turn to stop.
	expect(await send({ type: "learn.resumeSay", ...chat })).toEqual({ type: "learn.resumed", stopped: false });
	await send({ type: "learn.endCall", ...chat });
	expect(calls.active("a1")).toBe(false);
});

test("a call that can't start is not on; a failed token renewal keeps it; an end sent meanwhile wins", async () => {
	const { send, chat, calls, failing } = setup({ key: "sk" });
	failing.token = new VoiceError("no", 502);
	await expect(send({ type: "learn.startCall", ...chat })).rejects.toThrow("no");
	expect(calls.active("a1")).toBe(false);
	delete failing.token;
	await send({ type: "learn.startCall", ...chat });
	failing.token = new VoiceError("no", 502);
	await expect(send({ type: "learn.startCall", ...chat })).rejects.toThrow("no");
	expect(calls.active("a1")).toBe(true);
	delete failing.token;
	calls.end("a1");
	const starting = send({ type: "learn.startCall", ...chat });
	await send({ type: "learn.endCall", ...chat });
	await starting;
	expect(calls.active("a1")).toBe(false);
});

test("a call is only in the user's own chat of their own workspace", async () => {
	const { send, chat, calls, said } = setup({ key: "sk" });
	await send({ type: "learn.startCall", ...chat });
	for (const type of ["startCall", "renewCall", "endCall", "say", "resumeSay"]) {
		// bob naming alice's workspace and chat
		await expect(send({ type: `learn.${type}`, ...chat, text: "hi" }, "bob")).rejects.toThrow("There is no workspace");
		// alice's workspace with bob's chat
		await expect(send({ type: `learn.${type}`, ...chat, sessionId: "b1", text: "hi" })).rejects.toThrow("not open");
	}
	expect(calls.active("a1")).toBe(true);
	expect(calls.active("b1")).toBe(false);
	expect(said).toEqual([]);
});

test("speech: MP3 passed through; bad requests and failures answered in plain text", async () => {
	const { speech, spoken, state, failing, extension } = setup({ key: "sk" });
	expect(extension.publicRoutes).toBeUndefined();
	const ok = (await speech({ text: "hi", voiceId: "abc" }))!;
	expect([ok.status, ok.headers.get("content-type"), ok.headers.get("cache-control"), ok.headers.get("x-content-type-options"), await ok.text()]).toEqual([200, "audio/mpeg", "no-store", "nosniff", "mp3"]);
	expect(spoken).toEqual([{ key: "sk", text: "hi", voiceId: "abc" }]);
	const status = async (r: ReturnType<typeof speech>) => (await r)!.status;
	expect(await status(speech("", { method: "GET", body: undefined }))).toBe(405);
	expect(await status(speech({ text: "hi" }, { headers: { "Content-Type": "text/plain" } }))).toBe(415);
	expect(await status(speech("{"))).toBe(400);
	expect(await status(speech("null"))).toBe(400);
	expect(await status(speech({ text: " " }))).toBe(400);
	expect(await status(speech({ text: "hi", voiceId: "../v1" }))).toBe(400);
	expect(await status(speech({ text: "a".repeat(MAX_SPEECH_CHARS + 1) }))).toBe(413);
	expect(await status(speech(" ".repeat(20_000)))).toBe(413);
	failing.speech = new VoiceError("Slow down.", 429);
	const limited = (await speech({ text: "hi" }))!;
	expect([limited.status, await limited.text()]).toEqual([429, "Slow down."]);
	state.key = undefined;
	expect(await status(speech({ text: "hi" }))).toBe(409);
	expect(spoken).toHaveLength(1);
});

test("voicePageCsp adds the transcription socket to the other connections", () => {
	expect(voicePageCsp({ "connect-src": ["'self'", "ws://a"] })["connect-src"]).toEqual(["'self'", "ws://a", "wss://api.elevenlabs.io"]);
});

async function start(options: Partial<MetalearnOptions>) {
	const base = tempDir();
	const webDir = join(base, "web");
	mkdirSync(webDir);
	writeFileSync(join(webDir, "index.html"), "<!doctype html><title>metalearn</title>");
	const tutors: FakeTutor[] = [];
	const m = await startMetalearn({ home: join(base, "home"), webDir, onWarning: () => {}, createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!), ...options });
	cleanups.push(() => m.stop());
	const request = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${m.port}${path}`, { ...init, headers: { host: new URL(m.url).host, ...init.headers } });
	return { m, request, csp: async () => (await request("/")).headers.get("content-security-policy") ?? "" };
}

test("embedded: off by default; on adds its socket before the host's policy", async () => {
	const off = await start({});
	expect(await off.csp()).not.toContain("elevenlabs");
	expect((await off.request(`${SPEECH_PATH}?token=${off.m.token}`, { method: "POST" })).status).toBe(404);
	// voice: true starts without reading the keychain.
	expect(await (await start({ voice: true })).csp()).toContain("wss://api.elevenlabs.io");
	let seen: string[] = [];
	const on = await start({ voice: { apiKey: "host-key" }, vm: false, contentSecurityPolicy: (d) => ((seen = d["connect-src"]!), d) });
	expect(await on.csp()).toContain("wss://api.elevenlabs.io");
	expect(seen).toContain("wss://api.elevenlabs.io");
	// The speech route wants the page's usual access.
	const post = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "" }) };
	expect((await on.request(SPEECH_PATH, post)).status).toBe(401);
	expect((await on.request(`${SPEECH_PATH}?token=${on.m.token}`, post)).status).toBe(400);
});

/** A tutor whose turns go on until the test ends them, or they are interrupted, after which they take a moment to end. */
class HeldTutor extends FakeTutor {
	private end?: (stopReason: string) => void;
	override async send(prompt: string) {
		this.prompts.push(prompt);
		const stopReason = await new Promise<string>((resolve) => (this.end = resolve));
		return { text: "", stopReason };
	}
	finish() {
		this.end?.("end_turn");
		this.end = undefined;
	}
	override async interrupt() {
		const end = this.end;
		this.end = undefined;
		setTimeout(() => end?.("cancelled"), 60);
	}
}

test("embedded: a turn answering speech is stopped, and what is said next gets a turn of its own", async () => {
	// The call's token is the only thing asked of ElevenLabs here: answered locally.
	const real = globalThis.fetch;
	globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => (String(input instanceof Request ? input.url : input).startsWith("https://api.elevenlabs.io/") ? Promise.resolve(Response.json({ token: "t" })) : real(input, init))) as typeof fetch;
	cleanups.push(() => void (globalThis.fetch = real));
	const tutors: HeldTutor[] = [];
	const { m } = await start({ voice: { apiKey: "host-key" }, createTutor: (o) => (tutors.push(new HeldTutor(o)), tutors.at(-1)!) });
	const workspace = m.store.createWorkspace({ name: "Algebra", goal: "groups" });
	const { sessionId } = m.open(workspace.id);
	const session = m.sessions.all().find((e) => e.id === sessionId)!.session;
	const tutor = () => tutors.find((t) => t.opts.cwd.startsWith(m.store.dirOf(workspace.id)))!;

	const ws = new WebSocket(`ws://127.0.0.1:${m.port}/ws?session=${sessionId}&token=${m.token}`, { headers: { origin: `http://127.0.0.1:${m.port}` } } as never);
	cleanups.push(() => ws.close());
	const got: any[] = [];
	ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
	await new Promise((resolve) => (ws.onopen = resolve));
	const until = async (ok: () => unknown) => {
		for (let i = 0; i < 300 && !ok(); i++) await Bun.sleep(10);
		expect(ok()).toBeTruthy();
	};
	let n = 0;
	const send = async (type: string, extra: object = {}) => {
		const id = `r${++n}`;
		ws.send(JSON.stringify({ type, id, workspaceId: workspace.id, sessionId, ...extra }));
		await until(() => got.some((g) => g.id === id));
		return got.find((g) => g.id === id);
	};
	await send("learn.startCall");

	await send("learn.say", { text: "it is" });
	await until(() => tutor()?.prompts.length === 1);
	expect(await send("learn.resumeSay")).toEqual({ type: "learn.resumed", id: expect.any(String), stopped: true } as never);
	// Sent while the stopped turn winds down: it waits for the end rather than being left as a note.
	expect(session.busy).toBe(true);
	expect((await send("learn.say", { text: "it is blue", replaces: true })).type).toBe("learn.ok");
	await until(() => tutor().prompts.length === 2);
	expect(tutor().prompts[1]).toContain(spokenMessage("it is blue", { replaces: true }));
	expect(tutor().prompts[1]).not.toContain("Note from the user");
	// An answer that replaced one can be replaced too.
	expect((await send("learn.resumeSay")).stopped).toBe(true);
	await send("learn.say", { text: "it is blue, mostly", replaces: true });
	await until(() => tutor().prompts.length === 3);
	tutor().finish();
	await until(() => !session.busy);
	expect((await send("learn.resumeSay")).stopped).toBe(false);

	// Busy with other work: the speech waits behind it, and that work is not stopped.
	void session.after(TUTOR, "grade this", undefined, undefined, { hidden: true });
	await until(() => tutor().prompts.length === 4);
	await send("learn.say", { text: "hello" });
	expect((await send("learn.resumeSay")).stopped).toBe(false);
	tutor().finish();
	await until(() => tutor().prompts.length === 5);
	expect(tutor().prompts[4]).toContain(spokenMessage("hello"));
	// Something queued behind the speech: stopping would leave it without a turn.
	void session.after(TUTOR, "submitted", undefined, undefined, { hidden: true });
	await until(() => session.history().some((e) => e.type === "user" && e.text === "submitted"));
	expect((await send("learn.resumeSay")).stopped).toBe(false);
	tutor().finish();
	await until(() => tutor().prompts.length === 6);
	tutor().finish();
	await until(() => !session.busy);
});

test("embedded: one keychain can't serve several users, a host's key can", async () => {
	const authenticate = (req: Request) => req.headers.get("x-user") ?? undefined;
	await expect(start({ voice: true, authenticate })).rejects.toThrow("voice: true");
	await expect(start({ voice: true, hosted: true })).rejects.toThrow("voice: true");
	await expect(start({ voice: { apiKey: " " } })).rejects.toThrow("apiKey is empty");
	const { csp } = await start({ voice: { apiKey: "host-key" }, hosted: true });
	expect(await csp()).toContain("wss://api.elevenlabs.io");
});
