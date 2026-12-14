// Generates the entry point of a single-file executable of an app that embeds metalearn (`bun build --compile`). Imports
// nothing heavy: only the entry generator, so it is cheap to load from a build script.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { type CompileEntryOptions as UpstreamOptions, writeCompileEntry as writeUpstream } from "@get-ouroboros/ouroboros-server/compile-entry";
import { metalearnWebDir } from "./web-dir.ts";

export interface CompileEntryOptions extends Omit<UpstreamOptions, "webDir"> {
	/** Built web UI directory (must contain index.html); every file in it is embedded. Default: the built page in
	 *  @get-ouroboros/metalearn-web (`bun run build` there); throws when it is not built. */
	webDir?: string;
}

/** Writes the single-file executable's entry to `outFile`: embeds the built page and the Claude Code CLI, then imports
 *  `entry`. Returns the embedded web file names. */
export async function writeCompileEntry(options: CompileEntryOptions): Promise<string[]> {
	const webDir = options.webDir ?? metalearnWebDir();
	if (!existsSync(join(webDir, "index.html"))) throw new Error(`${join(webDir, "index.html")} is missing; build the web UI first (bun run build)`);
	return writeUpstream({ ...options, webDir });
}
