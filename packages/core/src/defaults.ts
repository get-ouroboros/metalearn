// metalearn's name and model defaults.

import type { Effort } from "@get-ouroboros/ouroboros-protocol";

export { APP_NAME, TUTOR } from "@get-ouroboros/metalearn-protocol";

export const DEFAULTS = {
	// The tutor: one agent that reads the references, shows widgets and grades.
	tutor: { model: "claude-opus-5-5", effort: "medium" as Effort },
};

/** The port tried first (a free one is used when it is taken and --port was not given). */
export const DEFAULT_PORT = 4318;

/** How long a tutor turn whose prompts are all answered waits for background tasks still running (upstream's
 *  taskWaitMs) before stopping them. The tutor has no shell, so this is only a safety cap. */
export const TASK_WAIT_MS = 10 * 60 * 1000;
