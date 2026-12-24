// What the learner said aloud to answer a widget: in a voice call the answer is speech, not the form, so the card shows
// the transcript of it. No DOM involved.

import type { Widget } from "@get-ouroboros/metalearn-protocol";
import type { SpokenLine } from "./voice-call.ts";

/**
 * The texts of the lines said for `widget`: in its own chat (the lines are of `sessionId`), after it was shown and, once
 * it is graded, up to the grade. None for a widget answered on screen, submitted or replaced, or when that can't be told.
 */
export function spokenAnswer(widget: Pick<Widget, "sessionId" | "status" | "answers" | "createdAt" | "gradedAt">, lines: readonly SpokenLine[], sessionId: string | undefined): string[] {
	const { status, answers } = widget;
	if (status === "superseded" || status === "submitted" || answers || widget.sessionId === undefined || widget.sessionId !== sessionId) return [];
	// An unparseable time is NaN, which no line is after or before.
	const since = Date.parse(widget.createdAt);
	const until = status === "graded" ? Date.parse(widget.gradedAt ?? "") : Infinity;
	return lines.filter((l) => l.ts !== undefined && l.ts > since && l.ts <= until).map((l) => l.text);
}
