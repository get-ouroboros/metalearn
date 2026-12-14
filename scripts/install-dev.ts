// Development-only: puts a `metalearn` command on PATH that runs this source checkout (`bun run install-dev`).
// Installs a small shell shim into $METALEARN_INSTALL_DIR (default ~/.local/bin), the same place site/public/install.sh
// puts the release binary. It never overwrites that binary unless --force is given. `--uninstall` removes the shim.

import { chmod, lstat, mkdir, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const MARKER = "metalearn dev shim";
const USAGE = `Usage: bun run install-dev [--force] [--uninstall]

  --force       replace an existing non-shim metalearn (e.g. the release binary)
  --uninstall   remove the dev shim
  -h, --help    show this help`;

export interface InstallDevOptions {
	root: string;
	env: Record<string, string | undefined>;
	build: () => Promise<boolean>;
	/** Picks the bash profile in the PATH hint, as site/public/install.sh does. Default: process.platform. */
	platform?: NodeJS.Platform;
	out: (text: string) => void;
	err: (text: string) => void;
}

type Existing = "absent" | "directory" | "shim" | "other";

// Only ENOENT means absent; anything unreadable or not a regular file counts as someone else's file.
const inspect = async (path: string): Promise<Existing> => {
	let info;
	try {
		info = await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
		throw error;
	}
	if (info.isDirectory()) return "directory";
	if (!info.isFile()) return "other";
	try {
		const header = await Bun.file(path).slice(0, 512).text();
		return header.split("\n", 3).some((line) => line.includes(MARKER)) ? "shim" : "other";
	} catch {
		return "other";
	}
};

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export const installDev = async (argv: string[], opts: InstallDevOptions): Promise<number> => {
	const { root, env, build, out, err, platform = process.platform } = opts;
	const fail = (message: string) => {
		err(`install-dev: ${message}`);
		return 1;
	};

	let values;
	try {
		({ values } = parseArgs({
			args: argv,
			allowPositionals: false,
			strict: true,
			options: {
				force: { type: "boolean" },
				uninstall: { type: "boolean" },
				help: { type: "boolean", short: "h" },
			},
		}));
	} catch (error) {
		err(`install-dev: ${(error as Error).message}\n${USAGE}`);
		return 2;
	}
	if (values.help) {
		out(USAGE);
		return 0;
	}
	if (values.force && values.uninstall) {
		err(`install-dev: --force and --uninstall cannot be combined\n${USAGE}`);
		return 2;
	}

	const installDir = resolve(env.METALEARN_INSTALL_DIR || join(homedir(), ".local", "bin"));
	const dest = join(installDir, "metalearn");
	const existing = await inspect(dest);

	if (existing === "directory") {
		return fail(values.uninstall ? `${dest} is a directory, not a dev shim; leaving it alone` : `${dest} is a directory; remove it or choose another METALEARN_INSTALL_DIR`);
	}

	if (values.uninstall) {
		if (existing === "absent") return fail(`nothing to remove: ${dest} does not exist`);
		if (existing !== "shim") return fail(`${dest} is not a dev shim (it looks like the release binary); leaving it alone`);
		await rm(dest);
		out(`Removed dev shim ${dest}`);
		return 0;
	}

	if (existing === "other" && !values.force) {
		return fail(`${dest} already exists and is not a dev shim (it looks like the release binary installed by install.sh); pass --force to replace it`);
	}

	// The web UI must be built for the server to serve pages.
	if (!(await build())) return fail("`bun run build` failed");

	const entry = `${root}/src/index.ts`;
	const shim = `#!/bin/sh\n# ${MARKER}: installed by \`bun run install-dev\` in ${root.replaceAll("\n", " ")}. Runs the source checkout.\nexec bun ${quote(entry)} "$@"\n`;

	await mkdir(installDir, { recursive: true });
	const staged = join(installDir, `.metalearn.${process.pid}`);
	try {
		await Bun.write(staged, shim);
		await chmod(staged, 0o755);
		await rename(staged, dest);
	} catch (error) {
		await rm(staged, { force: true });
		throw error;
	}
	out(`Installed dev shim ${dest} -> ${entry}`);

	const realInstallDir = await realpath(installDir);
	let onPath = false;
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (dir && (await realpath(dir).catch(() => undefined)) === realInstallDir) onPath = true;
	}
	if (!onPath) {
		const shell = env.SHELL ?? "";
		const bashProfile = platform === "darwin" ? "~/.bash_profile" : "~/.bashrc";
		const profile = shell.endsWith("/zsh") ? "~/.zshrc" : shell.endsWith("/bash") ? bashProfile : "your shell profile";
		out(`\n${installDir} is not on your PATH. Add it to ${profile}:\n\n  export PATH="${installDir}:$PATH"`);
	}

	const found = Bun.which("metalearn", { PATH: env.PATH ?? "" });
	if (found && (await realpath(found).catch(() => found)) !== (await realpath(dest))) {
		err(`\nWarning: another metalearn shadows it on your PATH: ${found}`);
	}
	return 0;
};

if (import.meta.main) {
	const root = await realpath(`${import.meta.dir}/..`);
	const code = await installDev(process.argv.slice(2), {
		root,
		env: process.env,
		build: async () => {
			const proc = Bun.spawn([process.execPath, "run", "build"], { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
			return (await proc.exited) === 0;
		},
		out: (text) => console.log(text),
		err: (text) => console.error(text),
	});
	process.exit(code);
}
