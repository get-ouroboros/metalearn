// Generates build/entry.ts, the entry point of the single-file executable (`bun run compile`).
// See writeCompileEntry in @get-ouroboros/ouroboros-server. No `servers`: metalearn runs Claude models only, so no
// subprocess server is embedded and the entry imports src/index.ts alone. The embedded Claude Code CLI is pinned to
// darwin-arm64 to match `--target=bun-darwin-arm64` in `bun run compile`, whatever the host is.

import { writeCompileEntry } from "@get-ouroboros/ouroboros-server/compile-entry";

const root = `${import.meta.dir}/..`;
const files = await writeCompileEntry({ entry: `${root}/src/index.ts`, webDir: `${root}/web/dist`, outFile: `${root}/build/entry.ts`, platform: "darwin", arch: "arm64" });
console.log(`build/entry.ts: embedded ${files.length} web files`);
