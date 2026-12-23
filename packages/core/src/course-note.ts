// Tells the tutor what the learner changed in the course outside its chat (references, an applied plan revision), in a
// hidden note in front of its next turn: the conversation would otherwise not look again.

import { type Backend, turnOk } from "@get-ouroboros/ouroboros-protocol";
import type { LearnStoreApi } from "@get-ouroboros/metalearn-protocol";
import { courseChangesNote } from "./prompts.ts";
import { withMembers } from "./redact.ts";

/** The backend (a workspace tutor's) that lists the course changes its Claude conversation has not been told of, and
 *  records them as seen once a turn completed (a cancelled or failed one may not have reached the conversation, so they
 *  are sent again). A fresh conversation reads the course as it is, so it gets no note. Call `onSessionId` from the
 *  backend's own onSessionId option, as for noteExerciseSettings. */
export function noteCourseChanges(config: { store: LearnStoreApi; workspaceId: string }, startSessionId: string | undefined, onNotice?: (message: string) => void) {
	let sid = startSessionId;
	const { store, workspaceId } = config;
	return {
		onSessionId(id: string | undefined) {
			sid = id;
		},
		wrap<B extends Backend>(backend: B): B {
			const send: Backend["send"] = async (prompt, onEvent, images) => {
				// Read before sending: a change made during the turn is told at the next one.
				let text = prompt;
				let upTo: number;
				if (sid === undefined) upTo = store.courseChanges(workspaceId, 0).at(-1)?.id ?? 0;
				else {
					const seen = store.seenCourseChange(sid) ?? 0;
					const changes = store.courseChanges(workspaceId, seen);
					if (changes.length) text = `${courseChangesNote(changes)}\n\n${prompt}`;
					upTo = changes.at(-1)?.id ?? seen;
				}
				const result = await backend.send(text, onEvent, images);
				if (turnOk(result.stopReason) && sid !== undefined) {
					try {
						// By the id the conversation has now, which the turn may have changed.
						if (store.seenCourseChange(sid) !== upTo) store.setSeenCourseChange(sid, upTo);
					} catch (e) {
						onNotice?.(`Could not record the course changes: ${e instanceof Error ? e.message : String(e)}`);
					}
				}
				return result;
			};
			return withMembers(backend, { send });
		},
	};
}
