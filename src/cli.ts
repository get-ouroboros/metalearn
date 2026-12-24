// Command-line parsing, separate from index.ts so it can be tested.

import { parseArgs } from "node:util";
import { parseModelSpec } from "@get-ouroboros/ouroboros-core";
import { type Effort, EFFORTS } from "@get-ouroboros/ouroboros-protocol";
import { DEFAULT_PORT, DEFAULTS } from "@get-ouroboros/metalearn-core";

export { DEFAULT_PORT };

export const HELP = `Usage: metalearn [rc|remote-control|update] [options]

Starts a local web UI for Socratic learning. Plan a course with the
Planner in the lobby chat, create it, add references (files, notes, links), take a placement quiz,
then learn with the Tutor, which shows exams, questions and exercises in the chat
and tracks your skill levels. Workspaces and sessions are kept under
$METALEARN_HOME (default ~/.metalearn). New releases are checked for every 6 hours;
set METALEARN_NO_UPDATE_CHECK=1 to turn the automatic checks off.

Commands:
  update              download and install the latest release (a source checkout reports new upstream
                      commits instead); with --check, only check

Options:
  --model <spec>      tutor model: claude:<id> (default claude:${DEFAULTS.tutor.model}) or agy:<id> (Google
                      Antigravity; needs the agy CLI 1.5.5+, signed in; "agy models" lists the ids)
  --effort <level>    ${EFFORTS.join("|")} (default ${DEFAULTS.tutor.effort}); not used by agy models, whose id carries the effort
  --port <n>          port on 127.0.0.1 (default ${DEFAULT_PORT}, or a free port if taken)
  --yolo              skip permission prompts
  --no-run-code       the tutor cannot run code (no shell, no file writes)
  --no-vm             no terminal exercises in a Linux VM in the browser (on by default, also with --no-run-code)
  --no-voice          no voice calls (on by default; they need an ElevenLabs API key, entered in the page)
  --no-sandbox        let the tutor run code without the OS sandbox (only for platforms where
                      the sandbox cannot run; commands are then limited by permission prompts only)
  --open              open the browser at startup
  --remote            also serve the page to your tailnet over HTTPS via Tailscale, to use it from a
                      phone; prints the Phone URL and a QR code. Press r or send /rc in the page to turn it
                      on later; /rc off (or /remote-control off) turns it off. rc and remote-control are the same as --remote. Needs Tailscale on both devices
                      (same tailnet, MagicDNS and HTTPS certificates); anyone in the tailnet with the URL can use it
  --check             with update: only check for a new release, don't install it
  -v, --version       print the version and exit
  -h, --help          show this help

Model specs: claude:<id>, agy:<id> or a bare id (gemini-* ids run on agy).
`;

export class CliError extends Error {}

export interface CliConfig {
	/** The model spec to pass on: `claude:<model id>` or `agy:<model id>`. */
	model: string;
	effort: Effort;
	port: number;
	/** --port was given: don't fall back to a free port. */
	portExplicit: boolean;
	yolo: boolean;
	/** The tutor's code running: sandboxed (default), unsandboxed (--no-sandbox) or off (--no-run-code). */
	code: "sandbox" | "open" | "off";
	/** Terminal exercises in a Linux VM in the browser: on unless --no-vm (independent of --no-run-code). */
	vm: boolean;
	/** Voice calls with the tutor (ElevenLabs): on unless --no-voice. */
	voice: boolean;
	open: boolean;
	/** --remote (or a leading `rc` / `remote-control`): also serve the page to the tailnet through `tailscale serve`. */
	remote: boolean;
}

/** What to do: print the help (--help, which wins) or the version (--version), run `metalearn update`, or run the app. */
export type CliCommand = { kind: "help" } | { kind: "version" } | { kind: "update"; check: boolean } | ({ kind: "run" } & CliConfig);

export function parseCli(argv: string[]): CliCommand {
	let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] };
	try {
		parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			options: { model: { type: "string" }, effort: { type: "string" }, port: { type: "string" }, yolo: { type: "boolean" }, open: { type: "boolean" }, remote: { type: "boolean" }, check: { type: "boolean" }, "no-run-code": { type: "boolean" }, "no-vm": { type: "boolean" }, "no-voice": { type: "boolean" }, "no-sandbox": { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" } },
		});
	} catch (e) {
		throw new CliError(`${(e as Error).message}\n\n${HELP}`);
	}
	const v = parsed.values;
	if (v.help) return { kind: "help" };
	// Before --version, so `update --version 1.2.3` fails rather than printing the version.
	if (argv[0] === "update") {
		if (parsed.positionals.length > 1) throw new CliError(`update takes no arguments; got "${parsed.positionals[1]}"\n\n${HELP}`);
		const other = Object.keys(v).find((k) => k !== "check" && v[k] !== undefined);
		if (other) throw new CliError(`--${other} is not valid with \`metalearn update\`\n\n${HELP}`);
		return { kind: "update", check: !!v.check };
	}
	if (v.version) return { kind: "version" };
	if (v.check) throw new CliError(`--check is only valid with \`metalearn update\`\n\n${HELP}`);
	// `metalearn rc` / `remote-control` (upstream's spelling) is --remote; it must come first.
	const command = argv[0] === "rc" || argv[0] === "remote-control";
	const positionals = command ? parsed.positionals.slice(1) : parsed.positionals;
	if (positionals.length) throw new CliError(`unexpected argument "${positionals[0]}"; metalearn takes only options (and rc, remote-control or update first)\n\n${HELP}`);
	const { kind, model } = parseModelSpec(((v.model as string | undefined) ?? DEFAULTS.tutor.model).trim());
	// parseModelSpec reads "agy:" (no id) as a bare Claude id; refuse it like an empty model.
	if (/^(claude|agy):\s*$/.test(((v.model as string | undefined) ?? "").trim())) throw new CliError(`--model: "${v.model}" has no model id; use claude:<id> or agy:<id>`);
	if (!model) throw new CliError(`--model: "${v.model}" has no model id; use claude:<id> or agy:<id>`);
	// Upstream's AcpBackend lets only agy (not OpenCode) call the host's MCP tools, which the tutor needs.
	if (model.startsWith("opencode:")) throw new CliError(`--model: OpenCode models can't run the tutor yet (they can't call its tools); use claude:<id> or agy:<id>`);
	// A bare gemini-* id becomes agy:<id>.
	const spec = kind === "claude" ? `claude:${model}` : `agy:${model}`;
	const effort = (v.effort as string | undefined) ?? DEFAULTS.tutor.effort;
	if (!EFFORTS.includes(effort as Effort)) throw new CliError(`--effort must be one of ${EFFORTS.join(", ")}`);
	const port = Number((v.port as string | undefined) ?? DEFAULT_PORT);
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError("--port must be a port number");
	return { kind: "run", model: spec, effort: effort as Effort, port, portExplicit: v.port !== undefined, yolo: !!v.yolo, code: v["no-run-code"] ? "off" : v["no-sandbox"] ? "open" : "sandbox", vm: !v["no-vm"], voice: !v["no-voice"], open: !!v.open, remote: !!v.remote || command };
}

/** The arguments for the relaunched server after /restart: the same ones minus --open (the page is already open) and
 *  --remote / rc / remote-control. */
export function relaunchArgs(argv: string[]): string[] {
	// Remote control is carried by METALEARN_RESTART instead, so a /rc off before the restart sticks.
	const rest = argv[0] === "rc" || argv[0] === "remote-control" ? argv.slice(1) : argv;
	return rest.filter((a) => a !== "--open" && a !== "--remote");
}
