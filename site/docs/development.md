# Development & releases

## Running from source

Prerequisites:

- [Bun](https://bun.sh) 1.4 or later
- A Claude Code login, or `ANTHROPIC_API_KEY`
- A GitHub token with `read:packages`. The ouroboros packages are public, but GitHub Packages asks for a token even to install public npm packages.

```sh
GITHUB_TOKEN=$(gh auth token) bun install
```

If your token lacks the scope, `gh auth refresh -s read:packages` adds it. `bunfig.toml` reads the token from the environment and never writes it to a file.

```sh
bun run start      # builds the page (`packages/web/dist`), then starts the server
bun src/index.ts   # starts it without rebuilding, after one `bun run build`
```

Or run `bun run install-dev` once and then use `metalearn`: it builds the page and installs a `metalearn` shim that runs this checkout into `~/.local/bin` (or `$METALEARN_INSTALL_DIR`). It replaces nothing but an earlier dev shim unless you pass `--force` (for example, to replace the release binary), and `--uninstall` removes it. If the directory is not on your `PATH`, it prints the line to add to your shell profile.

The server prints a URL with an access token; see [CLI options](./cli) for the flags. Type `/restart` in the chat to pick up code changes: from source it rebuilds the page first, then restarts the server on the same URL (open pages reconnect) and resumes every chat that had a conversation. Open planner chats also reopen at the next launch.

The repository is a Bun workspace. The `metalearn` command is at the root (`src/`), and the libraries are under `packages/` (see [Architecture](./architecture#packages)). `bun install` links them, and `bun test` runs the tests of the root and of every package.

## Commands

```sh
bun test                   # unit tests (no network, no model calls)
bun run typecheck          # the app and every package
bun run lint
bun run build              # the page, into packages/web/dist
bun run install-dev        # a dev `metalearn` shim on PATH that runs this checkout
bun run compile            # the single-file executable, into dist/metalearn (macOS arm64)
bun run compile:linux-x64  # the same for Linux x86_64 (glibc), into dist/linux-x64/metalearn
bun run site:dev           # the website (site/), with hot reload
bun run site:build         # build the website
bun run vm:dev             # a standalone page for trying the exercise VM, without the server
```

`bun run vm:dev` serves `packages/vm/dev/vm-dev.html` with the routes the real server serves under `/ext/learn/`, so you can boot the Alpine VM, run a setup script, use the terminal and run a verify script. It is for development only and is not part of the production build. The `scripts/vm-*-check.ts` scripts run the VM features (git, k3s, the shell, multi-node labs) for real under Bun; they download the image and packages, so they are not part of `bun test`.

## Releases

Pushing a `v*` tag runs `.github/workflows/release.yml`. It does the following:

1. Runs the type check, lint and tests.
2. Sets the version of every package from the tag (`bun run version:set`).
3. Compiles and smoke-tests the executable on macOS (arm64) and Linux (x86_64).
4. Publishes `metalearn-<tag>-darwin-arm64.tar.gz` and `metalearn-<tag>-linux-x64.tar.gz`, each with its `.sha256`, as one GitHub release.
5. Publishes the npm packages to GitHub Packages at the tag's version, in dependency order (protocol, client, core, vm, web, server) (`bun run publish:packages`; it skips a package version that is already published, and `--dry-run` shows what would be packed without a token or network).

The release is where the installer and the in-page updater pick the build for their platform.

Pushing changes under `site/` to `main` deploys the website, including `site/public/install.sh`, to GitHub Pages (`.github/workflows/pages.yml`). Pushes to `main` and pull requests run `.github/workflows/ci.yml` (type check, lint, tests and the page build).
