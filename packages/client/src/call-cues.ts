// The voice call's sound cues: which one to play, and when, so a learner not looking at the screen can tell the call's
// states apart. DOM-free: playback and timers are passed in (the sounds themselves are the web package's).

import { type CallStatus, realTimers, type Timers } from "./voice-call.ts";

export type CallCue = "connected" | "sent" | "thinking" | "turn" | "muted" | "unmuted" | "reconnecting" | "problem" | "ended";

/** A routine reconnect recovers sooner than this, and is not worth a sound. */
const RECONNECTING_SETTLE_MS = 1500;
/** The status flickers, e.g. between a message being sent and the tutor's turn starting. */
const SETTLE_MS = 300;
/** Between the pulses that say the tutor is still thinking. */
const THINKING_PULSE_MS = 3000;
const PROBLEM_GAP_MS = 5000;

/** The tutor has the floor. */
const tutors = (status: CallStatus) => status === "thinking" || status === "speaking";

export function callCues({ play, timers = realTimers }: { play: (cue: CallCue) => void; timers?: Timers }) {
	/** The last status that lasted: cues follow the changes between these. */
	let settled: CallStatus = "connecting";
	let current: CallStatus = "connecting";
	let muted = false;
	let talking = false;
	/** Muting already said the learner can't be heard on their turn. */
	let toldMuted = false;
	let settling: unknown;
	let pulse: unknown;
	let quiet: unknown;
	let stopped = false;

	const cueFor = (from: CallStatus, to: CallStatus): CallCue | undefined => {
		if (to === "reconnecting") return "reconnecting";
		if (from === "connecting" || from === "reconnecting") return "connected";
		if (to === "thinking") return from === "speaking" ? undefined : "sent";
		if (!tutors(from)) return;
		// Never over the learner, who barged in or took the answer back.
		if (to === "listening") return talking ? undefined : "turn";
		if (to === "muted") return toldMuted ? undefined : "muted";
		// Speaking: the voice is the cue.
	};
	/** Pulses while the tutor keeps thinking and the learner is quiet. */
	const keepPulsing = () => {
		if (settled !== "thinking" || current !== "thinking" || talking) {
			if (pulse !== undefined) timers.clear(pulse);
			pulse = undefined;
		} else {
			pulse ??= timers.set(() => {
				pulse = undefined;
				play("thinking");
				keepPulsing();
			}, THINKING_PULSE_MS);
		}
	};
	const settle = () => {
		settling = undefined;
		const cue = cueFor(settled, current);
		settled = current;
		if (cue) play(cue);
		keepPulsing();
	};
	const unsettle = () => {
		if (settling !== undefined) timers.clear(settling);
		settling = undefined;
	};

	return {
		/** Takes what the call shows now; called often, so the same again does nothing. `talking`: something not sent yet. */
		update(next: { status: CallStatus; muted: boolean; talking: boolean }) {
			if (stopped) return;
			talking = next.talking;
			const changed = next.status !== current;
			current = next.status;
			if (tutors(current)) toldMuted = false;
			if (next.muted !== muted) {
				muted = next.muted;
				// Pressed on the learner's turn (perhaps one not settled yet): the status needs not say it again.
				toldMuted = muted && current === "muted";
				play(muted ? "muted" : "unmuted");
			}
			if (changed) {
				unsettle();
				if (current !== settled) {
					if (settled === "connecting") settle();
					else settling = timers.set(settle, current === "reconnecting" ? RECONNECTING_SETTLE_MS : SETTLE_MS);
				}
			}
			keepPulsing();
		},
		/** Something went wrong that the call goes on despite; several in a row sound once. */
		problem() {
			if (stopped || quiet !== undefined) return;
			play("problem");
			quiet = timers.set(() => (quiet = undefined), PROBLEM_GAP_MS);
		},
		/** Nothing plays after this. */
		stop() {
			stopped = true;
			unsettle();
			for (const timer of [pulse, quiet]) if (timer !== undefined) timers.clear(timer);
			pulse = quiet = undefined;
		},
	};
}
