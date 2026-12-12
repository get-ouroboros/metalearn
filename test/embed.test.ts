import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMetalearn, type Metalearn } from "../src/embed.ts";
import { FakeTutor } from "./fake-tutor.ts";

const dirs: string[] = [];
const running: Metalearn[] = [];
afterEach(async () => {
	for (const m of running.splice(0)) await m.stop();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function start() {
	const base = mkdtempSync(join(tmpdir(), "metalearn-embed-"));
	dirs.push(base);
	const warnings: string[] = [];
	const m = await startMetalearn({ home: join(base, "home"), onWarning: (w) => warnings.push(w), createTutor: (o) => new FakeTutor(o) });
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

test("a second launch on the same home reopens the newest workspace's session", async () => {
	const { m, base } = await start();
	const ws = m.store.createWorkspace({ name: "Algebra" });
	await m.stop();
	const again = await startMetalearn({ home: join(base, "home"), onWarning: () => {}, createTutor: (o) => new FakeTutor(o) });
	running.push(again);
	expect(again.sessions.all().some((e) => e.session.cwd === again.store.dirOf(ws.id))).toBe(true);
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
