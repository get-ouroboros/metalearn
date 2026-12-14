// Where @get-ouroboros/metalearn-web's built page is, for the server (embed.ts) and the compile entry (compile.ts).

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The built page (`bun run build`) inside @get-ouroboros/metalearn-web, found through its package.json. */
export const metalearnWebDir = (): string => join(dirname(fileURLToPath(import.meta.resolve("@get-ouroboros/metalearn-web/package.json"))), "dist");
