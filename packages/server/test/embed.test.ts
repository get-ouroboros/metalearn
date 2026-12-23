import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMetalearn, type Metalearn } from "../src/embed.ts";
import { FakeTutor } from "@get-ouroboros/metalearn-server/testing";
import pkg from "../package.json" with { type: "json" };

const dirs: string[] = [];
const running: Metalearn[] = [];
afterEach(async () => {
	for (const m of running.splice(0)) await m.stop();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function start(options: Partial<Parameters<typeof startMetalearn>[0]> = {}) {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	// A page of its own, so the test doesn't need the built packages/web/dist (CI tests before it builds).
	const webDir = join(base, "web");
	mkdirSync(webDir);
	writeFileSync(join(webDir, "index.html"), "<!doctype html><title>metalearn</title>");
	const warnings: string[] = [];
	const m = await startMetalearn({ home: join(base, "home"), webDir, onWarning: (w) => warnings.push(w), createTutor: (o) => new FakeTutor(o), ...options });
	running.push(m);
	return { m, warnings, base };
}

test("serves the page on a free port with the token, opens a lobby session, and stops idempotently", async () => {
	const { m, warnings, base } = await start();
	expect(m.port).toBeGreaterThan(0);
	expect(m.url).toContain(`token=${m.token}`);
	expect(m.sessions.all()).toHaveLength(1);
	expect(m.store.workspacesRoot.startsWith(join(base, "home"))).toBe(true);
	// The host name is a <label>.localhost one; connect to the loopback address with it as the Host header.
	const url = new URL(m.url);
	const headers = { host: url.host };
	expect((await fetch(`http://127.0.0.1:${m.port}/`, { headers })).status).toBe(200);
	// /read-image checks the token before anything else: a good one gets past it (404, no such image).
	const image = (token: string) => fetch(`http://127.0.0.1:${m.port}/read-image?token=${token}&session=x&path=/nope`, { headers });
	expect((await image("wrong")).status).toBe(401);
	expect((await image(m.token)).status).not.toBe(401);
	await m.stop();
	await m.stop();
	expect(warnings).toEqual([]);
	await expect(fetch(`http://127.0.0.1:${m.port}/?token=${m.token}`)).rejects.toThrow();
});

/** The page's response headers. */
const headers = async (m: Metalearn) => (await fetch(`http://127.0.0.1:${m.port}/`, { headers: { host: new URL(m.url).host } })).headers;

/** The page's Content-Security-Policy header. */
const csp = async (m: Metalearn) => (await fetch(`http://127.0.0.1:${m.port}/`, { headers: { host: new URL(m.url).host } })).headers.get("content-security-policy") ?? "";

test("the VM mode is independent of code running: its page policy is on by default and with code off, off with vm false", async () => {
	expect(await csp((await start()).m)).toContain("'wasm-unsafe-eval'");
	expect(await csp((await start({ vm: false })).m)).not.toContain("'wasm-unsafe-eval'");
	expect(await csp((await start({ code: "off" })).m)).toContain("'wasm-unsafe-eval'");
	expect(await csp((await start({ code: "off", vm: true })).m)).toContain("'wasm-unsafe-eval'");
	expect(await csp((await start({ code: "off", vm: false })).m)).not.toContain("'wasm-unsafe-eval'");
});

test("the page is cross-origin isolated only with the VM mode on", async () => {
	const on = await headers((await start()).m);
	expect(on.get("cross-origin-opener-policy")).toBe("same-origin");
	expect(on.get("cross-origin-embedder-policy")).toBe("credentialless");
	const offCode = await headers((await start({ code: "off", vm: true })).m);
	expect(offCode.get("cross-origin-opener-policy")).toBe("same-origin");
	for (const opts of [{ vm: false }, { code: "off" as const, vm: false }]) {
		const off = await headers((await start(opts)).m);
		expect(off.get("cross-origin-opener-policy")).toBeNull();
		expect(off.get("cross-origin-embedder-policy")).toBeNull();
	}
});

test("a second launch on the same home reopens the newest workspace's session", async () => {
	const { m, base } = await start();
	const ws = m.store.createWorkspace({ name: "Algebra" });
	await m.stop();
	const again = await startMetalearn({ home: join(base, "home"), onWarning: () => {}, createTutor: (o) => new FakeTutor(o) });
	running.push(again);
	expect(again.sessions.all().some((e) => e.session.cwd === again.store.dirOf(ws.id))).toBe(true);
});

test("a relaunch reopens the planning chat the page was viewing, first", async () => {
	const { m, base } = await startMulti();
	const course = m.store.createWorkspace({ name: "Algebra", owner: "alice" });
	const a = await connect(m, "alice");
	await a.waitFor((x) => x.type === "learn.workspaces");
	// a planning chat next to the course's, which the page then switches to
	const planner = m.sessions.create(undefined, "alice");
	await planner.session.chat("tutor", "plan a course");
	const b = await connect(m, "alice", planner.id);
	await b.waitFor((x) => x.type === "learn.plan");
	a.close();
	b.close();
	await m.stop();

	const again = await startMetalearn({ home: join(base, "home"), onWarning: () => {}, createTutor: (o) => new FakeTutor(o), authenticate: (req) => req.headers.get("x-user") ?? undefined });
	running.push(again);
	const c = await connect(again, "alice");
	try {
		const replay = await c.waitFor((x) => x.type === "replay");
		expect(replay.sessionId).toBe(planner.id);
		expect(replay.events.some((e: { type: string; text?: string }) => e.type === "user" && e.text === "plan a course")).toBe(true);
		expect(again.sessions.all("alice").map((e) => e.session.cwd)).toEqual([again.store.rootOf("alice"), again.store.dirOf(course.id)]);
	} finally {
		c.close();
	}
});

test("rejects a model that isn't Claude's", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	await expect(startMetalearn({ home: join(base, "home"), model: "gemini-3-pro", createTutor: (o) => new FakeTutor(o) })).rejects.toThrow(/not a Claude model/);
});

test("a failed start releases the store, so the next start on the same home works", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	const home = join(base, "home");
	await expect(startMetalearn({ home, host: "0.0.0.0", onWarning: () => {}, createTutor: (o) => new FakeTutor(o) })).rejects.toThrow();
	const m = await startMetalearn({ home, onWarning: () => {}, createTutor: (o) => new FakeTutor(o) });
	running.push(m);
	expect(m.store.listWorkspaces()).toEqual([]);
});

test("env and tutor options reach the tutor's backend options", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	const seen: FakeTutor[] = [];
	const m = await startMetalearn({
		home: join(base, "home"),
		onWarning: () => {},
		createTutor: (o) => (seen.push(new FakeTutor(o)), seen.at(-1)!),
		env: { ANTHROPIC_BASE_URL: "http://meter" },
		tutor: () => ({ model: "claude:forced", effort: "low" }),
	});
	running.push(m);
	const o = seen[0]!.opts;
	expect(o.env).toEqual({ ANTHROPIC_BASE_URL: "http://meter" });
	expect(o.forced!()).toEqual({ model: "claude:forced", effort: "low" });
	expect(m.sessions.all()[0]!.session.snapshot().roles.tutor).toMatchObject({ spec: "claude:forced", effort: "low" });
});

test("onUsage gets each response's usage with the session's owner", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	const made: FakeTutor[] = [];
	const got: unknown[] = [];
	const m = await startMetalearn({ home: join(base, "home"), onWarning: () => {}, createTutor: (o) => (made.push(new FakeTutor(o)), made.at(-1)!), onUsage: (owner, u) => void got.push([owner, u]) });
	running.push(m);
	const usage = { model: "claude-opus-5-5", input: 1, output: 2, cacheWrite: 3, cacheRead: 4 };
	made[0]!.opts.onApiUsage!(usage);
	expect(got).toEqual([[undefined, usage]]);
});

test("createTutorBackend and tutorBackendOptions are exported by core", async () => {
	const api = await import("@get-ouroboros/metalearn-core");
	expect(typeof api.createTutorBackend).toBe("function");
	expect(typeof api.tutorBackendOptions).toBe("function");
});

// --- several users ---

const seen: FakeTutor[] = [];
async function startMulti(options: Partial<Parameters<typeof startMetalearn>[0]> = {}) {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	const m = await startMetalearn({
		home: join(base, "home"),
		onWarning: () => {},
		createTutor: (o) => (seen.push(new FakeTutor(o)), seen.at(-1)!),
		// the host's own sign-in: here a header names the user
		authenticate: (req) => req.headers.get("x-user") ?? undefined,
		...options,
	});
	running.push(m);
	return { m, base };
}

/** A page's websocket as the user `user`: every message it gets, and a wait for one. */
async function connect(m: Metalearn, user: string, session?: string) {
	const ws = new WebSocket(`ws://127.0.0.1:${m.port}/ws${session ? `?session=${session}` : ""}`, { headers: { "x-user": user, origin: `http://127.0.0.1:${m.port}` } } as never);
	const got: any[] = [];
	ws.onmessage = (e) => void got.push(JSON.parse(String(e.data)));
	await new Promise<void>((res, rej) => {
		ws.onopen = () => res();
		ws.onerror = () => rej(new Error("websocket failed"));
	});
	const waitFor = async (pred: (m: any) => boolean) => {
		for (let i = 0; i < 200; i++) {
			const found = got.find(pred);
			if (found) return found;
			await Bun.sleep(10);
		}
		throw new Error(`no message: ${JSON.stringify(got.map((g) => g.type))}`);
	};
	return { ws, got, waitFor, close: () => ws.close() };
}

test("with authenticate nothing is open at start, and each user gets their own lobby and workspaces", async () => {
	const { m } = await startMulti();
	expect(m.sessions.all()).toHaveLength(0);
	const course = m.store.createWorkspace({ name: "Bob's course", owner: "bob" });
	const a = await connect(m, "alice");
	const b = await connect(m, "bob");
	try {
		const listA = await a.waitFor((x) => x.type === "learn.workspaces");
		const listB = await b.waitFor((x) => x.type === "learn.workspaces");
		// alice has none: a new chat in her lobby
		expect(listA.workspaces).toEqual([]);
		expect(listA.root).toBe(m.store.rootOf("alice"));
		const sa = m.sessions.all("alice");
		expect(sa).toHaveLength(1);
		expect(sa[0]!.session.cwd).toBe(m.store.rootOf("alice"));
		// bob's newest workspace is opened for him
		expect(listB.workspaces.map((w: any) => w.id)).toEqual([course.id]);
		const sb = m.sessions.all("bob");
		expect(sb.map((e) => e.session.cwd)).toEqual([m.store.dirOf(course.id)]);
		await b.waitFor((x) => x.type === "learn.workspace" && x.snapshot.workspace.id === course.id);
		// a change to bob's workspace reaches bob only
		a.got.length = 0;
		b.got.length = 0;
		m.store.addNote(course.id, { title: "t", text: "x" });
		await b.waitFor((x) => x.type === "learn.workspace");
		expect(a.got.filter((x) => x.type.startsWith("learn."))).toEqual([]);
		// host helpers: open for a principal, refuse another's workspace, publish to one user
		expect(m.open(course.id, "bob").sessionId).toBe(sb[0]!.id);
		expect(() => m.open(course.id, "alice")).toThrow("There is no workspace");
		m.publish({ type: "hello" }, "alice");
		await a.waitFor((x) => x.type === "hello");
		expect(b.got.some((x) => x.type === "hello")).toBe(false);
	} finally {
		a.close();
		b.close();
	}
	// unauthenticated requests are refused
	const denied = await fetch(`http://127.0.0.1:${m.port}/ws`, { headers: { origin: `http://127.0.0.1:${m.port}` } });
	expect(denied.status).toBe(401);
});

test("the sidebar's version is this package's by default, or the host's version option", async () => {
	for (const [options, want] of [[{}, pkg.version], [{ version: "2.3.4" }, "2.3.4"]] as const) {
		const { m } = await startMulti(options);
		const a = await connect(m, "alice");
		try {
			expect((await a.waitFor((x) => x.type === "version")).version).toBe(want);
		} finally {
			a.close();
		}
	}
});

test("course files follow each user's maxUploadMB setting", async () => {
	const { m } = await startMulti();
	const course = m.store.createWorkspace({ name: "C", owner: "alice" });
	const a = await connect(m, "alice");
	try {
		await a.waitFor((x) => x.type === "settings");
		a.ws.send(JSON.stringify({ type: "setSettings", settings: { maxUploadMB: 1 } }));
		await a.waitFor((x) => x.type === "settings" && x.settings.maxUploadMB === 1);
		a.ws.send(JSON.stringify({ type: "learn.addFile", id: "f1", workspaceId: course.id, name: "big", data: Buffer.alloc(1024 * 1024 + 1).toString("base64") }));
		expect((await a.waitFor((x) => x.type === "rejected" && x.id === "f1")).message).toBe("The file is larger than 1 MB.");
	} finally {
		a.close();
	}
});

test("settings and feedback are kept per user under userDir (default <home>/users/<encoded id>)", async () => {
	const { m, base } = await startMulti();
	const a = await connect(m, "alice");
	const odd = await connect(m, "bob@example.com");
	try {
		await a.waitFor((x) => x.type === "settings");
		a.ws.send(JSON.stringify({ type: "setSettings", settings: { checkUpdates: false } }));
		await Bun.sleep(200);
		const alice = join(base, "home", "users", "alice");
		const bob = join(base, "home", "users", `~${Buffer.from("bob@example.com").toString("hex")}`);
		expect(existsSync(join(alice, "settings.json"))).toBe(true);
		expect(existsSync(join(bob, "settings.json"))).toBe(false);
		// an id that is not a plain folder name gets its hex-encoded folder
		await odd.waitFor((x) => x.type === "settings");
		odd.ws.send(JSON.stringify({ type: "setSettings", settings: { checkUpdates: false } }));
		await Bun.sleep(200);
		expect(existsSync(join(bob, "settings.json"))).toBe(true);
		expect(existsSync(join(base, "home", "settings.json"))).toBe(false);
		// the tutor's feedback of a user's session goes to that user's file, and the page's store lists it back
		await seen.find((t) => t.opts.sessionId === m.sessions.all("alice")[0]!.id)!.opts.onFeedback!({ title: "t", details: "d", category: "bug" } as never);
		await a.waitFor((x) => x.type === "feedback" && x.entries.length === 1);
		expect(existsSync(join(alice, "feedback.jsonl"))).toBe(true);
		expect(existsSync(join(base, "home", "feedback.jsonl"))).toBe(false);
	} finally {
		a.close();
		odd.close();
	}
});

test("feedbackVisible hides the feedback panel from a user while their tutors' reports are kept and listFeedback reads them", async () => {
	const { m, base } = await startMulti({ feedbackVisible: (owner) => owner === "admin" });
	const admin = await connect(m, "admin");
	const bob = await connect(m, "bob");
	try {
		await admin.waitFor((x) => x.type === "feedback");
		await bob.waitFor((x) => x.type === "state");
		const report = (owner: string) => seen.find((t) => t.opts.sessionId === m.sessions.all(owner)[0]!.id)!.opts.onFeedback!({ title: `from ${owner}`, details: "d", category: "bug" } as never);
		await report("bob");
		await report("admin");
		await admin.waitFor((x) => x.type === "feedback" && x.entries.length === 1);
		await Bun.sleep(200);
		// bob gets no list, at connect or after his tutor's report, and can't delete or dismiss
		expect(bob.got.some((x) => x.type === "feedback")).toBe(false);
		const [entry] = m.listFeedback("bob");
		expect(entry!.title).toBe("from bob");
		expect(existsSync(join(base, "home", "users", "bob", "feedback.jsonl"))).toBe(true);
		bob.ws.send(JSON.stringify({ type: "deleteFeedback", feedbackId: entry!.id }));
		bob.ws.send(JSON.stringify({ type: "dismissFeedback", feedbackId: entry!.id, dismissed: true }));
		await Bun.sleep(200);
		expect(m.listFeedback("bob")).toEqual([entry!]);
		expect(m.listFeedback("admin").map((e) => e.title)).toEqual(["from admin"]);
		expect(m.listFeedback()).toEqual([]);
	} finally {
		admin.close();
		bob.close();
	}
});

test("userDir chooses where a user's files go", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	const m = await startMetalearn({ home: join(base, "home"), onWarning: () => {}, createTutor: (o) => new FakeTutor(o), authenticate: (req) => req.headers.get("x-user") ?? undefined, userDir: (p) => join(base, "elsewhere", p) });
	running.push(m);
	const a = await connect(m, "alice");
	try {
		await a.waitFor((x) => x.type === "settings");
		a.ws.send(JSON.stringify({ type: "setSettings", settings: { checkUpdates: false } }));
		await Bun.sleep(200);
		expect(existsSync(join(base, "elsewhere", "alice", "settings.json"))).toBe(true);
		expect(existsSync(join(base, "home", "users"))).toBe(false);
	} finally {
		a.close();
	}
});

// --- options for a host with many users ---

const addWs = (d: any) => ({ ...d, "connect-src": [...(d["connect-src"] ?? ["'self'"]), "wss://gateway.example"] });

test("contentSecurityPolicy and pageHeaders: the host's functions run after the VM's, or alone without it", async () => {
	const seenCsp: string[] = [];
	const withVm = await start({
		contentSecurityPolicy: (d) => (seenCsp.push(String(d["worker-src"])), addWs(d)),
		pageHeaders: (x) => ({ ...x, "x-host": x["Cross-Origin-Opener-Policy"] ?? "none" }),
	});
	const c = await csp(withVm.m);
	expect(c).toContain("wss://gateway.example");
	expect(c).toContain("'wasm-unsafe-eval'");
	expect(seenCsp[0]).toContain("blob:");
	const h = await headers(withVm.m);
	expect(h.get("x-host")).toBe("same-origin");
	expect(h.get("cross-origin-embedder-policy")).toBe("credentialless");
	const noVm = await start({ vm: false, contentSecurityPolicy: addWs, pageHeaders: (x) => ({ ...x, "x-host": "yes" }) });
	expect(await csp(noVm.m)).toContain("wss://gateway.example");
	expect(await csp(noVm.m)).not.toContain("'wasm-unsafe-eval'");
	const nh = await headers(noVm.m);
	expect(nh.get("x-host")).toBe("yes");
	expect(nh.get("cross-origin-opener-policy")).toBeNull();
});

test("terminal: a function is asked per query; host off leaves only VM exercises, both off none", async () => {
	const made: FakeTutor[] = [];
	let on = true;
	const asked: (string | undefined)[] = [];
	const { m } = await start({ terminal: (o) => (asked.push(o), on), createTutor: (o) => (made.push(new FakeTutor(o)), made.at(-1)!) });
	expect(m.sessions.all()).toHaveLength(1);
	const o = made[0]!.opts;
	expect(o.hostTerminal!()).toBe(true);
	on = false;
	expect(o.hostTerminal!()).toBe(false);
	expect(asked).toEqual([undefined, undefined]);
	const n = made.length;
	await start({ createTutor: (x) => (made.push(new FakeTutor(x)), made.at(-1)!) });
	expect(made[n]!.opts.hostTerminal).toBeUndefined();
	// code "off": a function is never asked
	const asked2: unknown[] = [];
	const k = made.length;
	await start({ code: "off", terminal: (x) => (asked2.push(x), true), createTutor: (x) => (made.push(new FakeTutor(x)), made.at(-1)!) });
	expect(made[k]!.opts.code).toBe("off");
	expect(made[k]!.opts.hostTerminal?.() ?? false).toBe(false);
	expect(asked2).toEqual([]);
	// terminal: false turns host terminal exercises off for the tutor too
	const f = made.length;
	await start({ terminal: false, createTutor: (x) => (made.push(new FakeTutor(x)), made.at(-1)!) });
	expect(made[f]!.opts.hostTerminal!()).toBe(false);
});

test("showPlannerWork reaches only the lobby tutor's backend options", async () => {
	const made: FakeTutor[] = [];
	const { m } = await start({ showPlannerWork: true, createTutor: (o) => (made.push(new FakeTutor(o)), made.at(-1)!) });
	expect(made[0]!.opts.showWork?.()).toBe(true);
	const ws = m.store.createWorkspace({ name: "Algebra" });
	const before = made.length;
	await m.newChat(ws.id);
	expect(made.length).toBeGreaterThan(before);
	for (const t of made.slice(before)) expect(t.opts.showWork?.() ?? false).toBe(false);
	const fn = made.length;
	await start({ showPlannerWork: (o) => o === undefined, createTutor: (x) => (made.push(new FakeTutor(x)), made.at(-1)!) });
	expect(made[fn]!.opts.showWork?.()).toBe(true);
	const off = made.length;
	await start({ createTutor: (x) => (made.push(new FakeTutor(x)), made.at(-1)!) });
	expect(made[off]!.opts.showWork?.() ?? false).toBe(false);
});

test("permissionPrompts, userSettings and canAuthor reach the tutor's backend options", async () => {
	const made: FakeTutor[] = [];
	const { m } = await start({ permissionPrompts: false, userSettings: false, canAuthor: (o) => o === "x", createTutor: (o) => (made.push(new FakeTutor(o)), made.at(-1)!) });
	expect(m.sessions.all()).toHaveLength(1);
	const o = made[0]!.opts;
	expect(o.permissionPrompts).toBe(false);
	expect(o.userSettings).toBe(false);
	expect(o.canAuthor!()).toBe(false);
	const defaults = made.length;
	await start({ createTutor: (x) => (made.push(new FakeTutor(x)), made.at(-1)!) });
	expect(made[defaults]!.opts.permissionPrompts).toBeUndefined();
});

test("permissionPrompts: false rejects yolo", async () => {
	await expect(start({ permissionPrompts: false, yolo: true })).rejects.toThrow(/permissionPrompts/);
	await start({ permissionPrompts: true, yolo: true });
});

test("with tutor fixed for a user, the server refuses their model and effort changes and follows a change of the fix", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	let memberFix: { model?: string; effort?: "low" } | undefined = { model: "claude:fixed", effort: "low" };
	const m = await startMetalearn({
		home: join(base, "home"),
		onWarning: () => {},
		createTutor: (o) => new FakeTutor(o),
		generateTitle: async () => undefined,
		authenticate: (req) => req.headers.get("x-user") ?? undefined,
		tutor: (owner) => (owner === "member" ? memberFix : undefined),
	});
	running.push(m);
	const member = await connect(m, "member");
	const admin = await connect(m, "admin");
	try {
		await member.waitFor((x) => x.type === "learn.workspaces");
		await admin.waitFor((x) => x.type === "learn.workspaces");
		const tutorOf = (user: string) => m.sessions.all(user)[0]!.session.snapshot().roles.tutor!;
		member.ws.send(JSON.stringify({ type: "setModel", role: "tutor", spec: "claude:other", id: "m1" }));
		member.ws.send(JSON.stringify({ type: "setEffort", role: "tutor", effort: "high", id: "e1" }));
		expect((await member.waitFor((x) => x.type === "rejected" && x.id === "m1")).message).toMatch(/set by your administrator/);
		expect((await member.waitFor((x) => x.type === "rejected" && x.id === "e1")).message).toMatch(/set by your administrator/);
		member.ws.send(JSON.stringify({ type: "chat", role: "tutor", text: "hi", spec: "claude:other", effort: "high", id: "c1" }));
		// a chat that carries another model or effort is refused, one that carries what is fixed (or nothing) goes through
		expect((await member.waitFor((x) => x.type === "rejected" && x.id === "c1")).message).toMatch(/set by your administrator/);
		member.ws.send(JSON.stringify({ type: "chat", role: "tutor", text: "hi", spec: "claude:fixed", effort: "low", id: "c2" }));
		await member.waitFor((x) => x.type === "event" || x.type === "events" || x.type === "state");
		await Bun.sleep(100);
		expect(member.got.some((x) => x.type === "rejected" && x.id === "c2")).toBe(false);
		expect(tutorOf("member")).toMatchObject({ spec: "claude:fixed", effort: "low" });
		// a user with nothing fixed can still change them
		admin.ws.send(JSON.stringify({ type: "setEffort", role: "tutor", effort: "high", id: "e2" }));
		for (let i = 0; i < 100 && tutorOf("admin").effort !== "high"; i++) await Bun.sleep(10);
		expect(tutorOf("admin").effort).toBe("high");
		expect(admin.got.some((x) => x.type === "rejected")).toBe(false);
		// the host lifts the member's fix while their session lives: their next message sees it lifted
		memberFix = undefined;
		member.ws.send(JSON.stringify({ type: "setEffort", role: "tutor", effort: "high", id: "e3" }));
		for (let i = 0; i < 100 && tutorOf("member").effort !== "high"; i++) await Bun.sleep(10);
		expect(tutorOf("member").effort).toBe("high");
		expect(tutorOf("member").fixed).toBeUndefined();
		expect(member.got.some((x) => x.type === "rejected" && x.id === "e3")).toBe(false);
		// fixed again while the session lives: a page that connects now (a reload) gets the new fix in a state message
		memberFix = { effort: "low" };
		const sid = m.sessions.all("member")[0]!.id;
		const again = await connect(m, "member", sid);
		try {
			const st = await again.waitFor((x) => x.type === "state" && x.state.roles.tutor?.fixed?.effort === true);
			expect(st.state.roles.tutor.fixed).toMatchObject({ effort: true });
		} finally {
			again.close();
		}
	} finally {
		member.close();
		admin.close();
	}
});

test("hosted: the server refuses host-wide messages and sends no settings; authorizeMessage runs after the tutor's fix", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	let memberFix: { effort?: "low" } | undefined = { effort: "low" };
	const seenByHost: { type: string; principal?: string }[] = [];
	const m = await startMetalearn({
		home: join(base, "home"),
		onWarning: () => {},
		createTutor: (o) => new FakeTutor(o),
		authenticate: (req) => req.headers.get("x-user") ?? undefined,
		tutor: (owner) => (owner === "member" ? memberFix : undefined),
		hosted: true,
		authorizeMessage: (msg, ctx) => {
			seenByHost.push({ type: msg.type, principal: ctx.principal });
			if (msg.type === "rename") return false;
			if (msg.type === "setEffort" && msg.effort === "max") return { ...msg, effort: "medium" };
			return undefined;
		},
	});
	running.push(m);
	const member = await connect(m, "member");
	try {
		await member.waitFor((x) => x.type === "learn.workspaces");
		for (const [type, id, extra] of [
			["setSettings", "s1", { settings: { checkUpdates: false } }],
			["listDirs", "d1", {}],
			["restart", "r1", {}],
			["setYolo", "y1", { yolo: true }],
			["newSession", "n1", { cwd: "/" }],
		] as const) {
			member.ws.send(JSON.stringify({ type, id, ...extra }));
			expect((await member.waitFor((x) => x.type === "rejected" && x.id === id)).message).toMatch(/not available on this server/);
		}
		expect(member.got.some((x) => x.type === "settings")).toBe(false);
		expect(existsSync(join(base, "home", "users", "member", "settings.json"))).toBe(false);
		// the host's policy sees every message with its principal, host-wide ones included
		expect(seenByHost.map((s) => s.type)).toEqual(expect.arrayContaining(["setSettings", "listDirs", "restart"]));
		expect(seenByHost.every((s) => s.principal === "member")).toBe(true);
		// its refusal is the server's
		member.ws.send(JSON.stringify({ type: "rename", title: "x", id: "x1" }));
		expect((await member.waitFor((x) => x.type === "rejected" && x.id === "x1")).message).toBe("Not allowed.");
		// metalearn's part still runs first: the fix is re-read before the host's verdict, and the Session refuses
		const tutorOf = () => m.sessions.all("member")[0]!.session.snapshot().roles.tutor!;
		member.ws.send(JSON.stringify({ type: "setEffort", role: "tutor", effort: "high", id: "e1" }));
		expect((await member.waitFor((x) => x.type === "rejected" && x.id === "e1")).message).toMatch(/set by your administrator/);
		memberFix = undefined;
		// the host's rewrite goes through, with the fix lifted by metalearn's part of the same message
		member.ws.send(JSON.stringify({ type: "setEffort", role: "tutor", effort: "max", id: "e2" }));
		for (let i = 0; i < 100 && tutorOf().effort !== "medium"; i++) await Bun.sleep(10);
		expect(tutorOf().effort).toBe("medium");
		expect(member.got.some((x) => x.type === "rejected" && x.id === "e2")).toBe(false);
	} finally {
		member.close();
	}
});

test("links: each user gets their own links to the host's pages, unsafe ones dropped; none sent without the option", async () => {
	const { m } = await startMulti({
		links: (p) => [
			...(p === "admin" ? [{ label: "Admin", href: "/admin" }] : []),
			{ label: "Courses", href: "/courses" },
			{ label: "Sign out", href: "/signout", method: "post" as const },
			{ label: "Elsewhere", href: "//evil.example" },
		],
	});
	const admin = await connect(m, "admin");
	const member = await connect(m, "member");
	try {
		expect((await admin.waitFor((x) => x.type === "links")).links).toEqual([
			{ label: "Admin", href: "/admin" },
			{ label: "Courses", href: "/courses" },
			{ label: "Sign out", href: "/signout", method: "post" },
		]);
		expect((await member.waitFor((x) => x.type === "links")).links.map((l: { label: string }) => l.label)).toEqual(["Courses", "Sign out"]);
	} finally {
		admin.close();
		member.close();
	}
	const { m: plain } = await startMulti();
	const c = await connect(plain, "member");
	try {
		await c.waitFor((x) => x.type === "learn.workspaces");
		expect(c.got.some((x) => x.type === "links")).toBe(false);
	} finally {
		c.close();
	}
});

test("closeUser closes one user's sessions and sockets, keeps the others', and the workspace can be opened again", async () => {
	const { m } = await startMulti();
	const course = m.store.createWorkspace({ name: "Bob's course", owner: "bob" });
	const a = await connect(m, "alice");
	const b = await connect(m, "bob");
	try {
		await a.waitFor((x) => x.type === "learn.workspaces");
		await b.waitFor((x) => x.type === "learn.workspaces");
		const aliceId = m.sessions.all("alice")[0]!.id;
		const bobId = m.sessions.all("bob")[0]!.id;
		const closed = new Promise<void>((resolve) => b.ws.addEventListener("close", () => resolve()));
		await m.closeUser("bob");
		await closed;
		expect(m.sessions.all("bob")).toHaveLength(0);
		expect(m.sessions.all("alice").map((e) => e.id)).toEqual([aliceId]);
		expect(a.ws.readyState).toBe(WebSocket.OPEN);
		// no replacement is opened; open() makes a new session of the workspace
		const reopened = m.open(course.id, "bob");
		expect(reopened.sessionId).not.toBe(bobId);
		expect(m.sessions.all("bob").map((e) => e.id)).toEqual([reopened.sessionId]);
	} finally {
		a.close();
		b.close();
	}
});

test("deleteWorkspace closes that user's chats in the workspace and no others, opens no replacement and updates the page", async () => {
	const { m } = await startMulti();
	const gone = m.store.createWorkspace({ name: "Leaving", owner: "bob" });
	const kept = m.store.createWorkspace({ name: "Staying", owner: "bob" });
	const a = await connect(m, "alice");
	const b = await connect(m, "bob");
	try {
		await a.waitFor((x) => x.type === "learn.workspaces");
		await b.waitFor((x) => x.type === "learn.workspaces");
		const alice = m.sessions.all("alice")[0]!.id;
		m.open(gone.id, "bob");
		m.newChat(gone.id, "bob");
		const stay = m.open(kept.id, "bob").sessionId;
		const lobby = m.sessions.all("bob").find((e) => !m.store.workspaceByDir(e.session.cwd))?.id;
		const dir = m.store.dirOf(gone.id);
		const before = b.got.length;
		await m.deleteWorkspace(gone.id, "bob");
		expect(m.store.workspace(gone.id)).toBeUndefined();
		expect(existsSync(dir)).toBe(false);
		expect(m.store.workspace(kept.id)).toBeDefined();
		// only the chats in the workspace closed; bob's other sessions and alice's stay
		expect(m.sessions.all("bob").map((e) => e.id).toSorted()).toEqual([stay, ...(lobby ? [lobby] : [])].toSorted());
		expect(m.sessions.all("alice").map((e) => e.id)).toEqual([alice]);
		// the page of bob is told, the course is gone from the list and its chats from learn.chats
		const list = await b.waitFor((x) => x.type === "learn.workspaces" && b.got.indexOf(x) >= before && !x.workspaces.some((w: any) => w.id === gone.id));
		expect(list.workspaces.map((w: any) => w.id)).toEqual([kept.id]);
		const chats = await b.waitFor((x) => x.type === "learn.chats" && b.got.indexOf(x) >= before && !x.chats.some((c: any) => c.workspaceId === gone.id));
		expect(chats.chats.every((c: any) => c.workspaceId === kept.id)).toBe(true);
	} finally {
		a.close();
		b.close();
	}
});

test("deleteWorkspace opens no replacement session when the workspace held all of the user's chats", async () => {
	const { m } = await startMulti();
	const course = m.store.createWorkspace({ name: "Only", owner: "bob" });
	const b = await connect(m, "bob");
	try {
		await b.waitFor((x) => x.type === "learn.workspaces");
		m.open(course.id, "bob");
		for (const e of m.sessions.all("bob")) if (!m.store.workspaceByDir(e.session.cwd)) await m.sessions.close(e.id, "bob");
		expect(m.sessions.all("bob")).toHaveLength(1);
		const closed = new Promise<void>((resolve) => b.ws.addEventListener("close", () => resolve()));
		await m.deleteWorkspace(course.id, "bob");
		await closed;
		expect(m.sessions.all("bob")).toHaveLength(0);
		expect(m.store.workspace(course.id)).toBeUndefined();
	} finally {
		b.close();
	}
});

test("deleteWorkspace refuses another user's workspace and an unknown one, and changes nothing", async () => {
	const { m } = await startMulti();
	const course = m.store.createWorkspace({ name: "Bob's", owner: "bob" });
	m.open(course.id, "bob");
	await expect(m.deleteWorkspace(course.id, "alice")).rejects.toThrow(`There is no workspace "${course.id}"`);
	await expect(m.deleteWorkspace("nope", "bob")).rejects.toThrow('There is no workspace "nope"');
	expect(m.store.workspace(course.id)).toBeDefined();
	expect(m.sessions.all("bob")).toHaveLength(1);
});

test("single-user deleteWorkspace keeps a session open", async () => {
	const { m } = await start();
	const course = m.store.createWorkspace({ name: "Solo" });
	m.open(course.id);
	await m.deleteWorkspace(course.id);
	expect(m.store.workspace(course.id)).toBeUndefined();
	expect(m.sessions.all().length).toBeGreaterThan(0);
	expect(m.sessions.all().some((e) => m.store.workspaceByDir(e.session.cwd))).toBe(false);
});

test("maxChatsPerWorkspace must be a whole number of at least 1", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	for (const bad of [0, -1, 1.5, Number.NaN, Infinity]) {
		await expect(startMetalearn({ home: join(base, "home"), maxChatsPerWorkspace: bad, createTutor: (o) => new FakeTutor(o) })).rejects.toThrow(/maxChatsPerWorkspace: /);
	}
});

test("maxChatsPerWorkspace: newChat and learn.newChat refuse at the cap, learn.chats lists the chats, forkSession is refused, closing frees a slot", async () => {
	const { m } = await startMulti({ maxChatsPerWorkspace: 2 });
	const course = m.store.createWorkspace({ name: "Algebra", owner: "bob" });
	const b = await connect(m, "bob");
	try {
		const first = await b.waitFor((x) => x.type === "learn.chats");
		expect(first.maxPerWorkspace).toBe(2);
		expect(first.chats.map((c: any) => c.workspaceId)).toEqual([course.id]);
		const open = m.sessions.all("bob")[0]!.id;
		// the second chat through the page
		b.ws.send(JSON.stringify({ type: "learn.newChat", workspaceId: course.id, id: "n1" }));
		const opened = await b.waitFor((x) => x.type === "learn.opened" && x.id === "n1");
		expect(opened.sessionId).not.toBe(open);
		// the list is published
		await b.waitFor((x) => x.type === "learn.chats" && x.chats.length === 2);
		// at the cap: refused by the page, the API and a fork; opening the course reuses a chat
		b.ws.send(JSON.stringify({ type: "learn.newChat", workspaceId: course.id, id: "n2" }));
		expect((await b.waitFor((x) => x.type === "rejected" && x.id === "n2")).message).toBe('You have 2 open chats in "Algebra". Close a chat to start another.');
		expect(() => m.newChat(course.id, "bob")).toThrow("Close a chat");
		expect(m.open(course.id, "bob").sessionId).toBe(open);
		b.ws.send(JSON.stringify({ type: "forkSession", id: "f1" }));
		expect((await b.waitFor((x) => x.type === "rejected" && x.id === "f1")).message).toContain("Close a chat");
		expect(m.sessions.all("bob")).toHaveLength(2);
		// another user is unaffected, and closing a chat frees a slot
		const other = m.store.createWorkspace({ name: "Other", owner: "alice" });
		expect(m.newChat(other.id, "alice").sessionId).toBeTruthy();
		await m.sessions.close(opened.sessionId, "bob");
		await b.waitFor((x) => x.type === "learn.chats" && x.chats.length === 1 && x === b.got.at(-1));
		expect(m.newChat(course.id, "bob").sessionId).toBeTruthy();
	} finally {
		b.close();
	}
});

test("newChat without a cap opens as many as asked", async () => {
	const { m } = await startMulti();
	const course = m.store.createWorkspace({ name: "A", owner: "bob" });
	for (let i = 0; i < 3; i++) m.newChat(course.id, "bob");
	expect(m.sessions.all("bob")).toHaveLength(3);
	expect(() => m.newChat(course.id, "alice")).toThrow("There is no workspace");
});

const postMcp = (port: number) => fetch(`http://127.0.0.1:${port}/ext/learn/mcp/not-a-secret/learn`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });

test("agy: the tool routes skip authenticate (the bridge checks its own secret); without agy they don't", async () => {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	for (const agy of [true, false]) {
		const m = await startMetalearn({ home: join(base, `home-${agy}`), onWarning: () => {}, createTutor: (o) => new FakeTutor(o), authenticate: () => undefined, agy });
		running.push(m);
		expect((await postMcp(m.port)).status).toBe(agy ? 404 : 401);
	}
});
