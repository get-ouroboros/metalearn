// Generates build/entry.ts, the entry point of the single-file executable (`bun run compile`, `bun run
// compile:linux-x64`). See writeCompileEntry in @get-ouroboros/ouroboros-server. No `servers`: metalearn runs Claude
// models only, so no subprocess server is embedded and the entry imports src/index.ts alone.
//
// Usage: bun scripts/compile-entry.ts [<platform>-<arch>]  (default darwin-arm64)
// The target pins the embedded Claude Code CLI, whatever the host is, and must match `bun build --target=bun-<target>`.
// Its package (@anthropic-ai/claude-agent-sdk-<target>) is an optional dependency that bun installs for the host only;
// for another target, install it first with `bun install --os=<platform> --cpu=<arch>`.

import { existsSync } from "node:fs";
import { writeCompileEntry } from "@get-ouroboros/ouroboros-server/compile-entry";

const target = process.argv[2] ?? "darwin-arm64";
const [platform, arch] = target.split("-");
if (!platform || !arch || target.split("-").length !== 2) throw new Error(`target must be <platform>-<arch>, got ${target}`);

const root = `${import.meta.dir}/..`;
const cli = `@anthropic-ai/claude-agent-sdk-${platform}-${arch}`;
if (!existsSync(`${root}/node_modules/${cli}`)) {
	console.error(`${cli} is not installed. Run: bun install --os=${platform} --cpu=${arch}`);
	process.exit(1);
}
const files = await writeCompileEntry({ entry: `${root}/src/index.ts`, webDir: `${root}/packages/web/dist`, outFile: `${root}/build/entry.ts`, platform, arch });
console.log(`build/entry.ts: ${target}, embedded ${files.length} web files`);
