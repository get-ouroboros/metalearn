// Sets the version of the root package and every workspace package: `bun scripts/set-version.ts 1.2.3`.

import { Glob } from "bun";

const version = Bun.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(version)) {
	console.error("usage: bun scripts/set-version.ts <x.y.z[-prerelease]>");
	process.exit(2);
}

const root = `${import.meta.dir}/..`;
const files = ["package.json", ...new Glob("packages/*/package.json").scanSync({ cwd: root })].toSorted();
for (const file of files) {
	const path = `${root}/${file}`;
	const pkg = await Bun.file(path).json();
	pkg.version = version;
	await Bun.write(path, `${JSON.stringify(pkg, null, 2)}\n`);
	console.log(`${file}: ${pkg.name}@${version}`);
}
