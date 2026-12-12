// Page entry: upstream's page, unchanged, plus metalearn's: the lobby card (attachments, open a workspace), the course plan card in the lobby chat, the
// Workspace panel and the inline exam, question and exercise widgets in the tutor's chat.
//
// Upstream's main.ts is imported first so its global stylesheet comes first in the cascade, as it does in upstream's
// own build; the panels and handlers are registered right after (extend.ts allows either order). No message can
// arrive before then: the WebSocket opens asynchronously.

import "@get-ouroboros/ouroboros-web/src/main.ts";
// After upstream's stylesheet, so the teal accent wins the cascade.
import "./brand.css";
import { setAgentGrouping, setSessionGroupLabel } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import { initPlan } from "./plan.ts";
import { initState } from "./state.ts";
import { initWidgets } from "./widgets.ts";
import { initWorkspace } from "./workspace.ts";
import { initWorkspaces } from "./workspaces.ts";

// The store first: the panels and widgets subscribe to it.
initState();
// The lobby card and the plan card (in the chat) and the Workspace panel (its header button is the only one).
initWorkspaces();
initWorkspace();
initWidgets();
initPlan();
// One role, the tutor, and it rarely spawns subagents: leave upstream's grouping by type.
setAgentGrouping((sub) => sub.type);
// No folder workspaces (the server sends no root), so every chat is in one sidebar group: the lobby and each
// learning workspace's chats, which run in different folders. Name the group for that, not "Current directory".
setSessionGroupLabel("Chats");
