// Page entry: upstream's page, unchanged, plus metalearn's (embed.ts): the lobby card (attachments, open a workspace),
// the course plan card in the lobby chat, the Workspace panel and the inline exam, question and exercise widgets in the
// tutor's chat.
//
// Upstream's main.ts is imported first so its global stylesheet comes first in the cascade, as it does in upstream's
// own build; the panels and handlers are registered right after (extend.ts allows either order). No message can
// arrive before then: the WebSocket opens asynchronously.

import "@get-ouroboros/ouroboros-web/src/main.ts";
// After upstream's stylesheet, so the teal accent wins the cascade.
import "./brand.css";
import { setSessionGroupLabel } from "@get-ouroboros/ouroboros-web/src/extend.ts";
import { initMetalearn } from "./embed.ts";

initMetalearn();
// No folder workspaces (the server sends no root), so every chat is in one sidebar group: the lobby and each
// learning workspace's chats, which run in different folders. Name the group for that, not "Current directory".
setSessionGroupLabel("Chats");
