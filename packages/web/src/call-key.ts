// The dialog that hands the learner's ElevenLabs API key to the server. The page keeps no copy of it.

import { el, ui } from "@get-ouroboros/ouroboros-web/ui";
import { ask } from "@get-ouroboros/metalearn-client";
import type { LearnServerMessage } from "@get-ouroboros/metalearn-protocol";
import s from "./call.module.css";

export type VoiceStatus = LearnServerMessage & { type: "learn.voiceStatus" };

/**
 * Asks for a key and saves it (`saved`: replacing one, so it can also be removed). Resolves with the server's status
 * after either, undefined when cancelled or `signal` aborted.
 */
export function keyDialog({ saved, signal }: { saved: boolean; signal: AbortSignal }): Promise<VoiceStatus | undefined> {
	if (signal.aborted) return Promise.resolve(undefined);
	const d = el("dialog", `${ui.dialog} ${s.dialog}`);
	d.setAttribute("aria-labelledby", "call-key-title");
	const title = d.appendChild(el("h2", null, saved ? "Change ElevenLabs API key" : "Add your ElevenLabs API key"));
	title.id = "call-key-title";
	d.append(el("p", s.hint, "The key is kept by metalearn's server in the operating system's secure storage, not in this page. During a call your voice and the tutor's words are sent to ElevenLabs."));
	const link = d.appendChild(el("p", s.hint)).appendChild(el("a", null, "Get an API key"));
	link.href = "https://elevenlabs.io/app/settings/api-keys";
	link.target = "_blank";
	link.rel = "noopener noreferrer";
	const form = d.appendChild(el("form"));
	const label = form.appendChild(el("label", null, "API key"));
	const input = label.appendChild(el("input", s.input));
	input.type = "password";
	input.autocomplete = "off";
	input.spellcheck = false;
	input.required = true;
	const error = form.appendChild(el("p", s.error));
	error.setAttribute("role", "alert");
	const actions = form.appendChild(el("div", s.actions));
	const remove = actions.appendChild(el("button", ui.ghost, "Remove saved key"));
	remove.type = "button";
	remove.hidden = !saved;
	actions.append(el("span", ui.spacer));
	const cancel = actions.appendChild(el("button", ui.ghost, "Cancel"));
	cancel.type = "button";
	const save = actions.appendChild(el("button", ui.primary, "Save"));
	save.type = "submit";

	return new Promise((resolve) => {
		let result: VoiceStatus | undefined;
		const close = () => d.close();
		signal.addEventListener("abort", close);
		d.addEventListener("close", () => {
			input.value = "";
			signal.removeEventListener("abort", close);
			d.remove();
			resolve(result);
		});
		const submit = async (request: () => Promise<VoiceStatus>) => {
			save.disabled = remove.disabled = true;
			error.textContent = "";
			try {
				result = await request();
				close();
			} catch (e) {
				error.textContent = e instanceof Error ? e.message : String(e);
				save.disabled = remove.disabled = false;
			}
		};
		cancel.addEventListener("click", close);
		remove.addEventListener("click", () => void submit(() => ask<VoiceStatus>({ type: "learn.removeVoiceKey" })));
		form.addEventListener("submit", (e) => {
			e.preventDefault();
			const key = input.value.trim();
			if (key) void submit(() => ask<VoiceStatus>({ type: "learn.setVoiceKey", key }));
		});
		document.body.append(d);
		d.showModal();
		input.focus();
	});
}
