// The composer's `/demo` command (Tutor pane): shows an example "vm" terminal exercise (git, k3s or a two-node k3s cluster)
// in the current workspace, to try the VM provisioning and its progress texts without waiting for the tutor to show one.
// No tool call shows it, so there is no card in the transcript: widgets.ts shows it as the foot of the tutor pane's log
// (the last element of the chat, below the messages) and removes it when another chat or workspace is opened.
// Dev only: the command exists while the server's learn.config says `demos` (a source checkout, not the release binary).
// Whether the server runs the VM is not known to the page; with --no-vm the server refuses and the error shows.

import { onServerMessage } from "@get-ouroboros/ouroboros-client";
import { addCommand } from "@get-ouroboros/ouroboros-web/extend";
import { ask, currentSessionId, currentSnapshot } from "@get-ouroboros/metalearn-client";
import { DEMOS, isDemo, TUTOR, type Demo, type LearnServerMessage } from "@get-ouroboros/metalearn-protocol";

const DEMO_CHOICES: { name: Demo; hint: string }[] = [
	{ name: "git", hint: "One VM with git, a repo to merge" },
	{ name: "k3s", hint: "One VM with k3s, create a deployment" },
	{ name: "cluster", hint: "Two VMs with k3s, schedule a pod on the worker" },
];

export function initDemo(): void {
	let remove: (() => void) | undefined;
	onServerMessage<LearnServerMessage & { type: "learn.config" }>("learn.config", (m) => {
		if (m.demos && !remove) remove = registerDemo();
		else if (!m.demos && remove) {
			remove();
			remove = undefined;
		}
	});
}

function registerDemo(): () => void {
	return addCommand({
		name: "/demo",
		hint: "Try a VM exercise: /demo git, k3s or cluster",
		arg: true,
		available: (role) => role === TUTOR,
		complete: (_role, typed) => DEMO_CHOICES.filter((c) => c.name.startsWith(typed.trim())),
		run: async ({ args }) => {
			const demo = args.trim().toLowerCase();
			if (!isDemo(demo)) throw new Error(`Choose a demo: ${DEMOS.join(", ")}.`);
			const workspaceId = currentSnapshot()?.workspace.id;
			if (!workspaceId) throw new Error("Open a course first: a demo exercise is shown in its tutor chat.");
			const sessionId = currentSessionId();
			if (!sessionId) throw new Error("No chat is open.");
			await ask({ type: "learn.demoExercise", workspaceId, sessionId, demo });
		},
	});
}
