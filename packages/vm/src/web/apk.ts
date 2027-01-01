// How the VM's boot-time scripts install packages. Every `apk add` first reads the package indexes, and the community
// index (22,600 packages) is nearly four times main's (6,000): on the one emulated CPU that read is ~1.7 s of every call,
// against ~0.3 s for main alone. bash, procps-ng, git, python3 and iptables are all in main, so the boot installs them from main only;
// community stays in /etc/apk/repositories for what the tutor's setup or the learner installs later (and for k3s).

/** Where PREPARE_MIRROR (cluster.ts) writes the repository lines that end in `/main`. */
export const APK_MAIN_REPOSITORIES = "/etc/apk/repositories.main";

/** POSIX sh: defines `apk_main PACKAGE...`, which installs from main only. Without the file (a script run on its own, as
 *  scripts/vm-shell-check.ts and scripts/vm-git-check.ts do, without PREPARE_MIRROR) it installs from the system's repositories. */
export const APK_MAIN_SH = `apk_main() { if [ -s ${APK_MAIN_REPOSITORIES} ]; then apk add --no-progress --repositories-file ${APK_MAIN_REPOSITORIES} "$@"; else apk add --no-progress "$@"; fi; }
`;
