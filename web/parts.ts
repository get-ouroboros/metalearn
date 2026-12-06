// Small DOM pieces shared by the Workspaces and Workspace panels. Everything the model or the learner wrote goes in as textContent.

import { el, icon } from "@get-ouroboros/ouroboros-web/src/dom.ts";
import { flash } from "@get-ouroboros/ouroboros-web/src/connection.ts";
import type { Phase, Verdict } from "../src/types.ts";
import { PHASE_LABEL, percent, VERDICT_LABEL } from "./learn.ts";
import s from "./workspace.module.css";

export const DASH_ICON = { d: "M4.5 8h7" };
export const LINK_ICON = { d: "M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1" };
export const BOOK_ICON = { d: "M2.5 3.5h4a1.5 1.5 0 0 1 1.5 1.5v8a1 1 0 0 0-1-1h-4.5zM13.5 3.5h-4A1.5 1.5 0 0 0 8 5v8a1 1 0 0 1 1-1h4.5z" };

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
