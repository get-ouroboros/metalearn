// Publishes the workspace packages to GitHub Packages, in dependency order, skipping versions already published.
// Needs NPM_CONFIG_TOKEN (or GITHUB_TOKEN; a token with write:packages) and an ~/.npmrc that uses it; `--dry-run` is passed
// to bun publish and skips the registry check, so it works offline and without a token.

const REGISTRY = "https://npm.pkg.github.com";
const PACKAGES = ["protocol", "client", "core", "vm", "web", "server"];

const root = `${import.meta.dir}/..`;
const dryRun = Bun.argv.includes("--dry-run");
// bunfig.toml's @get-ouroboros scope authenticates with $GITHUB_TOKEN, which bun publish prefers over ~/.npmrc, so the
// publish runs with GITHUB_TOKEN set to this token too.
const token = process.env.NPM_CONFIG_TOKEN || process.env.GITHUB_TOKEN;

if (!(await Bun.file(`${root}/packages/web/dist/index.html`).exists())) {
	console.error("packages/web/dist/index.html is missing; run `bun run build` first");
	process.exit(1);
}

/** Whether `name@version` is already in the registry. */
async function published(name: string, version: string): Promise<boolean> {
	if (!token) throw new Error("NPM_CONFIG_TOKEN or GITHUB_TOKEN must be set");
	const res = await fetch(`${REGISTRY}/${name.replace("/", "%2f")}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
	if (res.status === 404) return false;
	if (!res.ok) throw new Error(`GET ${name}: ${res.status} ${await res.text()}`);
	const meta = (await res.json()) as { versions?: Record<string, unknown> };
	return Boolean(meta.versions?.[version]);
}

for (const dir of PACKAGES) {
	const cwd = `${root}/packages/${dir}`;
	const { name, version } = (await Bun.file(`${cwd}/package.json`).json()) as { name: string; version: string };
	// A dry run skips the registry check: it only shows what would be packed.
	if (!dryRun && (await published(name, version))) {
		console.log(`${name}@${version} is already published; skipping`);
		continue;
	}
	console.log(`publishing ${name}@${version}${dryRun ? " (dry run)" : ""}`);
	// Ship the repository's license in each package; npm packs a LICENSE file in the package root.
	await Bun.write(`${cwd}/LICENSE`, Bun.file(`${root}/LICENSE`));
	// A prerelease (1.2.0-rc.1) goes to the `next` dist-tag, so `bun add` keeps installing the latest release.
	const tag = version.includes("-") ? ["--tag", "next"] : [];
	let proc;
	try {
		proc = Bun.spawnSync(["bun", "publish", "--registry", REGISTRY, ...tag, ...(dryRun ? ["--dry-run"] : [])], {
			cwd,
			stdio: ["inherit", "inherit", "inherit"],
			env: { ...process.env, ...(token && { GITHUB_TOKEN: token }) },
		});
	} finally {
		await Bun.file(`${cwd}/LICENSE`).delete();
	}
	if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);
}
