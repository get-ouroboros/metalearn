import { describe, expect, test } from "bun:test";
import { MAX_SAY_CHARS, spokenMessage } from "@get-ouroboros/metalearn-protocol";
import type { SessionEvent } from "@get-ouroboros/ouroboros-protocol";
import type { SpeechSource } from "../src/voice.ts";
import { BLOCK_PAUSE_MS, callAnswers, callDuration, callStatus, isMeaningful, isRealSpeech, outbox, parseSttMessage, reconnectDelay, SEND_NOW_WAIT_MS, speechQueue, HEARD_AFTER_MS, spokenShown, spokenTracker, type Timers, FINISHED_GRACE_MS, UNCOMMITTED_WAIT_MS, UNFINISHED_GRACE_MS, UTTERANCE_GRACE_MS, utteranceJoiner, looksUnfinished } from "../src/voice-call.ts";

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
	test("waits less after the end of a sentence", () => {
		for (const text of ["It is blue.", "Why?", "No!", "He said \"no.\"", "\u9752\u3067\u3059\u3002", "\u300c\u9752\uff1f\u300d"]) {
			const { sent, advance, join } = setup();
			join.committed(text);
			advance(FINISHED_GRACE_MS - 1);
			expect([text, sent.length]).toEqual([text, 0]);
			advance(1);
			expect([text, sent.length]).toEqual([text, 1]);
		}
		// Trailing dots are no end.
		const { sent, advance, join } = setup();
		join.committed("And then..");
		advance(UTTERANCE_GRACE_MS);
		expect(sent).toEqual([]);
		expect([FINISHED_GRACE_MS, UTTERANCE_GRACE_MS, UNFINISHED_GRACE_MS]).toEqual([600, 1500, 3300]);
	});
	test("waits longer after a sentence that was hesitated over", () => {
		for (const [text, ms] of [
			["Uh, I think they're failing, uh, a clause.", UTTERANCE_GRACE_MS],
			["... because they're failing to act.", UTTERANCE_GRACE_MS],
			["\u2026 and failing.", UTTERANCE_GRACE_MS],
			["I think, um, B.", UTTERANCE_GRACE_MS],
			["It is \u044d-\u044d-\u044d blue.", UTTERANCE_GRACE_MS],
			["It is \u044d\u043c blue.", UTTERANCE_GRACE_MS],
			["Uh, clause 10.", FINISHED_GRACE_MS],
			["\u042d-\u044d-\u044d, B.", FINISHED_GRACE_MS],
			["A well-known fact.", FINISHED_GRACE_MS],
			["... because, um", UNFINISHED_GRACE_MS],
			["It is, uh, blue and", UNFINISHED_GRACE_MS],
		] as const) {
			const { sent, advance, join } = setup();
			join.committed(text);
			advance(ms - 1);
			expect([text, sent.length]).toEqual([text, 0]);
			advance(1);
			expect([text, sent.length]).toEqual([text, 1]);
		}
		expect(isRealSpeech("\u042d-\u044d-\u044d, \u044d\u043c")).toBe(false);
	});
	test("held, sends nothing until released; a reopened text goes first", () => {
		const { sent, advance, join } = setup();
		join.hold();
		join.committed("more.");
		advance(FINISHED_GRACE_MS * 3);
		join.reopen("first");
		expect([sent, join.held]).toEqual([[], "first more."]);
		// Its grace passed while held.
		join.release();
		expect(sent).toEqual(["first more."]);
		join.hold();
		join.reopen("again");
		join.release();
		advance(UTTERANCE_GRACE_MS);
		expect(sent.at(-1)).toBe("again");
		// "Send now" while held is kept.
		join.hold();
		join.committed("now");
		join.sendNow();
		expect(sent).toHaveLength(2);
		join.release();
		expect(sent.at(-1)).toBe("now");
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
	test("a replacement is listed instead of what it replaces", () => {
		const t = spokenTracker("tutor");
		const again = (text: string, extra: object = {}) => chat(spokenMessage(text, { replaces: true }), { hidden: true, ...extra });
		t.reset([said("zero"), said("one", { mid: "m1" }), chat("typed", { mid: "m2" })]);
		t.event(again("one two", { mid: "m3" }));
		expect(texts(t)).toEqual(["zero", "one two"]);
		t.event(again("one two three", { mid: "m4" }));
		expect(texts(t)).toEqual(["zero", "one two three"]);
		t.reset([said("one", { mid: "m1" }), again("one two", { mid: "m3" })]);
		expect(texts(t)).toEqual(["one two"]);
		// Editing the replacement away brings back what it replaced, which is still in the history.
		t.event({ type: "rewound", role: "tutor", mid: "m3" });
		expect(texts(t)).toEqual(["one"]);
		t.reset([again("alone")]);
		expect(texts(t)).toEqual(["alone"]);
	});
	test("keeps the widget a line was said about", () => {
		const t = spokenTracker("tutor");
		t.reset([chat(spokenMessage("B", { widgetId: 145 }), { hidden: true, ts: 1 })]);
		expect(t.lines).toStrictEqual([{ text: "B", ts: 1, widgetId: 145 }]);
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

/** callAnswers with a tutor, a server and a voice that the test drives. */
function setupAnswers() {
	const clock = fakeTimers();
	const said: [string, boolean][] = [];
	const spoken: string[] = [];
	/** The widget each message was said about, and what starts each text's playback. */
	const about: (number | undefined)[] = [];
	const starts: (() => void)[] = [];
	const sources: (SpeechSource | undefined)[] = [];
	const stops: { resolve: (stopped: boolean) => void; reject: (e: Error) => void }[] = [];
	const net = { online: true, fail: false };
	let release: (() => void) | undefined;
	let slow = false;
	const answers = callAnswers({
		say: async (text, { replaces, widgetId }) => {
			if (net.fail) throw new Error("no");
			if (slow) await new Promise<void>((r) => (release = r));
			said.push([text, replaces]);
			about.push(widgetId);
		},
		stopTurn: () => new Promise<boolean>((resolve, reject) => stops.push({ resolve, reject })),
		speak: (text, onStart, source) => (spoken.push(text), starts.push(onStart), sources.push(source)),
		isOnline: () => net.online,
		onError: () => {},
		onChange: () => {},
		timers: clock.timers,
	});
	/** Says `text` and waits until it is sent. */
	const utter = async (text: string) => {
		answers.committed(text);
		clock.advance(UNFINISHED_GRACE_MS);
		await tick();
	};
	/** Speech that starts while the tutor works. */
	const goOn = (text: string) => {
		answers.partial(text);
	};
	const decide = async (stopped: boolean) => {
		stops.at(-1)!.resolve(stopped);
		await tick();
	};
	/** The tutor shows a widget. */
	const show = (widgetId: number, atStart?: true) => answers.tutorSays({ kind: "shown", text: `Widget ${widgetId}.`, widgetId, atStart });
	/** The `i`th text read starts playing and goes on long enough to be heard. */
	const play = (i = starts.length - 1) => (starts[i]!(), clock.advance(HEARD_AFTER_MS));
	return { ...clock, answers, about, starts, sources, show, play, said, spoken, stops, net, utter, goOn, decide, holdSay: () => (slow = true), releaseSay: () => release!() };
}

describe("callAnswers", () => {
	const setup = setupAnswers;
	test("going on before the tutor answers stops its turn and sends the whole answer as a replacement", async () => {
		const { answers, said, stops, utter, goOn, decide, advance } = setup();
		await utter("It is blue.");
		goOn("or rather");
		expect(stops).toHaveLength(1);
		goOn("or rather green");
		expect(stops).toHaveLength(1);
		answers.committed("Or rather green.");
		advance(UNFINISHED_GRACE_MS);
		// Nothing goes before the server has said.
		expect(said).toEqual([["It is blue.", false]]);
		await decide(true);
		expect(said.at(-1)).toEqual(["It is blue. Or rather green.", true]);
		// The replacement can be replaced in turn, and after a plain answer the flag is gone.
		goOn("and yellow");
		await decide(true);
		expect(answers.held).toBe("It is blue. Or rather green.");
		answers.committed("And yellow.");
		advance(FINISHED_GRACE_MS);
		await tick();
		expect(said.at(-1)).toEqual(["It is blue. Or rather green. And yellow.", true]);
		answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Right." });
		await utter("Thanks.");
		expect(said.at(-1)).toEqual(["Thanks.", false]);
	});

	test("noise still gets the stopped answer sent again", async () => {
		const { answers, said, utter, goOn, decide, advance } = setup();
		await utter("yes");
		goOn("hm okay");
		await decide(true);
		answers.committed("(cough)");
		advance(UTTERANCE_GRACE_MS);
		await tick();
		expect(said).toEqual([["yes", false], ["yes", true]]);
		// Speech never committed neither.
		goOn("lost");
		await decide(true);
		advance(UNCOMMITTED_WAIT_MS);
		await tick();
		expect(said.at(-1)).toEqual(["yes", true]);
		expect(said).toHaveLength(3);
	});

	test("a short word heard only once it is committed takes the answer back too", async () => {
		const { answers, said, stops, utter, decide, advance } = setup();
		await utter("It is blue.");
		answers.partial("N");
		expect(stops).toHaveLength(0);
		answers.committed("(cough)");
		expect(stops).toHaveLength(0);
		answers.committed("B.");
		expect(stops).toHaveLength(1);
		advance(UNFINISHED_GRACE_MS);
		await tick();
		expect(said).toHaveLength(1);
		await decide(true);
		expect(said).toEqual([["It is blue.", false], ["It is blue. B.", true]]);
	});

	test("a turn that can't be stopped: what follows is a new message, in order", async () => {
		const { answers, said, utter, goOn, decide, advance } = setup();
		await utter("one");
		goOn("two");
		answers.committed("two");
		advance(UNFINISHED_GRACE_MS);
		expect(said).toHaveLength(1);
		await decide(false);
		expect(said).toEqual([["one", false], ["two", false]]);
	});

	test("a request that fails or times out counts as stopped: a duplicate beats no reply", async () => {
		const { said, stops, utter, goOn, advance } = setup();
		await utter("one");
		goOn("two");
		stops[0]!.reject(new Error("request learn.resumeSay timed out"));
		await tick();
		advance(UNCOMMITTED_WAIT_MS);
		await tick();
		expect(said.at(-1)).toEqual(["one", true]);
	});

	test("the window closes once the tutor says something, its turn ends or the connection drops", async () => {
		for (const close of [
			(a: ReturnType<typeof callAnswers>) => a.tutorSays({ kind: "feedback", widgetId: 1, text: "A question." }),
			(a: ReturnType<typeof callAnswers>) => a.turnEnded(undefined, false),
			(a: ReturnType<typeof callAnswers>) => a.disconnected(),
		]) {
			const { answers, stops, utter, goOn } = setup();
			await utter("one");
			close(answers);
			goOn("two");
			expect(stops).toHaveLength(0);
		}
	});

	test("an answer not yet with the server, or refused, is not taken back", async () => {
		const sending = setup();
		sending.holdSay();
		await sending.utter("one");
		sending.goOn("two");
		expect(sending.stops).toHaveLength(0);
		sending.releaseSay();
		await tick();
		sending.goOn("two more");
		expect(sending.stops).toHaveLength(1);

		const refused = setup();
		refused.net.fail = true;
		await refused.utter("one");
		refused.goOn("two");
		expect(refused.stops).toHaveLength(0);

		const offline = setup();
		offline.net.online = false;
		await offline.utter("one");
		offline.goOn("two");
		expect(offline.stops).toHaveLength(0);
		expect(offline.said).toEqual([]);
		offline.net.online = true;
		await offline.answers.flush();
		expect(offline.said).toEqual([["one", false]]);
	});

	test("a filler still being heard, and the speech \"Send now\" is waiting for, take nothing back", async () => {
		const { said, stops, utter, goOn } = setup();
		await utter("one");
		goOn("um");
		expect(stops).toHaveLength(0);

		// The commit is late: "one" goes by itself, and the rest follows as it was asked to.
		const late = setup();
		late.answers.committed("one");
		late.answers.partial("two");
		expect(late.answers.sendNow()).toBe(true);
		late.advance(SEND_NOW_WAIT_MS);
		await tick();
		late.answers.partial("two");
		late.answers.committed("two");
		await tick();
		expect(late.stops).toHaveLength(0);
		expect(late.said).toEqual([["one", false], ["two", false]]);
		expect(said).toHaveLength(1);
	});

	test("what the stopped turn wrote is not read, whether it ends before or after the answer", async () => {
		for (const before of [true, false]) {
			const { answers, spoken, utter, goOn, decide, advance } = setup();
			await utter("one");
			goOn("two");
			if (before) answers.turnEnded("Half a", true);
			await decide(true);
			if (!before) answers.turnEnded("Half a", true);
			expect(spoken).toEqual([]);
			// The whole answer goes again.
			advance(UNCOMMITTED_WAIT_MS);
			answers.turnEnded("Stopped by hand.", true);
			expect(spoken).toEqual(["Stopped by hand."]);
		}
		// After a drop the stopped turn's end never comes: a later turn stopped by hand is read.
		for (const decidedFirst of [true, false]) {
			const { answers, spoken, stops, net, utter, goOn, decide, advance } = setup();
			await utter("one");
			goOn("two");
			if (decidedFirst) await decide(true);
			net.online = false;
			answers.disconnected();
			if (!decidedFirst) stops[0]!.reject(new Error("connection lost"));
			await tick();
			net.online = true;
			advance(UNCOMMITTED_WAIT_MS);
			answers.turnEnded("Stopped by hand.", true);
			expect(spoken).toEqual(["Stopped by hand."]);
		}
		// Not stopped: a turn that ended meanwhile is read, unless what is being said is then sent.
		for (const noise of [true, false]) {
			const { answers, spoken, utter, goOn, decide, advance } = setup();
			await utter("one");
			goOn("two");
			answers.turnEnded("Done.", false);
			expect(spoken).toEqual([]);
			await decide(false);
			expect(spoken).toEqual([]);
			answers.committed(noise ? "(cough)" : "two");
			advance(UTTERANCE_GRACE_MS);
			expect(spoken).toEqual(noise ? ["Done."] : []);
		}
	});

	test("hanging up sends an answer taken back, and nothing else unsent", async () => {
		const held = setup();
		await held.utter("one");
		held.goOn("two");
		await held.decide(true);
		held.answers.committed("two");
		held.answers.hangUp();
		expect(held.said).toEqual([["one", false], ["one two", true]]);
		held.advance(UNCOMMITTED_WAIT_MS);
		await tick();
		expect(held.said).toHaveLength(2);

		// While the server is still asked.
		const asked = setup();
		await asked.utter("one");
		asked.goOn("two");
		asked.answers.hangUp();
		await asked.decide(true);
		asked.advance(UNCOMMITTED_WAIT_MS);
		await tick();
		expect(asked.said).toEqual([["one", false], ["one", true]]);

		const plain = setup();
		await plain.utter("one");
		plain.answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Right." });
		plain.answers.committed("two");
		plain.answers.hangUp();
		plain.advance(UNFINISHED_GRACE_MS);
		expect(plain.said).toEqual([["one", false]]);
	});
});

describe("callAnswers and what the learner has heard", () => {
	const setup = setupAnswers;
	test("an answer says the widget last heard when it was begun: the widget shown while speaking is not it", async () => {
		const { answers, about, said, spoken, show, stops, decide, advance } = setup();
		show(145, true);
		answers.partial("Uh, I think");
		answers.committed("Uh, I think they're feeling, uh, gloss.");
		advance(UTTERANCE_GRACE_MS);
		await tick();
		answers.partial("because they're");
		await decide(false);
		answers.committed("... because they're failing to act upon their plan and such.");
		advance(UTTERANCE_GRACE_MS);
		await tick();
		// Begun before the tutor's mark and the next question arrive.
		answers.partial("Uh, clause");
		expect(stops).toHaveLength(2);
		answers.tutorSays({ kind: "feedback", widgetId: 1, text: "That's partly right." });
		show(146);
		await decide(false);
		expect(spoken).toEqual(["Widget 145."]);
		answers.committed("Uh, clause 10.");
		advance(FINISHED_GRACE_MS);
		await tick();
		expect(said.at(-1)).toEqual(["Uh, clause 10.", false]);
		expect(about).toEqual([145, 145, 145]);
		// What waited is dropped, and 146 stays unheard until the tutor is heard again.
		advance(UNCOMMITTED_WAIT_MS);
		expect(spoken).toEqual(["Widget 145."]);
		answers.committed("And then.");
		advance(FINISHED_GRACE_MS);
		await tick();
		expect(about.at(-1)).toBe(145);
		answers.turnEnded("Which clause was that?", false);
		answers.committed("Early.");
		advance(FINISHED_GRACE_MS);
		await tick();
		expect(about.at(-1)).toBe(145);
	});

	test("a widget is heard a moment after it starts playing, not when speech begins before that", async () => {
		const { answers, about, starts, show, play, advance } = setup();
		const answer = async (text: string) => {
			answers.committed(text);
			advance(UNFINISHED_GRACE_MS);
			await tick();
			// The tutor's turn is over: going on takes nothing back.
			answers.turnEnded(undefined, false);
		};
		show(1, true);
		show(2);
		starts[1]!();
		advance(HEARD_AFTER_MS - 1);
		answers.partial("Wait, no");
		advance(HEARD_AFTER_MS);
		await answer("Wait, no.");
		expect(about.at(-1)).toBe(1);
		// Silenced, it is heard once any later speech has played for that long.
		answers.turnEnded("Again.", false);
		starts.at(-1)!();
		advance(HEARD_AFTER_MS - 1);
		await answer("One.");
		expect(about.at(-1)).toBe(1);
		await answer("Two.");
		expect(about.at(-1)).toBe(2);
		// Speech begun just before a widget is heard keeps the old label, though the voice goes on.
		show(3);
		starts.at(-1)!();
		answers.partial("um");
		play();
		await answer("Three.");
		expect(about.at(-1)).toBe(2);
		await answer("Four.");
		expect(about.at(-1)).toBe(3);
	});

	test("feedback read before the next widget doesn't make it heard", async () => {
		const { answers, about, show, play, utter } = setup();
		show(1, true);
		answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Right." });
		show(2);
		play(1);
		await utter("yes");
		expect(about).toEqual([1]);
	});

	test("feedback on an earlier widget, its grade revised, doesn't make a newer one heard; the tutor asking again does", async () => {
		const { answers, about, starts, show, advance, utter } = setup();
		show(145, true);
		answers.partial("Uh, clause");
		show(146);
		await utter("Uh, clause 10.");
		answers.tutorSays({ kind: "feedback", widgetId: 1, text: "That's correct." });
		starts.at(-1)!();
		advance(HEARD_AFTER_MS);
		await utter("Improvement.");
		answers.turnEnded("Which step is skipped?", false);
		starts.at(-1)!();
		advance(HEARD_AFTER_MS);
		await utter("Check.");
		expect(about).toEqual([145, 145, 146]);
	});

	test("Skip makes the latest shown widget heard at once", async () => {
		const { answers, about, show, starts, utter } = setup();
		show(1, true);
		show(2);
		starts[0]!();
		answers.skipped();
		await utter("B.");
		expect(about).toEqual([2]);
	});

	test("an answer taken back and sent again, or sent on hanging up, keeps its widget", async () => {
		for (const end of ["send", "hang up", "hang up while asking"] as const) {
			const { answers, about, said, show, play, utter, goOn, decide, advance } = setup();
			show(1, true);
			await utter("one");
			// Heard while the learner was silent, then they go on.
			show(2);
			answers.disconnected();
			await utter("two");
			play();
			goOn("and three");
			if (end !== "hang up while asking") await decide(true);
			if (end === "send") advance(UNCOMMITTED_WAIT_MS);
			else answers.hangUp();
			await tick();
			expect([end, said.at(-1)![1], about]).toEqual([end, true, [1, 1, 1]]);
		}
	});

	test("what the tutor says waits while the learner speaks, and is read in order if nothing comes of it", () => {
		for (const nothing of [
			(c: ReturnType<typeof setup>) => c.answers.committed("(cough)"),
			(c: ReturnType<typeof setup>) => c.answers.committed(""),
			(c: ReturnType<typeof setup>) => c.answers.interrupted(),
			// Muted, or the commit is lost.
			(c: ReturnType<typeof setup>) => c.advance(UNCOMMITTED_WAIT_MS),
			(c: ReturnType<typeof setup>) => (c.answers.sendNow(), c.advance(UNCOMMITTED_WAIT_MS)),
		]) {
			const c = setup();
			c.answers.partial("something");
			c.show(1);
			c.answers.turnEnded("Take your time.", false);
			c.advance(UNCOMMITTED_WAIT_MS - 1);
			expect(c.spoken).toEqual([]);
			nothing(c);
			expect(c.spoken).toEqual(["Widget 1.", "Take your time."]);
			c.answers.tutorSays({ kind: "feedback", widgetId: 1, text: "More." });
			expect(c.spoken.at(-1)).toBe("More.");
			expect(c.pending()).toBe(0);
		}
	});

	test("what waited is dropped once what was said is sent, even with its end still under way", async () => {
		for (const send of [
			(c: ReturnType<typeof setup>) => c.advance(UNCOMMITTED_WAIT_MS),
			(c: ReturnType<typeof setup>) => (c.answers.sendNow(), c.advance(SEND_NOW_WAIT_MS)),
		]) {
			const c = setup();
			c.answers.committed("one");
			c.answers.partial("two");
			c.answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Wait for me." });
			send(c);
			await tick();
			expect(c.said).toEqual([["one", false]]);
			c.advance(UNCOMMITTED_WAIT_MS);
			expect(c.spoken).toEqual([]);
			c.answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Now." });
			expect(c.spoken).toEqual(["Now."]);
		}
	});

	test("\"Send now\" with a commit that never comes holds nothing back for ever, also while the server is asked", async () => {
		const c = setup();
		await c.utter("one");
		c.goOn("two");
		c.answers.committed("two");
		c.answers.partial("three");
		c.answers.sendNow();
		c.advance(SEND_NOW_WAIT_MS);
		await c.decide(true);
		await tick();
		c.advance(UNCOMMITTED_WAIT_MS);
		c.answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Heard you." });
		expect(c.spoken).toEqual(["Heard you."]);
	});

	test("each text says where on screen it is, also one that waited", async () => {
		const c = setup();
		c.show(1);
		c.answers.turnEnded("Think.", false, { turn: 3 });
		c.answers.partial("something");
		c.answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Right." });
		c.answers.turnEnded("Next.", false, { turn: 4 });
		c.answers.committed("(cough)");
		expect(c.sources).toEqual([{ widgetId: 1 }, { turn: 3 }, { widgetId: 1 }, { turn: 4 }]);
		// Also one whose turn ended while the server was asked about stopping it.
		await c.utter("one");
		c.goOn("two");
		c.answers.turnEnded("Late.", false, { turn: 5 });
		await c.decide(false);
		c.answers.committed("(cough)");
		expect([c.spoken.at(-1), c.sources.at(-1)]).toEqual(["Late.", { turn: 5 }]);
	});

	test("hanging up drops what waited", () => {
		const c = setup();
		c.answers.partial("something");
		c.answers.tutorSays({ kind: "feedback", widgetId: 1, text: "Never read." });
		c.answers.hangUp();
		c.advance(UNCOMMITTED_WAIT_MS);
		expect(c.spoken).toEqual([]);
		expect(c.pending()).toBe(0);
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
	test("says when a text starts playing, or fails to", async () => {
		const q = setup(["Bad."]);
		const started: string[] = [];
		q.queue.say("One.\nMore.", () => started.push("one"));
		q.queue.say("Bad.", () => started.push("bad"));
		q.queue.say("Two.", () => started.push("two"));
		await tick();
		expect(started).toEqual(["one"]);
		await q.finish();
		expect(started).toEqual(["one"]);
		await q.finish();
		expect(started).toEqual(["one", "bad", "two"]);
		q.queue.say("Three.", () => started.push("three"));
		q.queue.stop();
		await tick();
		expect(started).toHaveLength(3);
	});
	test("reports each chunk as it starts playing", async () => {
		const q = setup(["Bad."]);
		const chunks: string[] = [];
		q.queue.say("One.\nMore.", undefined, (t) => chunks.push(t));
		q.queue.say("Bad.", undefined, (t) => chunks.push(t));
		await tick();
		expect(chunks).toEqual(["One."]);
		await q.finish();
		expect(chunks).toEqual(["One.", "More."]);
		await q.finish();
		expect(chunks).toEqual(["One.", "More."]);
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
