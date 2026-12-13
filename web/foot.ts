// Pane foots shared by metalearn's modules: upstream's setPaneFoot keeps one element per role, so removing it
// (`setPaneFoot(role, undefined)`) would also remove another module's element that replaced ours. Each module claims
// and releases the foot with its own element, and a release only clears the foot while that element still holds it.

import type { Role } from "@get-ouroboros/ouroboros-protocol";
import { setPaneFoot } from "@get-ouroboros/ouroboros-web/src/extend.ts";

const owners = new Map<Role, HTMLElement>();

/** Whether `el` is the role's foot now. */
export const holdsFoot = (role: Role, el: HTMLElement) => owners.get(role) === el;

/** Makes `el` the role's foot (moving it from another role, replacing another module's element). */
export function claimFoot(role: Role, el: HTMLElement) {
	if (holdsFoot(role, el)) return;
	for (const [r, e] of owners) if (e === el) owners.delete(r);
	owners.set(role, el);
	setPaneFoot(role, el);
}

/** Removes the role's foot if `el` still holds it; otherwise leaves the foot alone. */
export function releaseFoot(role: Role, el: HTMLElement) {
	if (!holdsFoot(role, el)) return;
	owners.delete(role);
	setPaneFoot(role, undefined);
}
