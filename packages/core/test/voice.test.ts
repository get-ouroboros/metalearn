import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CALL_EXPIRES_MS } from "@get-ouroboros/metalearn-protocol";
import { TUTOR } from "../src/defaults.ts";
import { createSessionManager, openWorkspace, SessionStores } from "../src/session.ts";
import { FakeTutor } from "../src/testing.ts";
import type { Backend, TurnResult } from "@get-ouroboros/ouroboros-protocol";
import { CallRegistry, DEFAULT_VOICE_ID, LearnStore, elevenLabsClient, noteVoiceCall, secretsKeyStore, VoiceError, VOICE_CALL_ENDED_NOTE, VOICE_CALL_NOTE, VOICE_CALL_REMINDER } from "../src/index.ts";

/** An in-memory stand-in for Bun.secrets (no test touches the real keychain); `broken` operations throw. */
function fakeSecrets(initial: string | null = null) {
	const s = { value: initial, reads: 0, broken: new Set<"get" | "set" | "delete">() };
	const fail = (op: "get" | "set" | "delete") => {
		if (s.broken.has(op)) throw new Error("no secret service, key sk-secret");
	};
	const api = {
		get: async () => (s.reads++, fail("get"), s.value),
		set: async (o: { value: string }) => (fail("set"), void (s.value = o.value)),
		delete: async () => {
			fail("delete");
			const had = s.value !== null;
			s.value = null;
			return had;
		},
	};
	return { s, keys: secretsKeyStore(api as never) };
}

test("key store: read once, saved, removed", async () => {
	const { s, keys } = fakeSecrets("sk-old");
	expect(await Promise.all([keys.get(), keys.get()])).toEqual(["sk-old", "sk-old"]);
	expect(await keys.get()).toBe("sk-old");
	expect(s.reads).toBe(1);
	expect(await keys.set("sk-new")).toBe(true);
	expect([s.value, await keys.get()]).toEqual(["sk-new", "sk-new"]);
	await keys.delete();
	expect([s.value, await keys.get()]).toEqual([null, undefined]);
	expect(s.reads).toBe(1);
});

test("key store: without secure storage the key lives in memory", async () => {
	const { s, keys } = fakeSecrets();
	for (const op of ["get", "set", "delete"] as const) s.broken.add(op);
	expect(await keys.get()).toBeUndefined();
	expect(await keys.set("sk-mem")).toBe(false);
	expect(await keys.get()).toBe("sk-mem");
	await keys.delete();
	expect(await keys.get()).toBeUndefined();
});

test("key store: a failed read is asked again and removes nothing; a failed removal says so", async () => {
	const { s, keys } = fakeSecrets("sk-old");
	s.broken.add("get");
	expect(await keys.get()).toBeUndefined();
	s.broken.clear();
	expect(await keys.get()).toBe("sk-old");
	s.broken.add("delete");
	const message = await keys.delete().then(() => "", (e: Error) => e.message);
	expect(message).toContain("could not be removed");
	expect(message).not.toContain("sk-");
	expect(await keys.get()).toBe("sk-old");
});

const client = (respond: (url: string, init: RequestInit) => Response | Promise<Response>, timeoutMs?: number) => {
	const calls: { url: string; init: RequestInit }[] = [];
	return { calls, api: elevenLabsClient({ timeoutMs, fetch: async (url, init) => (calls.push({ url, init }), respond(url, init)) }) };
};

test("client: token, voices and speech requests", async () => {
	const { api, calls } = client((url) =>
		url.includes("token") ? Response.json({ token: "t1" }) : url.includes("voices") ? Response.json({ voices: [{ voice_id: "abc", name: "Ann" }, { voice_id: "../x", name: "Bad" }, null], has_more: true }) : new Response("mp3"),
	);
	expect(await api.token("sk")).toBe("t1");
	expect(await api.voices("sk")).toEqual([{ id: "abc", name: "Ann" }]);
	const abort = new AbortController();
	expect(await new Response(await api.speech("sk", { text: "hi" }, abort.signal)).text()).toBe("mp3");
	expect(calls.map((c) => [c.init.method, c.url, (c.init.headers as Record<string, string>)["xi-api-key"]])).toEqual([
		["POST", "https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", "sk"],
		["GET", "https://api.elevenlabs.io/v2/voices?page_size=100", "sk"],
		["POST", `https://api.elevenlabs.io/v1/text-to-speech/${DEFAULT_VOICE_ID}/stream?output_format=mp3_44100_128`, "sk"],
	]);
	expect(JSON.parse(String(calls[2]!.init.body))).toEqual({ text: "hi", model_id: "eleven_flash_v2_5", apply_text_normalization: "on" });
	// The browser's abort reaches the request upstream.
	expect(calls[2]!.init.signal!.aborted).toBe(false);
	abort.abort();
	expect(calls[2]!.init.signal!.aborted).toBe(true);
	await expect(api.speech("sk", { text: "hi", voiceId: "a/../b" })).rejects.toThrow("voice id");
	expect(calls).toHaveLength(3);
});

test("client: failures become sentences, never the upstream body or the key", async () => {
	const failed = async (respond: () => Response | Promise<Response>) => {
		const e = await client(respond).api.token("sk-secret").then(() => undefined, (x: unknown) => x);
		expect(e).toBeInstanceOf(VoiceError);
		const { message, status } = e as VoiceError;
		expect(message).not.toContain("sk-secret");
		expect(message).not.toContain("upstream");
		return [status, message] as const;
	};
	const body = (status: number, detail?: object) => () => Response.json({ detail: { message: "upstream", ...detail } }, { status });
	for (const s of [401, 403]) expect(await failed(body(s))).toEqual([502, expect.stringContaining("Speech to Text and Text to Speech")]);
	expect(await failed(body(429))).toEqual([429, expect.stringContaining("too many requests")]);
	expect(await failed(body(401, { status: "quota_exceeded" }))).toEqual([429, expect.stringContaining("quota")]);
	expect(await failed(body(500))).toEqual([502, expect.stringContaining("HTTP 500")]);
	expect(await failed(() => Promise.reject(new Error("upstream sk-secret")))).toEqual([502, expect.stringContaining("Could not reach")]);
	expect(await failed(() => new Response("upstream"))).toEqual([502, expect.stringContaining("could not be read")]);
	const slow = client((_url, init) => new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason))), 5);
	await expect(slow.api.speech("sk", { text: "hi" })).rejects.toThrow("too long");
	await expect(slow.api.token("sk")).rejects.toThrow("too long");
});

test("call registry: start, renew, end and expiry", () => {
	let now = 1000;
	const calls = new CallRegistry(() => now);
	expect(calls.renew("s")).toBe(false);
	calls.start("s");
	calls.start("s");
	now += CALL_EXPIRES_MS - 1;
	expect(calls.renew("s")).toBe(true);
	now += CALL_EXPIRES_MS - 1;
	expect(calls.active("s")).toBe(true);
	now += 1;
	expect(calls.active("s")).toBe(false);
	expect(calls.renew("s")).toBe(false);
	calls.start("s");
	calls.end("s");
	expect(calls.active("s")).toBe(false);
});

test("the voice note: full, then a reminder, then that the call ended; sent again after a failed turn", async () => {
	const prompts: string[] = [];
	let stopReason: TurnResult["stopReason"] = "end_turn";
	const backend = { send: async (p: string) => (prompts.push(p), { text: "", stopReason }) } as unknown as Backend;
	const calls = new CallRegistry();
	const noter = noteVoiceCall(calls, "s1");
	const wrapped = noter.wrap(backend);
	const send = async () => (await wrapped.send("hi", () => {}), prompts.at(-1));
	const noted = (note: string) => `${note}\n\nhi`;

	expect(await send()).toBe("hi");
	calls.start("s1");
	stopReason = "cancelled";
	expect(await send()).toBe(noted(VOICE_CALL_NOTE));
	stopReason = "end_turn";
	expect(await send()).toBe(noted(VOICE_CALL_NOTE));
	expect(await send()).toBe(noted(VOICE_CALL_REMINDER));
	calls.end("s1");
	stopReason = "cancelled";
	expect(await send()).toBe(noted(VOICE_CALL_ENDED_NOTE));
	stopReason = "end_turn";
	expect(await send()).toBe(noted(VOICE_CALL_ENDED_NOTE));
	expect(await send()).toBe("hi");
	// A conversation started afresh is told in full.
	calls.start("s1");
	await send();
	noter.onSessionId(undefined);
	expect(await send()).toBe(noted(VOICE_CALL_NOTE));
});

test("a workspace tutor's session is told of its own call only", async () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "metalearn-voice-")));
	const store = new LearnStore(join(base, "home"));
	const tutors: FakeTutor[] = [];
	const calls = new CallRegistry();
	const sessions = createSessionManager({ store, tutor: { spec: "claude:claude-opus-5-5", effort: "medium" }, yolo: false, sessionsDir: join(base, "sessions"), stores: new SessionStores(), generateTitle: async () => undefined, voiceCalls: calls, createTutor: (o) => (tutors.push(new FakeTutor(o)), tutors.at(-1)!) });
	try {
		const ws = store.createWorkspace({ name: "Algebra" });
		const { sessionId } = openWorkspace({ store } as never, sessions, ws.id);
		const session = sessions.all().find((e) => e.id === sessionId)!.session;
		const lobby = sessions.add("lobby", undefined, store.workspacesRoot).session;
		calls.start(sessionId);
		calls.start("lobby");
		await session.after(TUTOR, "what is a group");
		await lobby.after(TUTOR, "hello");
		const prompts = tutors.flatMap((t) => t.prompts);
		expect(prompts.filter((p) => p.includes(VOICE_CALL_NOTE))).toEqual([expect.stringContaining("what is a group")]);
	} finally {
		await sessions.closeAll();
		store.close();
		rmSync(base, { recursive: true, force: true });
	}
});
