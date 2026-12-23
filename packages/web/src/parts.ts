// Small DOM pieces shared by the lobby card and the Workspace panel. Everything the model or the learner wrote goes in as textContent.

import { el, flash, icon, ui } from "@get-ouroboros/ouroboros-web/ui";
import type { Phase, Verdict } from "@get-ouroboros/metalearn-protocol";
import { learn, openPlanner, PHASE_LABEL, percent, stripDataUrl, subscribe, VERDICT_LABEL } from "@get-ouroboros/metalearn-client";
import s from "./workspace.module.css";

export const DASH_ICON = { d: "M4.5 8h7" };
export const LINK_ICON = { d: "M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1" };

export const phaseBadge = (phase: Phase) => {
	const b = el("span", s.badge, PHASE_LABEL[phase]);
	b.dataset.phase = phase;
	return b;
};

/** A thin progress bar for a 0..1 fraction, readable by screen readers. */
export function progressBar(fraction: number, label: string): HTMLElement {
	const bar = el("div", s.bar);
	bar.setAttribute("role", "progressbar");
	bar.setAttribute("aria-label", label);
	bar.setAttribute("aria-valuemin", "0");
	bar.setAttribute("aria-valuemax", "100");
	bar.setAttribute("aria-valuenow", String(percent(fraction)));
	const fill = bar.appendChild(el("span"));
	fill.style.width = `${percent(fraction)}%`;
	return bar;
}

export function verdictChip(verdict: Verdict): HTMLElement {
	const chip = el("span", s.chip);
	chip.dataset.verdict = verdict;
	chip.append(icon(verdict === "correct" ? "check" : verdict === "incorrect" ? "cross" : DASH_ICON), document.createTextNode(VERDICT_LABEL[verdict]));
	return chip;
}

let fieldCounter = 0;
/** A label over a control, linked by id. */
export function field(label: string, control: HTMLInputElement | HTMLTextAreaElement, optional = false): HTMLElement {
	const id = `mlf${++fieldCounter}`;
	control.id = id;
	const box = el("div", s.field);
	const l = box.appendChild(el("label", null, label));
	l.htmlFor = id;
	if (optional) l.append(el("span", s.opt, " (optional)"));
	box.append(control);
	return box;
}

export const input = (type = "text") => {
	const i = el("input", s.input);
	i.type = type;
	return i;
};
export const textarea = (rows = 4) => {
	const t = el("textarea", s.area);
	t.rows = rows;
	return t;
};

/** A request's failure as text, also shown in upstream's header flash. */
export function failure(e: unknown): string {
	const message = e instanceof Error ? e.message : String(e);
	flash(message);
	return message;
}

/** Courses whose planner chat is being opened, shared by the sidebar and the Workspace panel so a second click does not send a second request. */
const revising = new Set<string>();
export const isRevising = (workspaceId: string) => revising.has(workspaceId);

/** Opens the course's Planner chat; `changed` redraws the caller's button when the request starts and ends. */
export async function reviseCourse(workspaceId: string, changed: () => void): Promise<void> {
	if (revising.has(workspaceId)) return;
	revising.add(workspaceId);
	changed();
	try {
		await openPlanner(workspaceId);
	} catch (e) {
		failure(e);
	} finally {
		revising.delete(workspaceId);
		changed();
	}
}

/** " Up to 10 MB each." for a drop zone's hint. */
export const sizeHint = () => ` Up to ${learn.maxFileBytes / 1024 / 1024} MB each.`;

/**
 * A drop zone with a "Choose files" button (the hidden picker's trigger) and depth-tracked drag highlighting.
 * The zone is marked `data-drop-target`: upstream's pane also takes dropped files for the composer, and ignores drags
 * and drops inside such an element (inert outside a pane).
 * `hint` is read again whenever the store changes, so a limit it names stays current. The zone is meant to be built once.
 */
export function fileDropZone(opts: { heading?: string; hint: () => string; compact?: boolean; onFiles: (files: File[]) => void }): HTMLElement {
	const drop = el("div", opts.compact ? `${s.drop} ${s.dropCompact}` : s.drop);
	if (opts.heading) drop.append(el("strong", null, opts.heading));
	const hint = drop.appendChild(el("p", s.muted, opts.hint()));
	subscribe(() => {
		const text = opts.hint();
		if (hint.textContent !== text) hint.textContent = text;
	});
	const picker = drop.appendChild(el("input"));
	picker.type = "file";
	picker.multiple = true;
	picker.hidden = true;
	const choose = drop.appendChild(el("button", ui.ghost, "Choose files"));
	choose.type = "button";
	choose.style.border = "1px solid var(--line-strong)";
	choose.addEventListener("click", () => picker.click());
	picker.addEventListener("change", () => {
		opts.onFiles([...(picker.files ?? [])]);
		picker.value = "";
	});
	drop.dataset.dropTarget = "";
	let depth = 0;
	drop.addEventListener("dragenter", (e) => {
		e.preventDefault();
		depth++;
		drop.dataset.over = "";
	});
	drop.addEventListener("dragover", (e) => {
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
	});
	drop.addEventListener("dragleave", () => {
		if (--depth <= 0) {
			depth = 0;
			delete drop.dataset.over;
		}
	});
	drop.addEventListener("drop", (e) => {
		e.preventDefault();
		depth = 0;
		delete drop.dataset.over;
		opts.onFiles([...(e.dataTransfer?.files ?? [])]);
	});
	return drop;
}

/** Reads a file as base64 (without the data: prefix), reporting progress as it goes. */
export function readBase64(file: File, onProgress: (fraction: number) => void = () => {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
		reader.onerror = () => reject(reader.error ?? new Error("Could not read the file."));
		reader.onload = () => {
			// A file whose base64 is over the browser's longest string (about 380 MB of file in Chrome) loads as nothing.
			if (file.size && !reader.result) reject(new Error("The file is too large for this browser to upload."));
			else resolve(stripDataUrl(String(reader.result)));
		};
		reader.readAsDataURL(file);
	});
}
