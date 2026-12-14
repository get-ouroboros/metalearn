// Keeps the tutor's idea of the exercise settings current. The Agent SDK records a conversation's system prompt at its
// first request and reuses it, so a change in the settings (an embedder's terminal() answer, vm, code) would never reach
// a chat that already started. Instead the tutor is told in a hidden note in front of its next turn.

import { type Backend, turnOk } from "@get-ouroboros/ouroboros-protocol";
import type { ExerciseSettings } from "@get-ouroboros/metalearn-protocol";
import { exerciseSettingsNote } from "./prompts.ts";
import { withMembers } from "./redact.ts";
import { currentExerciseSettings, realDir, scratchDir, type TutorBackendConfig } from "./tutor-backend.ts";

const same = (a: ExerciseSettings, b: ExerciseSettings) => a.code === b.code && a.vm === b.vm && a.hostTerminal === b.hostTerminal;

/** The backend (a workspace tutor's) that puts a note in front of a turn when the exercise settings differ from those its
 *  Claude conversation's prompt reflects (store.promptSettings), and records them once a turn completed (a cancelled or
 *  failed one may not have reached the conversation, so the note is sent again). Call `onSessionId` from the backend's
 *  own onSessionId option, so the note follows the conversation through resets, rewinds and forks. */
export function noteExerciseSettings(
	config: Pick<TutorBackendConfig, "store" | "code" | "vm" | "hostTerminal"> & { workspaceId: string },
	startSessionId: string | undefined,
	onNotice?: (message: string) => void,
) {
	let sid = startSessionId;
	const { store, workspaceId } = config;
	return {
		onSessionId(id: string | undefined) {
			sid = id;
		},
		wrap<B extends Backend>(backend: B): B {
			const send: Backend["send"] = async (prompt, onEvent, images) => {
				const current = currentExerciseSettings(config);
				let pending: ExerciseSettings | undefined;
				let text = prompt;
				// A fresh conversation's recorded prompt is built from the current settings: it needs no note.
				if (sid === undefined) pending = current;
				else {
					const stored = store.promptSettings(sid);
					if (!stored || !same(stored, current)) {
						text = `${exerciseSettingsNote(current, scratchDir(realDir(store.dirOf(workspaceId))))}\n\n${prompt}`;
						pending = current;
					}
				}
				const result = await backend.send(text, onEvent, images);
				if (pending && turnOk(result.stopReason) && sid !== undefined) {
					try {
						store.setPromptSettings(sid, pending);
					} catch (e) {
						onNotice?.(`Could not record the exercise settings: ${e instanceof Error ? e.message : String(e)}`);
					}
				}
				return result;
			};
			return withMembers(backend, { send });
		},
	};
}
