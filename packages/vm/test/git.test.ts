import { expect, test } from "bun:test";
import { APK_MAIN_SH } from "../src/web/apk.ts";
import { GIT_PROVISION, ML_GIT } from "../src/web/git.ts";
import { VM_GIT_HELPER_USAGE } from "@get-ouroboros/metalearn-protocol";

// The behaviour in a real VM is checked by scripts/vm-git-check.ts; these are the parts that need no VM.

test("ml-git embeds the documented usage and every subcommand", () => {
	expect(ML_GIT.startsWith("#!/bin/sh\n")).toBe(true);
	expect(ML_GIT).toContain(VM_GIT_HELPER_USAGE);
	for (const sub of ["repo", "remote", "commit", "as"]) expect(ML_GIT).toContain(`cmd_${sub}()`);
});

test("the provisioning script installs git and the helper, and embeds it whole", () => {
	expect(GIT_PROVISION).toContain("command -v git >/dev/null 2>&1 || apk_main git");
	expect(GIT_PROVISION).toContain(APK_MAIN_SH);
	expect(GIT_PROVISION).toContain("chmod 755 /usr/local/bin/ml-git");
	expect(GIT_PROVISION).toContain(ML_GIT);
	expect(GIT_PROVISION).not.toContain("${");
});

for (const [name, script] of [["ml-git", ML_GIT], ["provisioning", GIT_PROVISION]] as const) {
	test(`${name} is valid POSIX sh`, () => {
		const r = Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(script) });
		expect(r.stderr.toString()).toBe("");
		expect(r.exitCode).toBe(0);
	});
}
