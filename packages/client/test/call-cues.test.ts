import { describe, expect, test } from "bun:test";
import { type CallCue, callCues } from "../src/call-cues.ts";
import type { CallStatus, Timers } from "../src/voice-call.ts";

function setup() {
	let now = 0;
	let id = 0;
	const due = new Map<number, { at: number; fn: () => void }>();
	const timers: Timers = { set: (fn, ms) => (due.set(++id, { at: now + ms, fn }), id), clear: (h) => void due.delete(h as number) };
	/** Runs the timers in order, including those they set. */
	const advance = (ms: number) => {
		const until = now + ms;
		for (;;) {
			const next = [...due].filter(([, t]) => t.at <= until).toSorted((a, b) => a[1].at - b[1].at)[0];
			if (!next) break;
			due.delete(next[0]);
			now = next[1].at;
			next[1].fn();
		}
		now = until;
	};
	const played: CallCue[] = [];
	const cues = callCues({ play: (cue) => played.push(cue), timers });
	let muted = false;
	const show = (status: CallStatus, opts: { muted?: boolean; talking?: boolean } = {}) => {
		muted = opts.muted ?? muted;
		cues.update({ status, muted, talking: opts.talking ?? false });
	};
	/** Shows a status long enough to settle. */
	const settle = (status: CallStatus, opts?: { muted?: boolean; talking?: boolean }) => {
		show(status, opts);
		advance(1500);
	};
	/** What was played since last asked. */
	const heard = () => played.splice(0);
	return { cues, show, settle, advance, heard, pending: () => due.size };
}

/** A call that is on, in `status`. */
function on(status: CallStatus = "listening") {
	const s = setup();
	s.settle("listening");
	if (status !== "listening") s.settle(status);
	s.heard();
	return s;
}

describe("callCues", () => {
	test("connected at once, whatever the call is doing", () => {
		for (const status of ["listening", "speaking", "thinking", "muted"] as const) {
			const { show, heard } = setup();
			show("connecting");
			expect(heard()).toEqual([]);
			show(status);
			expect(heard()).toEqual(["connected"]);
		}
	});
	test("a change sounds once it lasts; the same again does nothing", () => {
		const { show, advance, heard, pending } = on();
		show("thinking");
		advance(200);
		show("thinking");
		advance(99);
		expect(heard()).toEqual([]);
		advance(1);
		expect(heard()).toEqual(["sent"]);
		show("thinking");
		expect([heard(), pending()]).toEqual([[], 1]);
	});
	test("a flicker is silent; a third status restarts the wait", () => {
		const { show, advance, heard } = on("thinking");
		show("listening");
		advance(299);
		show("thinking");
		advance(1000);
		expect(heard()).toEqual([]);
		show("listening");
		advance(200);
		show("speaking");
		advance(299);
		show("listening");
		advance(299);
		expect(heard()).toEqual([]);
		advance(1);
		expect(heard()).toEqual(["turn"]);
	});
	test("the turn comes back after thinking or speaking", () => {
		for (const from of ["thinking", "speaking"] as const) {
			const { settle, heard } = on(from);
			settle("listening");
			expect(heard()).toEqual(["turn"]);
		}
	});
	test("never sounds the turn over the learner", () => {
		const { settle, heard } = on("speaking");
		settle("listening", { talking: true });
		expect(heard()).toEqual([]);
		// Talking by the time it settles counts too.
		const s = on("speaking");
		s.show("listening");
		s.show("listening", { talking: true });
		s.advance(300);
		expect(s.heard()).toEqual([]);
	});
	test("sent from listening or muted; speaking says itself", () => {
		const { settle, heard } = on();
		settle("thinking");
		expect(heard()).toEqual(["sent"]);
		settle("speaking");
		settle("thinking");
		expect(heard()).toEqual([]);
		settle("muted", { muted: true });
		heard();
		settle("thinking");
		expect(heard()).toEqual(["sent"]);
	});
	test("muted on the learner's turn says they can't be heard", () => {
		for (const from of ["thinking", "speaking"] as const) {
			const { show, settle, advance, heard } = on(from);
			show(from, { muted: true });
			expect(heard()).toEqual(["muted"]);
			advance(1000);
			settle("muted");
			expect(heard()).toEqual(["muted"]);
		}
	});
	test("mute and unmute sound at once, and only once", () => {
		const { show, settle, advance, heard } = on();
		show("muted", { muted: true });
		expect(heard()).toEqual(["muted"]);
		advance(1000);
		expect(heard()).toEqual([]);
		show("listening", { muted: false });
		expect(heard()).toEqual(["unmuted"]);
		advance(1000);
		expect(heard()).toEqual([]);
		// Pressed while the turn coming back has not settled.
		settle("thinking");
		heard();
		show("listening");
		advance(100);
		show("muted", { muted: true });
		advance(1000);
		expect(heard()).toEqual(["muted"]);
	});
	test("reconnecting only when it lasts, then connected", () => {
		const { show, advance, heard } = on();
		show("reconnecting");
		advance(1499);
		expect(heard()).toEqual([]);
		advance(1);
		expect(heard()).toEqual(["reconnecting"]);
		show("thinking");
		advance(300);
		expect(heard()).toEqual(["connected"]);
	});
	test("a short reconnect keeps the status from before it", () => {
		const { show, settle, advance, heard } = on("thinking");
		show("reconnecting");
		advance(1000);
		settle("listening");
		expect(heard()).toEqual(["turn"]);
	});
	test("pulses while thinking", () => {
		const { show, advance, heard } = on();
		show("thinking");
		advance(300);
		heard();
		advance(2999);
		show("thinking");
		expect(heard()).toEqual([]);
		advance(1);
		expect(heard()).toEqual(["thinking"]);
		advance(6000);
		expect(heard()).toEqual(["thinking", "thinking"]);
	});
	test("the pulse stops at once when the status changes or the learner talks", () => {
		const { show, advance, heard } = on("thinking");
		advance(3000);
		heard();
		show("thinking", { talking: true });
		advance(10_000);
		expect(heard()).toEqual([]);
		show("thinking");
		advance(2999);
		expect(heard()).toEqual([]);
		advance(1);
		expect(heard()).toEqual(["thinking"]);
		advance(2900);
		show("listening");
		advance(200);
		expect(heard()).toEqual([]);
		// Back before it settled: a full interval again.
		show("thinking");
		advance(2999);
		expect(heard()).toEqual([]);
		advance(1);
		expect(heard()).toEqual(["thinking"]);
	});
	test("problems sound at most every five seconds", () => {
		const { cues, advance, heard } = on();
		cues.problem();
		cues.problem();
		advance(4999);
		cues.problem();
		expect(heard()).toEqual(["problem"]);
		advance(1);
		cues.problem();
		expect(heard()).toEqual(["problem"]);
	});
	test("nothing after stop", () => {
		const { cues, show, advance, heard, pending } = on("thinking");
		cues.problem();
		show("listening");
		heard();
		cues.stop();
		expect(pending()).toBe(0);
		show("muted", { muted: true });
		cues.problem();
		advance(10_000);
		expect([heard(), pending()]).toEqual([[], 0]);
	});
});
