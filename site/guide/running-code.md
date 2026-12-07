# Running code & terminal exercises

## Running code

By default the tutor has **Bash, Write and Edit** for exercises. It can run your submitted code, compare the real output with your prediction, and write small test harnesses. Its working directory is the workspace's `scratch/` folder, and Bash runs in Claude Code's OS sandbox:

- Writes are allowed only in `scratch/`. `references/` is explicitly denied.
- There is no network, including the hosts of your link references. Only the tutor's own `WebFetch` can reach those.
- Common credential stores are unreadable: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.docker`, `~/.kube` and `~/Library/Keychains`.
- Commands can't escape the sandbox, because `allowUnsandboxedCommands` is off.

A hook also confines Write and Edit to `scratch/`, resolving symlinks. Commands still go through the permission mode: auto mode by default, where Claude Code's classifier approves safe calls and asks you about the rest (none under `--yolo`).

Use `--no-sandbox` where the sandbox can't run, or `--no-run-code` to turn code running off. See [CLI options](./cli).

## Terminal exercises

At placement the tutor decides from the topic whether the workspace is *technical preparation* (hands-on with a shell: Linux, git, Docker, cloud CLIs, networking tools, build toolchains; not history, maths theory or languages) and records it with `skill_map_save`. Only then may it set an exercise in the `terminal` format.

You get a terminal in the chat, and each command you type runs in a persistent bash in the workspace's `scratch/` folder, the tutor's own working directory, where it prepares the task's files.

::: danger The terminal shell is real and not sandboxed
It runs with your own permissions on your computer, with a minimal environment (no API keys or tokens are passed to it). The OS sandbox described above does not apply to it.
:::

- Each command is limited to 30 s.
- There is no TTY (no editors, pagers or password prompts) and stdin is empty.
- The shell keeps its directory and variables between commands.
- The server logs every command with its output, exit code and directory in `metalearn.db`, and sends the log to the tutor with your submission, so it grades what you did, not only the end state.

`--no-run-code` turns terminal exercises off.
