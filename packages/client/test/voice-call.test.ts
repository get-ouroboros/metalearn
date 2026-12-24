import { describe, expect, test } from "bun:test";
import { MAX_SAY_CHARS, spokenMessage } from "@get-ouroboros/metalearn-protocol";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import { BLOCK_PAUSE_MS, callDuration, callStatus, isMeaningful, isRealSpeech, outbox, parseSttMessage, reconnectDelay, SEND_NOW_WAIT_MS, speechQueue, spokenShown, spokenTracker, type Timers, UNCOMMITTED_WAIT_MS, UNFINISHED_GRACE_MS, UTTERANCE_GRACE_MS, utteranceJoiner, looksUnfinished } from "../src/voice-call.ts";

const msg = (m: object) => parseSttMessage(JSON.stringify(m));
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("parseSttMessage", () => {
	test("transcripts and errors", () => {
		expect(msg({ message_type: "session_started" })).toEqual({ kind: "started" });
		expect(msg({ message_type: "partial_transcript", text: "hi" })).toEqual({ kind: "partial", text: "hi" });
		expect(msg({ message_type: "committed_transcript", text: "hi" })).toEqual({ kind: "committed", text: "hi" });
		for (const type of ["auth_error", "quota_exceeded", "unaccepted_terms"]) expect(msg({ message_type: type, error: "x" })).toMatchObject({ kind: "error", fatal: true });
		expect(msg({ message_type: "rate_limited", error: "slow" })).toMatchObject({ kind: "error", fatal: false, message: "Transcription error: slow" });
		expect(msg({ message_type: "something_new" })).toBeUndefined();
		expect(parseSttMessage("not json")).toBeUndefined();
		expect(parseSttMessage("null")).toBeUndefined();
	});
	test("noise is not speech", () => {
		for (const t of ["", " ... ", "(coughs)", "[music]"]) expect(isMeaningful(t)).toBe(false);
		expect(isMeaningful("A")).toBe(true);
		for (const t of ["", "a", "um, uh", "(laughs)"]) expect(isRealSpeech(t)).toBe(false);
		for (const t of ["no", "wait a second"]) expect(isRealSpeech(t)).toBe(true);
	});
});

function fakeTimers() {
	let now = 0;
	const due = new Map<number, { at: number; fn: () => void }>();
	let id = 0;
	const timers: Timers = { set: (fn, ms) => (due.set(++id, { at: now + ms, fn }), id), clear: (h) => void due.delete(h as number) };
	const advance = (ms: number) => {
		now += ms;
		for (const [k, t] of due) if (t.at <= now && due.delete(k)) t.fn();
	};
	return { timers, advance, pending: () => due.size };
}

describe("utteranceJoiner", () => {
	const setup = () => {
		const sent: string[] = [];
		const clock = fakeTimers();
		return { sent, ...clock, join: utteranceJoiner((t) => sent.push(t), clock.timers) };
	};
	test("joins segments across a pause, sends after the grace", () => {
		const { sent, advance, join } = setup();
		join.committed("I think");
		expect(join.held).toBe("I think");
		advance(UTTERANCE_GRACE_MS - 1);
		join.partial("it is");
		advance(UNCOMMITTED_WAIT_MS - 1);
		expect(sent).toEqual([]);
		join.committed("it is blue (cough)");
		advance(UTTERANCE_GRACE_MS);
		expect(sent).toEqual(["I think it is blue"]);
		expect(join.held).toBe("");
	});
	test("waits longer when stopped mid-sentence", () => {
		const { sent, advance, join } = setup();
		join.committed("It is blue because");
		advance(UNFINISHED_GRACE_MS - 1);
		expect(sent).toEqual([]);
		advance(1);
		expect(sent).toEqual(["It is blue because"]);
		// After noise and after a dropped socket too.
		join.committed("well, um");
		join.committed("(cough)");
		advance(UNFINISHED_GRACE_MS - 1);
		join.interrupted();
		advance(UNFINISHED_GRACE_MS - 1);
		expect(sent).toHaveLength(1);
		advance(1);
		expect(sent.at(-1)).toBe("well, um");
		expect(UNCOMMITTED_WAIT_MS).toBeGreaterThan(UNFINISHED_GRACE_MS);
	});
	test("sends at once when asked with nothing under way", () => {
		const { sent, advance, join, pending } = setup();
		expect(join.sendNow()).toBe(false);
		join.committed("yes");
		expect(join.sendNow()).toBe(false);
		expect(sent).toEqual(["yes"]);
		expect(pending()).toBe(0);
		advance(UNFINISHED_GRACE_MS);
		expect(sent).toHaveLength(1);
	});
	test("asked during speech, sends as soon as it is committed", () => {
		const { sent, advance, join, pending } = setup();
		join.committed("It is");
		join.partial("blue");
		expect(join.sendNow()).toBe(true);
		// Asked once: a second press asks for no other commit, and more partials don't put it off.
		expect(join.sendNow()).toBe(false);
		join.partial("blue and");
		expect(sent).toEqual([]);
		join.committed("blue and");
		expect(sent).toEqual(["It is blue and"]);
		expect(pending()).toBe(0);
		advance(UNCOMMITTED_WAIT_MS);
		expect(sent).toHaveLength(1);
	});
	test("a commit that is late after being asked follows by itself, once", () => {
		const { sent, advance, join } = setup();
		join.committed("one");
		join.partial("two");
		join.sendNow();
		advance(SEND_NOW_WAIT_MS - 1);
		expect(sent).toEqual([]);
		advance(1);
		expect(sent).toEqual(["one"]);
		join.committed("two");
		expect(sent).toEqual(["one", "two"]);
		// The next answer waits as usual.
		join.committed("three");
		expect(sent).toHaveLength(2);
		advance(UTTERANCE_GRACE_MS);
		expect(sent.at(-1)).toBe("three");
	});
	test("asked after the held text went without the speech still under way, sends that as soon as it is committed", () => {
		const { sent, advance, join } = setup();
		join.committed("one");
		join.partial("two");
		advance(UNCOMMITTED_WAIT_MS);
		expect(sent).toEqual(["one"]);
		expect(join.sendNow()).toBe(true);
		join.committed("two");
		expect(sent).toEqual(["one", "two"]);
	});
	test("asked when only a partial is heard, or the socket then drops", () => {
		const { sent, advance, join } = setup();
		join.partial("hello");
		expect(join.sendNow()).toBe(true);
		advance(SEND_NOW_WAIT_MS);
		expect(sent).toEqual([]);
		join.committed("hello");
		expect(sent).toEqual(["hello"]);
		join.committed("kept");
		join.partial("lost");
		join.sendNow();
		join.interrupted();
		expect(sent).toEqual(["hello", "kept"]);
	});
	test("noise is neither sent nor holds an answer back", () => {
		const { sent, advance, join } = setup();
		join.committed("...");
		advance(UTTERANCE_GRACE_MS);
		expect(sent).toEqual([]);
		join.committed("yes");
		join.partial(" ");
		advance(UTTERANCE_GRACE_MS);
		expect(sent).toEqual(["yes"]);
	});
	test("speech that is never committed, or a dropped socket, does not hold it for ever", () => {
		const { sent, advance, join } = setup();
		join.committed("one");
		join.partial("two");
		advance(UNCOMMITTED_WAIT_MS);
		join.committed("three");
		join.partial("four");
		join.interrupted();
		advance(UTTERANCE_GRACE_MS);
		expect(sent).toEqual(["one", "three"]);
		join.committed("five");
		join.cancel();
		advance(UNCOMMITTED_WAIT_MS);
		expect(sent).toHaveLength(2);
	});
});

test("looksUnfinished", () => {
	for (const t of ["I think,", "as follows:", "it is -", "well\u2014", "and then...", "so\u2026", "It is blue and", "Because.", "the", "I would, um.", "Hmm", "It depends on whether"]) expect([t, looksUnfinished(t)]).toEqual([t, true]);
	for (const t of ["", "Yes.", "No", "42", "It is blue.", "I don't know.", "Turn it on", "The second one", "What?", "a well-known fact"]) expect([t, looksUnfinished(t)]).toEqual([t, false]);
});

describe("spokenTracker", () => {
	const chat = (text: string, extra: object = {}) => ({ type: "user", role: "tutor", source: "chat", text, ...extra }) as SessionEvent;
	const said = (text: string, extra: object = {}) => chat(spokenMessage(text), { hidden: true, ...extra });
	const queued = (text: string, id: string) => ({ type: "user", role: "tutor", source: "steer", id, queued: true, after: true, hidden: true, text: spokenMessage(text) }) as SessionEvent;
	const texts = (t: ReturnType<typeof spokenTracker>) => t.lines.map((l) => l.text);
	test("lists the hidden spoken messages of the role, from a history and live", () => {
		const t = spokenTracker("tutor");
		t.reset([
			said("one", { ts: 5 }),
			chat("typed"),
			// Typed with the tags, a harness message, another role's.
			chat(spokenMessage("typed")),
			chat("Submitted answers", { hidden: true }),
			said("other", { role: "planner" }),
			queued("two", "s1"),
		]);
		expect(t.lines).toEqual([{ text: "one", ts: 5 }, { text: "two", ts: undefined }]);
		expect(t.event(said("three"))).toBe(true);
		expect(t.event({ type: "turn-start", role: "tutor", turn: 1 })).toBe(false);
		expect(t.event({ type: "steer-cancelled", role: "tutor", id: "s1" })).toBe(true);
		expect(texts(t)).toEqual(["one", "three"]);
		t.reset([]);
		expect(t.lines).toEqual([]);
	});
	test("follows clears and edits", () => {
		const t = spokenTracker("tutor");
		t.reset([said("one", { mid: "m1" }), chat("typed", { mid: "m2" }), said("two", { mid: "m3" })]);
		t.event({ type: "rewound", role: "planner", mid: "m1" });
		t.event({ type: "rewound", role: "tutor", mid: "gone" });
		expect(texts(t)).toEqual(["one", "two"]);
		// An edit of a typed message takes what was said after it.
		t.event({ type: "rewound", role: "tutor", mid: "m2" });
		expect(texts(t)).toEqual(["one"]);
		t.event({ type: "rewound", role: "tutor", mid: "m1", events: [said("rest")] });
		expect(texts(t)).toEqual(["rest"]);
		t.event({ type: "cleared", role: "planner" });
		expect(texts(t)).toEqual(["rest"]);
		t.event({ type: "cleared", role: "tutor" });
		expect(texts(t)).toEqual([]);
	});
});

test("spokenShown hides what was said before an open closed-book test", () => {
	const at = Date.parse("2026-01-01T10:00:00.000Z");
	const lines = [{ text: "before", ts: at - 1 }, { text: "no time" }, { text: "after", ts: at + 1 }];
	const open = { sessionId: "a", createdAt: new Date(at).toISOString() };
	expect(spokenShown(lines, undefined, "a")).toBe(lines);
	expect(spokenShown(lines, open, "a")).toEqual([lines[2]!]);
	// Another chat's test, an unknown chat or an unreadable time hide everything.
	expect(spokenShown(lines, open, "b")).toEqual([]);
	expect(spokenShown(lines, open, undefined)).toEqual([]);
	expect(spokenShown(lines, { createdAt: open.createdAt }, undefined)).toEqual([]);
	expect(spokenShown(lines, { sessionId: "a", createdAt: "?" }, "a")).toEqual([]);
});

describe("outbox", () => {
	test("keeps utterances over a lost connection, in order", async () => {
		let online = false;
		let drop = true;
		const sent: string[] = [];
		const errors: unknown[] = [];
		const box = outbox(
			async (t) => {
				if (t === "b" && drop) {
					drop = false;
					online = false;
					throw new Error("connection lost");
				}
				if (t === "refused") throw new Error("no");
				sent.push(t);
			},
			() => online,
			(e) => errors.push(e),
		);
		await box.add("a");
		await box.add("b");
		expect(sent).toEqual([]);
		online = true;
		await box.flush();
		expect(sent).toEqual(["a"]);
		expect(box.pending).toBe(1);
		online = true;
		await box.add("refused");
		await box.add("c");
		expect(sent).toEqual(["a", "b", "c"]);
		expect(errors).toHaveLength(1);
	});
	test("cuts to the limit", async () => {
		let length = 0;
		await outbox(async (t) => (length = t.length), () => true, () => {}).add("x".repeat(MAX_SAY_CHARS + 5));
		expect(length).toBe(MAX_SAY_CHARS);
	});
});

describe("speechQueue", () => {
	const setup = (fail: string[] = []) => {
		const fetched: string[] = [];
		const played: string[] = [];
		const active: boolean[] = [];
		const errors: unknown[] = [];
		let finish: () => void = () => {};
		let stopped = 0;
		const clock = fakeTimers();
		const queue = speechQueue<string>({
			fetch: async (t) => {
				fetched.push(t);
				if (fail.includes(t)) throw new Error("boom");
				return t;
			},
			play: (a) => {
				played.push(a);
				let done!: () => void;
				const promise = new Promise<void>((r) => (done = r));
				finish = done;
				return { done: promise, stop: () => (stopped++, done()) };
			},
			onActive: (a) => active.push(a),
			onError: (e) => errors.push(e),
			timers: clock.timers,
		});
		const advance = async (ms: number) => (clock.advance(ms), await tick());
		/** Ends the playing chunk, without sitting out a pause after it. */
		const end = async () => (finish(), await tick());
		return { queue, fetched, played, active, errors, end, advance, finish: async () => (await end(), await advance(BLOCK_PAUSE_MS)), stopped: () => stopped, timers: clock.pending };
	};
	test("plays in order and prefetches the next", async () => {
		const q = setup();
		q.queue.say("One.");
		q.queue.say("Two.");
		q.queue.say("Three.");
		await tick();
		expect(q.fetched).toEqual(["One.", "Two."]);
		expect(q.played).toEqual(["One."]);
		await q.finish();
		expect(q.fetched).toEqual(["One.", "Two.", "Three."]);
		await q.finish();
		await q.finish();
		expect(q.played).toEqual(["One.", "Two.", "Three."]);
		expect(q.active).toEqual([true, false]);
	});
	test("a failed chunk is reported and the rest goes on", async () => {
		const q = setup(["Bad."]);
		q.queue.say("Bad.");
		q.queue.say("Good.");
		await tick();
		expect(q.errors).toHaveLength(1);
		expect(q.played).toEqual(["Good."]);
		expect(q.timers()).toBe(0);
	});
	test("stop silences and forgets, and it can speak again", async () => {
		const q = setup();
		q.queue.say("One.");
		q.queue.say("Two.");
		await tick();
		q.queue.stop();
		expect(q.stopped()).toBe(1);
		expect(q.queue.active).toBe(false);
		q.queue.say("New.");
		await tick();
		expect(q.played).toEqual(["One.", "New."]);
		expect(q.queue.active).toBe(true);
	});
	test("pauses between blocks, not within one or after the last", async () => {
		const q = setup();
		const long = "x".repeat(130);
		q.queue.say(`${long}\nTwo.`);
		await tick();
		await q.end();
		// The rest of the first block follows at once.
		expect(q.played).toHaveLength(2);
		expect(q.timers()).toBe(0);
		await q.end();
		expect(q.fetched).toContain("Two.");
		expect(q.queue.active).toBe(true);
		await q.advance(BLOCK_PAUSE_MS - 1);
		expect(q.played).toHaveLength(2);
		await q.advance(1);
		expect(q.played.at(-1)).toBe("Two.");
		await q.end();
		expect(q.timers()).toBe(0);
		expect(q.active).toEqual([true, false]);
	});
	test("stop during a pause ends it at once", async () => {
		const q = setup();
		q.queue.say("One.\nTwo.");
		await tick();
		await q.end();
		expect(q.timers()).toBe(1);
		q.queue.stop();
		expect(q.timers()).toBe(0);
		expect(q.queue.active).toBe(false);
		q.queue.say("New.");
		await tick();
		await q.advance(BLOCK_PAUSE_MS);
		expect(q.played).toEqual(["One.", "New."]);
		expect(q.queue.active).toBe(true);
	});
	test("stop while fetching plays nothing", async () => {
		const q = setup();
		q.queue.say("One.");
		q.queue.stop();
		await tick();
		expect(q.played).toEqual([]);
	});
});

test("status, backoff and duration", () => {
	const base = { connection: "live" as const, speaking: false, thinking: false, muted: false };
	expect(callStatus(base)).toBe("listening");
	expect(callStatus({ ...base, muted: true })).toBe("muted");
	expect(callStatus({ ...base, muted: true, thinking: true })).toBe("thinking");
	expect(callStatus({ ...base, speaking: true, thinking: true })).toBe("speaking");
	expect(callStatus({ ...base, connection: "reconnecting" })).toBe("reconnecting");
	expect(callStatus({ ...base, connection: "connecting" })).toBe("connecting");
	expect([0, 4, 5].map(reconnectDelay)).toEqual([500, 8000, undefined]);
	expect([callDuration(65_000), callDuration(3_723_000), callDuration(-1)]).toEqual(["1:05", "1:02:03", "0:00"]);
});
