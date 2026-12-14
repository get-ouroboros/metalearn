// Checks the "git" VM feature for real: boots Alpine under Bun (unkernel/node, a direct network: it needs the Alpine
// mirror), runs packages/vm/src/web/git.ts's provisioning as root, a sample tutor setup that uses every `ml-git` subcommand, then
// the learner's git commands as `user`. Not part of `bun test` (it downloads the image and packages).
//   bun scripts/vm-git-check.ts

import { createKernel, directBackend, fetchDistro } from "unkernel/node";
import { GIT_PROVISION } from "@get-ouroboros/metalearn-vm/web/git";

const vm = await createKernel({ distro: await fetchDistro("alpine"), net: directBackend(), memoryMiB: 512 });
let failures = 0;

async function sh(user: "root" | "user", script: string): Promise<string> {
	const r = await vm.exec("sh", ["-c", `exec 2>&1\n${script}`], { user, cwd: "/home/user" });
	return `${r.stdout}[exit ${r.exitCode}]`;
}
async function expectOut(label: string, user: "root" | "user", script: string, want: RegExp | string) {
	const out = await sh(user, script);
	const ok = typeof want === "string" ? out.includes(want) : want.test(out);
	if (!ok) failures++;
	console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : `\n  wanted ${want}\n  got: ${out}`}`);
}

try {
	await sh("root", "sed -i 's|^https://|http://|' /etc/apk/repositories");
	console.log("provision:\n" + (await sh("root", GIT_PROVISION)));
	console.log("provision again (idempotent):\n" + (await sh("root", GIT_PROVISION)));
	await expectOut("safe.directory not duplicated", "root", "git config --global --get-all safe.directory | sort | uniq -d | wc -l", /^0\n/);
	await expectOut("learner settings: identity and branch, but a real pager and editor", "user", "git config --global --get user.name; git config --global --get core.pager; git config --global --get core.editor; git config --global --get init.defaultBranch", "Learner\nmain\n[exit 0]");
	await expectOut("root settings: no pager, no editor", "root", "git config --global --get core.pager; git config --global --get core.editor", "cat\ntrue\n[exit 0]");

	// The tutor prompt's recipes (packages/core/src/prompts.ts), run as root exactly as the tutor writes them; each starts clean.
	const R1 = "ml-git repo /home/user/proj 6";
	const R2 = `ml-git repo /home/user/proj 3 && ml-git remote origin /home/user/proj && ml-git as Alex alex@example.com -- git clone /srv/git/origin.git /tmp/alex && cd /tmp/alex && ml-git as Alex alex@example.com -- git commit --allow-empty -m "Alex's change" && ml-git as Alex alex@example.com -- git push origin main`;
	const R3 = [
		"ml-git repo /home/user/proj 2",
		"su user -c 'git -C /home/user/proj switch -c feature'",
		'ml-git commit /home/user/proj "Feature edit" notes.txt "feature version"',
		"su user -c 'git -C /home/user/proj switch main'",
		'ml-git commit /home/user/proj "Main edit" notes.txt "main version"',
	].join(" && ");
	const prompts = await Bun.file(new URL("../packages/core/src/prompts.ts", import.meta.url)).text();
	for (const [name, r] of [["R1", R1], ["R2", R2], ...R3.split(" && ").map((step, i) => [`R3.${i + 1}`, step] as const)] as const) {
		const ok = prompts.includes(r);
		if (!ok) failures++;
		console.log(`${ok ? "PASS" : "FAIL"} recipe ${name} is quoted in packages/core/src/prompts.ts`);
	}
	const reset = "rm -rf /home/user/proj /srv/git/origin.git /tmp/alex; ";

	await expectOut("recipe 1: history", "root", `${reset}${R1} && echo done`, "done\n[exit 0]");
	await expectOut("recipe 1: ownership", "root", "stat -c %U /home/user/proj /home/user/proj/.git /home/user/proj/notes.txt", "user\nuser\nuser\n");
	await expectOut("recipe 1: 6 commits as learner, no safe.directory trouble", "user", "cd proj && git log --oneline | wc -l && git log -1 --format='%an|%s' && git status -s | wc -l", "6\nLearner|Add notes 6\n0\n");
	await expectOut("recipe 1: root can read it too", "root", "git -C /home/user/proj log -1 --format=%s", "Add notes 6");

	await expectOut("recipe 2: colleague's commit", "root", `${reset}${R2} && echo done`, "done\n[exit 0]");
	await expectOut("recipe 2: ownership", "root", "stat -c %U /home/user/proj /srv/git/origin.git /srv/git/origin.git/HEAD /srv/git/origin.git/objects /tmp/alex /tmp/alex/.git", "user\nuser\nuser\nuser\nuser\nuser\n");
	await expectOut("recipe 2: learner is behind", "user", "cd proj && git fetch -q && git status -sb | head -1 && git log origin/main -1 --format='%an|%s'", "behind 1]\nAlex|Alex's change");
	await expectOut("recipe 2: push is refused before pulling", "user", "cd proj && ml-git commit . 'Learner work' notes.txt 'mine' && git push 2>&1 | tail -8", /rejected|fetch first|non-fast-forward/);
	await expectOut("recipe 2: pull merges (no editor) then push works", "user", "cd proj && git pull --no-edit 2>&1 | tail -2; git push -q 2>&1; git status -sb | head -1; git log --format='%an|%s' | head -3", /## main\.\.\.origin\/main\n[^\n]*\n[^\n]*\n/);

	await expectOut("recipe 3: conflict setup", "root", `${reset}${R3} && echo done`, "done\n[exit 0]");
	await expectOut("recipe 3: ownership", "root", "stat -c %U /home/user/proj/.git /home/user/proj/notes.txt", "user\nuser\n");
	await expectOut("recipe 3: learner's merge conflicts", "user", "cd proj && git branch --show-current && git merge --no-edit feature 2>&1 | tail -3; git status -s", /main\n[\s\S]*CONFLICT[\s\S]*UU notes.txt/);
	await expectOut("recipe 3: resolving and committing works", "user", "cd proj && printf 'Note 1\\nNote 2\\nresolved\\n' > notes.txt && git add notes.txt && git commit -q -m Merged && git log --oneline | wc -l && git status -s | wc -l", /^5\n0\n/);

	// More of the helper itself.
	await expectOut("ml-git relative DIR and 0 commits", "root", "cd /home/user && ml-git repo rel 2 && ml-git repo empty 0 && stat -c %U rel empty && git -C rel rev-list --count HEAD", "user\nuser\n2\n");
	await expectOut("ml-git commit default file and text", "root", "ml-git commit /home/user/rel 'Plain' && tail -1 /home/user/rel/notes.txt", "Plain\n");
	await expectOut("learner settings", "user", "git config --global --get user.name; git config --global --get core.pager; git config --global --get core.editor; git config --global --get init.defaultBranch", "Learner\nmain\n[exit 0]");
	await expectOut("misuse: unknown subcommand", "user", "ml-git frob", "unknown command 'frob'");
	await expectOut("misuse: repo without args", "user", "ml-git repo", "usage: ml-git repo DIR [COMMITS]");
	await expectOut("misuse: bad count", "user", "ml-git repo x abc", "COMMITS must be a number");
	await expectOut("misuse: existing repo", "user", "ml-git repo proj", "already a repository");
	await expectOut("misuse: remote exists", "user", "ml-git remote second; ml-git remote second", "already exists");
	await expectOut("misuse: remote with non-repo DIR", "user", "ml-git remote third /tmp", "is not a repository");
	await expectOut("misuse: as without --", "user", "ml-git as A a@b git status", "usage: ml-git as");
	await expectOut("misuse: commit on non-repo", "user", "ml-git commit /tmp m", "is not a repository");
} finally {
	await vm.stop();
}
console.log(failures ? `\n${failures} check(s) FAILED` : "\nall checks passed");
process.exit(failures ? 1 : 0);
