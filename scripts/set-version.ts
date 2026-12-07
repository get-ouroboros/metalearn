// Sets the version in package.json: `bun scripts/set-version.ts 1.2.3`.

const version = Bun.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(version)) {
	console.error("usage: bun scripts/set-version.ts <x.y.z[-prerelease]>");
	process.exit(2);
}

const path = `${import.meta.dir}/../package.json`;
const pkg = await Bun.file(path).json();
pkg.version = version;
await Bun.write(path, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`${pkg.name}@${version}`);
