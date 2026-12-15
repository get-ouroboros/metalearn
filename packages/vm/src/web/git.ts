// The "git" feature of "vm" terminal exercises: the script the page runs once per VM boot, as root, before the tutor's
// setup. POSIX sh (busybox ash), idempotent. It installs git, gives root and `user` the same settings (but only root gets
// no pager and no editor: the learner's terminal is a real one) and installs
// `ml-git`, the helper setup scripts use to make repositories, remotes and a colleague's commits (its usage is
// VM_GIT_HELPER_USAGE). Keep `$` followed by a brace out of this file: it is a template string.

import { VM_GIT_HELPER_USAGE } from "@get-ouroboros/metalearn-protocol";
import { APK_MAIN_SH } from "./apk.ts";
import { ML_STEP_SH } from "./steps.ts";

/** The helper's source: run as root it re-runs itself as `user`, so what it makes belongs to the learner. */
export const ML_GIT = `#!/bin/sh
# ml-git: helpers for exercise setup scripts (installed by metalearn's page).
usage() {
	cat <<'__USAGE__'
${VM_GIT_HELPER_USAGE}
__USAGE__
}
die() { echo "ml-git: $*" >&2; exit 1; }

# Everything it makes is the learner's: as root, run again as that user (the working directory stays).
if [ "$(id -u)" = 0 ]; then exec sudo -u user env HOME=/home/user /usr/local/bin/ml-git "$@"; fi

export GIT_PAGER=cat GIT_TERMINAL_PROMPT=0

cmd_repo() {
	[ $# -ge 1 ] && [ $# -le 2 ] || die "usage: ml-git repo DIR [COMMITS]"
	dir=$1; n=3
	[ $# -ge 2 ] && n=$2
	case $n in ''|*[!0-9]*) die "COMMITS must be a number, not '$n'";; esac
	[ ! -e "$dir/.git" ] || die "$dir is already a repository"
	mkdir -p "$dir" || die "cannot create $dir"
	git init -q -b main "$dir" || die "git init failed in $dir"
	i=1
	while [ "$i" -le "$n" ]; do
		echo "Note $i" >> "$dir/notes.txt"
		git -C "$dir" add notes.txt
		GIT_AUTHOR_DATE="2024-01-01T10:$(printf %02d $((i % 60))):00" GIT_COMMITTER_DATE="2024-01-01T10:$(printf %02d $((i % 60))):00" git -C "$dir" commit -q -m "Add notes $i"
		i=$((i + 1))
	done
}

cmd_remote() {
	[ $# -ge 1 ] && [ $# -le 2 ] || die "usage: ml-git remote NAME [DIR]"
	name=$1
	case $name in ''|*/*|.*) die "NAME must be a plain name, not '$name'";; esac
	path=/srv/git/$name.git
	[ ! -e "$path" ] || die "$path already exists"
	[ -d /srv/git ] && [ -w /srv/git ] || die "/srv/git is missing or not writable"
	git init -q --bare -b main "$path" || die "git init failed for $path"
	if [ $# -eq 2 ]; then
		dir=$2
		[ -d "$dir/.git" ] || die "$dir is not a repository"
		git -C "$dir" remote add origin "$path" || die "$dir already has an origin"
		git -C "$dir" push -q -u origin --all || die "pushing $dir to $path failed"
	fi
}

cmd_commit() {
	[ $# -ge 2 ] && [ $# -le 4 ] || die "usage: ml-git commit DIR MESSAGE [FILE [TEXT]]"
	dir=$1; msg=$2; file=notes.txt; text=$2
	[ $# -ge 3 ] && file=$3
	[ $# -ge 4 ] && text=$4
	[ -d "$dir/.git" ] || die "$dir is not a repository"
	printf '%s\n' "$text" >> "$dir/$file" || die "cannot write $dir/$file"
	git -C "$dir" add -- "$file"
	git -C "$dir" commit -q -m "$msg"
}

cmd_as() {
	[ $# -ge 4 ] && [ "$3" = "--" ] || die "usage: ml-git as NAME EMAIL -- CMD..."
	export GIT_AUTHOR_NAME=$1 GIT_AUTHOR_EMAIL=$2 GIT_COMMITTER_NAME=$1 GIT_COMMITTER_EMAIL=$2
	shift 3
	exec "$@"
}

[ $# -ge 1 ] || { usage >&2; exit 1; }
sub=$1; shift
case $sub in
	repo) cmd_repo "$@";;
	remote) cmd_remote "$@";;
	commit) cmd_commit "$@";;
	as) cmd_as "$@";;
	-h|--help|help) usage;;
	*) usage >&2; die "unknown command '$sub'";;
esac
`;

/** Run as root once per boot, before the tutor's setup. It installs git from main unless prepareVm already did. It reports its steps (see steps.ts). */
export const GIT_PROVISION = `set -e
${ML_STEP_SH}${APK_MAIN_SH}ml_step 5 "Installing git…"
command -v git >/dev/null 2>&1 || apk_main git

ml_step 70 "Configuring git…"

# The same settings for root (setup scripts) and the learner: no prompts, no advice, plain output.
cfg() {
	git config --global "$1" "$2"
	sudo -u user env HOME=/home/user git config --global "$1" "$2"
}
# Root's runs have no terminal: no pager, no editor. The learner's shell is a real terminal, so git keeps its defaults
# there (less as the pager, $EDITOR=vi for commit messages and rebase -i).
root_cfg() {
	git config --global "$1" "$2"
}
cfg user.name Learner
cfg user.email learner@example.com
cfg init.defaultBranch main
root_cfg core.pager cat
root_cfg core.editor true
cfg advice.detachedHead false
cfg pull.rebase false
cfg color.ui false

# Setup runs as root on repositories the learner owns: trust them ("*" covers every path below those two as well).
for dir in /srv/git /home/user '*'; do
	git config --global --get-all safe.directory | grep -qxF "$dir" || git config --global --add safe.directory "$dir"
done

# Local bare "remote" repositories live here.
mkdir -p /srv/git
chown user:user /srv/git

cat > /usr/local/bin/ml-git <<'__ML_GIT_SOURCE__'
${ML_GIT}__ML_GIT_SOURCE__
chmod 755 /usr/local/bin/ml-git
echo "git $(git --version | cut -d' ' -f3) ready; ml-git installed"
`;
