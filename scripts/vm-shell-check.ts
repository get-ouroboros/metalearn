// Checks the learner's terminal of "vm" exercises for real: boots Alpine under Bun (unkernel/node, a direct network: it
// needs the Alpine mirror), installs bash and the rc file and names the host the way packages/vm/src/web/vm.ts does (PREPARE_SHELL), starts the shell on a
// pty with packages/vm/src/web/shell.ts's own code and types commands into it as a learner would, including full-screen programs, an
// interactive prompt, Ctrl-C and `exit`. It asserts on the entries the page would log. Not part of `bun test` (it
// downloads the image and a package).
//   bun scripts/vm-shell-check.ts

import { createKernel, directBackend, fetchDistro } from "unkernel/node";
import { MAX_TERMINAL_OUTPUT } from "@get-ouroboros/metalearn-protocol";
import { PREPARE_SHELL } from "@get-ouroboros/metalearn-vm/web/cluster";
import { GIT_PROVISION } from "@get-ouroboros/metalearn-vm/web/git";
import { FULLSCREEN_NOTE, type CommandResult } from "@get-ouroboros/metalearn-vm/web/protocol";
import { spawnShell, type VmShell } from "@get-ouroboros/metalearn-vm/web/shell";

const vm = await createKernel({ distro: await fetchDistro("alpine"), net: directBackend(), memoryMiB: 512 });
let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : `\n  got: ${JSON.stringify(detail)}`}`);
};

async function root(script: string): Promise<string> {
	const r = await vm.exec("sh", ["-c", `exec 2>&1\n${script}`], { user: "root", cwd: "/home/user" });
	return `${r.stdout}[exit ${r.exitCode}]`;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
	await root("sed -i 's|^https://|http://|' /etc/apk/repositories");
	const t0 = performance.now();
	const installed = await root(PREPARE_SHELL);
	console.log(`install bash + rc: ${Math.round(performance.now() - t0)} ms, ${installed.trim().split("\n").pop()}`);

	let screen = "";
	const entries: CommandResult[] = [];
	const exits: (number | null)[] = [];
	let waiting: ((e: CommandResult) => void) | undefined;
	const hooks = {
		onOutput: (t: string) => (screen += t),
		onEntry: (e: CommandResult) => {
			entries.push(e);
			waiting?.(e);
		},
		onExit: (c: number | null) => exits.push(c),
	};
	let shell: VmShell = await spawnShell(vm, { cols: 80, rows: 24 }, hooks);
	const nextEntry = (ms = 20_000) =>
		new Promise<CommandResult>((resolve, reject) => {
			const t = setTimeout(() => reject(new Error(`no entry within ${ms} ms; screen tail: ${JSON.stringify(screen.slice(-300))}`)), ms);
			waiting = (e) => (clearTimeout(t), (waiting = undefined), resolve(e));
		});
	/** Types a line and returns the entry it makes. */
	const type = async (line: string, ms?: number) => {
		const p = nextEntry(ms);
		shell.write(`${line}\r`);
		return p;
	};
	const until = async (what: () => boolean, ms = 15_000) => {
		for (const from = performance.now(); !what() && performance.now() - from < ms; ) await sleep(50);
		return what();
	};
	await until(() => screen.includes("$ "));
	check("the first prompt shows, with no entry for it", screen.includes("user@alpine") && entries.length === 0, { screen, n: entries.length });
	check("no markers reach the terminal", !screen.includes("]133;"), screen);

	let e = await type("cd /tmp");
	check("cd /tmp: command, cwd, status", e.command === "cd /tmp" && e.cwd === "/tmp" && e.exitCode === 0 && e.output === "", e);
	e = await type("false");
	check("false: exit code 1", e.command === "false" && e.exitCode === 1, e);
	e = await type("echo hi");
	check("echo hi: output", e.output === "hi\n" && e.cwd === "/tmp" && e.exitCode === 0, e);
	e = await type("  echo   spaced  \"q  t\" | tr a-z A-Z");
	check("a pipeline with quoting and leading spaces", e.command === 'echo   spaced  "q  t" | tr a-z A-Z' && e.output === "SPACED Q  T\n", e);
	e = await type("cd; pwd");
	check("cd to home shows as .", e.cwd === "." && e.output === "/home/user\n", e);
	shell.write("\r");
	await sleep(500);
	check("an empty line makes no entry", entries.length === 5, entries.map((x) => x.command));

	e = await type("printf '\\033]133;FAKE;D;0;L3RtcA==\\007\\033]133;FAKE;C;ZXZpbA==\\007visible\\n'");
	check("forged markers in program output make no entries", entries.length === 6 && e.output === "visible\n", e);

	e = await type("echo $TERM $EDITOR $PAGER; env | grep -c ML_NONCE; echo \"nonce:${__ml_n:+set}\"; env | grep -c __ml_n");
	check("environment: TERM, EDITOR, PAGER set; the nonce is not exported", e.output === "xterm-256color vi less\n0\nnonce:set\n0\n", e);

	// Colours are stripped from the entry but not from the terminal.
	e = await type("ls --color=always -d /tmp /etc");
	check("colours stripped from the entry", e.output.includes("/etc") && !e.output.includes("\x1b"), e);

	// An interactive prompt: the entry is the whole exchange.
	let p = nextEntry();
	shell.write("read -p 'name? ' n; echo got $n\r");
	await until(() => screen.includes("name? "));
	shell.write("bob\r");
	e = await p;
	check("read -p: the prompt, the answer and the result are in the output", e.output.includes("name? ") && e.output.includes("got bob"), e);

	// Full-screen programs.
	screen = "";
	p = nextEntry();
	shell.write("vi /tmp/viFile\r");
	check("vi: draws on the alternate screen", await until(() => screen.includes("\x1b[?1049h")), screen.slice(0, 200));
	// Typed as a person does: busybox vi takes an Escape followed at once by ":" for an Alt key.
	shell.write("ihello");
	await sleep(300);
	shell.write("\x1b");
	await sleep(300);
	shell.write(":wq\r");
	e = await p;
	check("vi: one entry, noted as interactive", e.command === "vi /tmp/viFile" && e.output === FULLSCREEN_NOTE && e.exitCode === 0, e);
	e = await type("cat /tmp/viFile");
	check("vi: the file was written (keys reach the program)", e.output === "hello\n", e);

	p = nextEntry();
	shell.write("less /etc/passwd\r");
	await until(() => screen.includes("/etc/passwd"));
	await sleep(300);
	shell.write("q");
	e = await p;
	check("less: noted as interactive", e.command === "less /etc/passwd" && e.output === FULLSCREEN_NOTE, e);

	e = await type("top -n 1", 30_000);
	check("top -n 1: one entry with its screen's text or the note", e.command === "top -n 1" && (e.output === FULLSCREEN_NOTE || e.output.includes("Mem:")), e);

	// Ctrl-C reaches the foreground program; there is no time limit on the command before it.
	p = nextEntry();
	shell.write("sleep 300\r");
	await sleep(1500);
	shell.write("\x03");
	e = await p;
	check("Ctrl-C interrupts a running command: exit code 130", e.command === "sleep 300" && e.exitCode === 130 && e.durationMs >= 1000, e);
	await until(() => true);

	shell.resize(100, 30);
	await sleep(300);
	e = await type("stty size");
	check("resize reaches the pty", e.output === "30 100\n", e);

	e = await type("seq 1 20000");
	check("long output is cut, with the flag", e.output.length === MAX_TERMINAL_OUTPUT && e.truncated === true && e.output.startsWith("1\n2\n"), { len: e.output.length, t: e.truncated });

	e = await type("echo $PS1 | head -c 0; ls /root 2>&1; sudo -n true && echo sudo-ok");
	check("sudo works without a password", e.output.includes("sudo-ok"), e);

	// git with the "git" feature: a real pager and editor now that the terminal is real.
	const prov = await root(GIT_PROVISION);
	check("git provisioning", prov.endsWith("[exit 0]"), prov.slice(-300));
	await root("ml-git repo /home/user/proj 60");
	await type("cd ~/proj");
	screen = "";
	p = nextEntry();
	shell.write("git log\r");
	check("git log opens the pager (less) for a long log", await until(() => screen.includes("Add notes 60")));
	await sleep(300);
	shell.write("q");
	e = await p;
	check("git log: one entry, the pager's screen noted", e.command === "git log" && e.exitCode === 0 && e.cwd === "proj", e);
	e = await type("git log --oneline | head -n 2");
	check("a piped git log is plain text", e.output.split("\n").length === 3 && /Add notes 60/.test(e.output), e);
	screen = "";
	p = nextEntry();
	shell.write("git commit --allow-empty\r");
	check("git commit without -m opens vi", await until(() => screen.includes("\x1b[?1049h")));
	await sleep(300);
	shell.write("iFrom the editor");
	await sleep(300);
	shell.write("\x1b");
	await sleep(300);
	shell.write(":wq\r");
	e = await p;
	const subject = await root("git -C /home/user/proj log -1 --format=%s");
	check("git commit: the message written in vi is used", e.exitCode === 0 && subject.startsWith("From the editor"), { e, subject });

	// The shell exits: the running command (`exit 7`) is logged with the flag, the page is told.
	p = nextEntry();
	shell.write("exit 7\r");
	e = await p;
	check("exit 7: an entry with shellExited and the status", e.command === "exit 7" && e.shellExited === true && e.exitCode === 7, e);
	await until(() => exits.length > 0);
	check("onExit is called once, with the status", exits.length === 1 && exits[0] === 7, exits);

	// A new shell: fresh directory, new nonce.
	screen = "";
	shell = await spawnShell(vm, { cols: 80, rows: 24 }, hooks);
	await until(() => screen.includes("$ "));
	e = await type("pwd");
	check("a restarted shell starts in the home folder", e.cwd === "." && e.output === "/home/user\n", e);
	shell.close();
	await sleep(500);
	check("closing the shell hangs up quietly (no exit callback)", exits.length === 1, exits);
	console.log(`${entries.length} entries in all`);
} finally {
	await vm.stop();
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
