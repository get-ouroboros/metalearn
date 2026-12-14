// The pane foot (upstream's setPaneFoot) is one slot per role, shared by the plan card (plan.ts) and a demo widget's card
// (widgets.ts). This keeps who set it, so a module clears the foot only while it still holds its own element there.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { setPaneFoot } from "@get-ouroboros/ouroboros-web/extend";

const shown = new Map<Role, HTMLElement>();

/** Makes `el` the role's foot (an element is the foot of one role at a time). */
export function showFoot(role: Role, el: HTMLElement) {
	for (const [r, e] of shown) if (e === el && r !== role) shown.delete(r);
	shown.set(role, el);
	setPaneFoot(role, el);
}

/** Removes `el` from the role's foot; a no-op when another element took the foot since. */
export function hideFoot(role: Role, el: HTMLElement) {
	if (shown.get(role) !== el) return;
	shown.delete(role);
	setPaneFoot(role, undefined);
}
