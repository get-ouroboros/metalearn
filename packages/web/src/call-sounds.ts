// The voice call's sound cues, synthesized (metalearn-client's call-cues.ts says which and when). Short and quiet, so
// they sit under speech and don't get transcribed; each is told apart by its shape.

import type { CallCue } from "@get-ouroboros/metalearn-client";

/** Pitch (Hz), start and length (ms), peak gain. */
type Note = [hz: number, at: number, ms: number, gain: number];

const CUES: Record<CallCue, { wave: OscillatorType; notes: Note[] }> = {
	// Rising, and the same falling.
	connected: { wave: "triangle", notes: [[440, 0, 130, 0.08], [659, 130, 220, 0.08]] },
	ended: { wave: "triangle", notes: [[659, 0, 130, 0.08], [440, 130, 220, 0.08]] },
	// One soft blip.
	sent: { wave: "sine", notes: [[1320, 0, 80, 0.05]] },
	// A very soft pulse: it repeats.
	thinking: { wave: "sine", notes: [[220, 0, 200, 0.03]] },
	// A ringing chime, its second note over the first.
	turn: { wave: "sine", notes: [[880, 0, 300, 0.06], [1175, 140, 340, 0.06]] },
	// A short low pair, down for off and up for on.
	muted: { wave: "sine", notes: [[392, 0, 90, 0.08], [262, 90, 130, 0.08]] },
	unmuted: { wave: "sine", notes: [[262, 0, 90, 0.08], [392, 90, 130, 0.08]] },
	// The same low note over and over.
	reconnecting: { wave: "triangle", notes: [[294, 0, 100, 0.07], [294, 150, 100, 0.07], [294, 300, 100, 0.07]] },
	// Two clashing pairs, falling.
	problem: { wave: "triangle", notes: [[233, 0, 180, 0.05], [247, 0, 180, 0.05], [175, 210, 250, 0.05], [185, 210, 250, 0.05]] },
};

const ATTACK_S = 0.012;

/** Plays a cue; returns how long it lasts (ms), 0 when it isn't played. */
export function playCue(ctx: AudioContext, cue: CallCue): number {
	if (ctx.state !== "running") {
		// Dropped: cues scheduled on a suspended context would all sound at once when it resumes.
		void ctx.resume().catch(() => {});
		return 0;
	}
	const { wave, notes } = CUES[cue];
	let length = 0;
	for (const [hz, at, ms, peak] of notes) {
		const from = ctx.currentTime + at / 1000;
		const to = from + ms / 1000;
		const osc = ctx.createOscillator();
		const gain = ctx.createGain();
		osc.type = wave;
		osc.frequency.value = hz;
		// Ramped from and to silence, or it clicks.
		gain.gain.setValueAtTime(0, from);
		gain.gain.linearRampToValueAtTime(peak, from + ATTACK_S);
		gain.gain.exponentialRampToValueAtTime(0.0001, to);
		gain.gain.linearRampToValueAtTime(0, to + 0.005);
		osc.connect(gain).connect(ctx.destination);
		osc.onended = () => gain.disconnect();
		osc.start(from);
		osc.stop(to + 0.01);
		length = Math.max(length, at + ms);
	}
	// A little over, for the output to drain.
	return length + 50;
}
