// The server side: metalearn embedded in a host process (startMetalearn) and the learning workspaces as an upstream
// server extension (learnPage).

export type { ApiUsage } from "@get-ouroboros/ouroboros-core";
export { type Metalearn, type MetalearnOptions, startMetalearn } from "./embed.ts";
export { learnPage, type LearnPage, type LearnPageOptions } from "./page.ts";
