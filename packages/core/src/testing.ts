// Test double for embedders and tests (@get-ouroboros/metalearn-core/testing; not in the main entry).
// A stand-in for the tutor's backend: answers every prompt with "ok" and reports a backend session id, like the real
// one. No CLI is started.
import type { AgentEvent, Backend, Effort, TurnResult } from "@get-ouroboros/ouroboros-protocol";
import { TUTOR } from "./defaults.ts";
import type { TutorBackendOptions } from "./tutor-backend.ts";

export class FakeTutor implements Backend {
	readonly kind = "claude" as const;
	readonly role = TUTOR;
	prompts: string[] = [];
	private sid: string | undefined;
	private effort: Effort | undefined;
	/** Events emitted before the reply on every turn. */
	extra: AgentEvent[] = [];
	constructor(readonly opts: TutorBackendOptions) {
		this.effort = opts.effort;
		this.sid = opts.resumeSessionId;
	}
	async listModels() {
		return [{ id: "claude-opus-5-5", name: "Opus" }];
	}
	getModel() {
		return this.opts.model;
	}
	async setModel() {}
	getEffort() {
		return this.effort;
	}
	async setEffort(effort: Effort) {
		this.effort = effort;
	}
	async send(prompt: string, onEvent: (e: AgentEvent) => void): Promise<TurnResult> {
		this.prompts.push(prompt);
		this.sid = "c-1";
		this.opts.onSessionId?.("c-1");
		for (const e of this.extra) onEvent(e);
		onEvent({ type: "text", text: "ok" });
		return { text: "ok", stopReason: "end_turn" };
	}
	async fork() {
		return this.sid && `fork-of-${this.sid}`;
	}
	async interrupt() {}
	async reset() {}
	async close() {}
}
