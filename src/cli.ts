// Command-line parsing, separate from index.ts so it can be tested.

import { parseArgs } from "node:util";
import { type Effort, EFFORTS, parseModelSpec } from "@get-ouroboros/ouroboros-server";
import { DEFAULT_PORT, DEFAULTS } from "./defaults.ts";

export { DEFAULT_PORT };

export const HELP = `Usage: metalearn [options]

Starts a local web UI for Socratic learning. Create a learning workspace in the
lobby chat, upload references (files, notes, links), take a placement quiz,
then learn with the Tutor, which shows exams, questions and exercises in the chat
and tracks your skill levels. Workspaces and sessions are kept under
$METALEARN_HOME (default ~/.metalearn). New releases are checked for every 6 hours;
set METALEARN_NO_UPDATE_CHECK=1 to turn that off.

Options:
  --model <spec>      tutor model (default claude:${DEFAULTS.tutor.model})
  --effort <level>    ${EFFORTS.join("|")} (default ${DEFAULTS.tutor.effort})
  --port <n>          port on 127.0.0.1 (default ${DEFAULT_PORT}, or a free port if taken)
  --yolo              skip permission prompts
  --no-run-code       the tutor cannot run code (no shell, no file writes)
  --no-sandbox        let the tutor run code without the OS sandbox (only for platforms where
                      the sandbox cannot run; commands are then limited by permission prompts only)
  --open              open the browser at startup
  -v, --version       print the version and exit
  -h, --help          show this help

Model specs: claude:<id> or a bare id.
`;

export class CliError extends Error {}

export interface CliConfig {
	/** `claude:<model id>`. */
	model: string;
	effort: Effort;
	port: number;
	/** --port was given: don't fall back to a free port. */
	portExplicit: boolean;
	yolo: boolean;
	/** The tutor's code running: sandboxed (default), unsandboxed (--no-sandbox) or off (--no-run-code). */
	code: "sandbox" | "open" | "off";
	open: boolean;
}

/** The configuration, or `help` / `version` when --help / --version was given (--help wins). */
export function parseCli(argv: string[]): { help: true } | { help: false; version: true } | ({ help: false; version: false } & CliConfig) {
	let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] };
	try {
		parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			options: { model: { type: "string" }, effort: { type: "string" }, port: { type: "string" }, yolo: { type: "boolean" }, open: { type: "boolean" }, "no-run-code": { type: "boolean" }, "no-sandbox": { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } },
		});
	} catch (e) {
		throw new CliError(`${(e as Error).message}\n\n${HELP}`);
	}
	const v = parsed.values;
	if (v.help) return { help: true };
	if (v.version) return { help: false, version: true };
	if (parsed.positionals.length) throw new CliError(`unexpected argument "${parsed.positionals[0]}"; metalearn takes only options\n\n${HELP}`);
	const { kind, model } = parseModelSpec(((v.model as string | undefined) ?? DEFAULTS.tutor.model).trim());
	if (kind !== "claude" || !model) throw new CliError(`--model: "${v.model}" is not a Claude model; use claude:<model id> or a bare Claude model id`);
	const effort = (v.effort as string | undefined) ?? DEFAULTS.tutor.effort;
	if (!EFFORTS.includes(effort as Effort)) throw new CliError(`--effort must be one of ${EFFORTS.join(", ")}`);
	const port = Number((v.port as string | undefined) ?? DEFAULT_PORT);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError("--port must be a port number");
	return { help: false, version: false, model: `claude:${model}`, effort: effort as Effort, port, portExplicit: v.port !== undefined, yolo: !!v.yolo, code: v["no-run-code"] ? "off" : v["no-sandbox"] ? "open" : "sandbox", open: !!v.open };
}

/** The arguments for the relaunched server after /restart: the same ones minus --open (the page is already open). */
export function relaunchArgs(argv: string[]): string[] {
	return argv.filter((a) => a !== "--open");
}
