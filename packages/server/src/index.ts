// The server side: metalearn embedded in a host process (startMetalearn) and the learning workspaces as an upstream
// server extension (learnPage).

export type { ApiUsage } from "@get-ouroboros/ouroboros-core";
export type { HostLink } from "@get-ouroboros/ouroboros-protocol";
export { MAX_MESSAGE_BYTES } from "@get-ouroboros/ouroboros-server";
export { DEFAULTS, type CodeMode, type LearnStore } from "@get-ouroboros/metalearn-core";
export type { Effort, FeedbackEntry } from "@get-ouroboros/ouroboros-protocol";
export {
	type AuthenticateFn,
	type AuthorizeMessageFn,
	type CspFn,
	type EnvOption,
	type LinksFn,
	type Metalearn,
	type MetalearnOptions,
	type PageHeadersFn,
	type TutorFn,
	type UsageFn,
	startMetalearn,
} from "./embed.ts";
export { learnPage, voicePageCsp, type LearnPage, type LearnPageOptions, type VoiceOptions } from "./page.ts";
