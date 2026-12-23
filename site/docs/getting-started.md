# Getting started

metalearn is a Socratic learning harness with a local web UI, built on the [ouroboros](https://get-ouroboros.github.io/) packages and the Claude Agent SDK (Claude models only).

## Requirements

- macOS on Apple Silicon, or Linux on x86_64 with glibc (the platforms with prebuilt binaries)
- A Claude Code login, or `ANTHROPIC_API_KEY` set

## Install

Install the prebuilt executable with the installer:

```sh
curl -fsSL https://get-ouroboros.github.io/metalearn/install.sh | sh
```

It installs `metalearn` to `~/.local/bin`, after verifying the download's SHA-256 checksum. The prebuilt binaries are attached to the [GitHub Releases](https://github.com/get-ouroboros/metalearn/releases).

| Variable | Meaning |
| --- | --- |
| `METALEARN_VERSION` | Pin a version, such as `0.1.0` or `v0.1.0`. Default: the latest release |
| `METALEARN_INSTALL_DIR` | Where to install. Default: `~/.local/bin` |

```sh
curl -fsSL https://get-ouroboros.github.io/metalearn/install.sh | METALEARN_VERSION=0.1.0 sh
```

If the install directory is not on your `PATH`, the installer prints the line to add to your shell profile.

metalearn checks for new releases every 6 hours and downloads them in the background; send `/restart` in the chat to switch to a downloaded release. Settings, then Updates shows the download and checks on demand. Turn the automatic checks off with the toggle there, or with `METALEARN_NO_UPDATE_CHECK=1`. You can also run the installer again: it installs the latest release over the current one (`METALEARN_VERSION` picks a specific release). `metalearn update` installs the latest release from the terminal, and `metalearn update --check` only checks. A source checkout only reports new commits.

## First run

Sign in to Claude Code (or set `ANTHROPIC_API_KEY`), then run:

```sh
metalearn --open
```

The server starts on `127.0.0.1` and prints a URL with an access token. `--open` opens it in your browser at startup. Without it, open the URL yourself, or press `b` in the terminal (`c` copies the URL, Ctrl+C quits).

The page opens in a **lobby** chat. Tell the Planner what you want to learn and why; it drafts a course plan as a card in the chat, which you reshape by asking for changes, then press **Create course**. You can attach files in the card above the chat for the Planner to read. See [How it works](./how-it-works) for what happens next, including how to [change a course](./how-it-works#changing-a-course) later.

Type `/restart` in the chat to restart the server on the same URL (open pages reconnect); it resumes every chat that had a conversation. Open planner chats also reopen when you quit and launch metalearn again. When running from source it rebuilds the page first, which picks up code changes. The installed executable offers `/restart` only once it has downloaded an update, and restarts into it.

## Build from source {#build-from-source}

You need:

- [Bun](https://bun.sh) 1.4 or later
- A Claude Code login, or `ANTHROPIC_API_KEY`
- A GitHub token with `read:packages`. The ouroboros packages are public, but GitHub Packages asks for a token even to install public npm packages.

```sh
GITHUB_TOKEN=$(gh auth token) bun install
```

If your token lacks the scope, `gh auth refresh -s read:packages` adds it. `bunfig.toml` reads the token from the environment and never writes it to a file.

Then:

```sh
bun run start
```

This builds the page (`packages/web/dist`) and starts the server on `127.0.0.1`. After one `bun run build`, `bun src/index.ts` starts it without rebuilding. The flags are in [CLI options](./cli).
