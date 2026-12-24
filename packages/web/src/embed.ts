// Embedding entry for the page side: registers metalearn's state, panels and widgets on upstream's page. The host
// imports upstream's page entry first (`@get-ouroboros/ouroboros-web/page`, so its stylesheet comes first in the
// cascade), then calls initMetalearn() once, before any message arrives (the WebSocket opens asynchronously).
//
// brand.css (the teal accent) is deliberately not imported here: it is metalearn's own look, so only packages/web/src/main.ts, the
// standalone page, loads it. The widgets' and panels' CSS modules come with their TS imports. The sidebar's group label is page chrome too, set in packages/web/src/main.ts.
// An embedder wanting the accent imports "@get-ouroboros/metalearn-web/brand.css" after upstream's stylesheet.

import { initCall } from "./call.ts";
import { initCourseSidebar } from "./courses.ts";
import { initDemo } from "./demo.ts";
import { initPlan } from "./plan.ts";
import { initState } from "@get-ouroboros/metalearn-client";
import { initWidgets } from "./widgets.ts";
import { initWorkspace } from "./workspace.ts";
import { initWorkspaces } from "./workspaces.ts";

// Opt-in page chrome, like the group label: initMetalearn() does not call it. The standalone page (main.ts) does;
// an embedder that keeps its own sidebar grouping leaves it out.
export { initCourseSidebar };

let started = false;

/** Registers metalearn on the page. Safe to call more than once: later calls do nothing. */
export function initMetalearn(): void {
	if (started) return;
	started = true;
	// The store first: the panels and widgets subscribe to it.
	initState();
	// The lobby card and the plan card (in the chat) and the Workspace panel (its header button is the only one).
	initWorkspaces();
	initWorkspace();
	initWidgets();
	initPlan();
	// The composer's /demo command (example VM exercises).
	initDemo();
	// Voice calls with the tutor (the composer's Call button and the call bar).
	initCall();
}
