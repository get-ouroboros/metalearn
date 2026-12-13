# metalearn

A Socratic learning harness with a local web UI, built on the [ouroboros](https://github.com/get-ouroboros/ouroboros) packages and the Claude Agent SDK (Claude models only).

You create a **learning workspace**, upload references (files, pasted notes, links) and take a **placement quiz**. Then a **Tutor** agent teaches you: it asks questions that make you predict, explain and apply, instead of lecturing. It puts **exams**, **questions** and **exercises** in the chat as interactive widgets and tracks a skill map, raising a level only on evidence. The teaching method is adapted from Jane Street's [socratic-tutor](https://github.com/janestreet/agent_skills/tree/master/socratic-tutor) skill (MIT; see [third_party/socratic-tutor](third_party/socratic-tutor)).

## Install

```sh
curl -fsSL https://get-ouroboros.github.io/metalearn/install.sh | sh
```

This installs the `metalearn` executable to `~/.local/bin` (macOS on Apple Silicon, or Linux on x86_64 with glibc). Set `METALEARN_VERSION` to install a specific release, or `METALEARN_INSTALL_DIR` to install somewhere else. The executable checks for new releases and downloads them in the background; send `/restart` in the chat to switch to a downloaded release (Settings, Updates shows its progress). Set `METALEARN_NO_UPDATE_CHECK=1` to turn the automatic checks off. Running the installer again, or `metalearn update`, also updates (`metalearn update --check` only checks; a source checkout reports new commits). You need a Claude Code login, or `ANTHROPIC_API_KEY`. Then run `metalearn --open`.

The website is at <https://get-ouroboros.github.io/metalearn/>.

## Running from source

Prerequisites:

- [Bun](https://bun.sh) 1.4 or later
- A Claude Code login, or `ANTHROPIC_API_KEY`
- A GitHub token with `read:packages`. The ouroboros packages are public, but GitHub Packages asks for a token even to install public npm packages.

```sh
GITHUB_TOKEN=$(gh auth token) bun install
```

If your token lacks the scope, `gh auth refresh -s read:packages` adds it. `bunfig.toml` reads the token from the environment and never writes it to a file.

## Running

```sh
metalearn          # the installed executable
bun run start      # from source
```

Either starts the server on `127.0.0.1`; from source, `bun run start` first builds the page (`web/dist`). The server prints a URL with an access token; open it in your browser, or press `b` in the terminal (`c` copies the URL, Ctrl+C quits), or start with `--open` to open it at startup. After one `bun run build`, `bun src/index.ts` starts it without rebuilding.

Type `/restart` in the chat to pick up code changes: from source it rebuilds the page first, then restarts the server on the same URL (open pages reconnect) and resumes every chat that had a conversation. The executable offers `/restart` only once it has downloaded an update, and restarts into it.

| Flag | Meaning |
| --- | --- |
| `--model <spec>` | Tutor model; default `claude:claude-opus-5-5` |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh` or `max`; default `medium` |
| `--port <n>` | Port; default 4318 (a free port if taken, unless given explicitly) |
| `--yolo` | Skip permission prompts |
| `--no-vm` | No terminal exercises in a Linux VM in the browser (they are on unless `--no-run-code`) |
| `--no-run-code` | The tutor cannot run code (no shell, no file writes), and terminal exercises are off |
| `--no-sandbox` | The tutor runs code without the OS sandbox; only permission prompts guard it |
| `--open` | Open the browser at startup |
| `--remote` | Also serve the page to your tailnet over HTTPS via Tailscale, with a Phone URL and QR code (`rc` and `remote-control` mean the same) |
| `-v`, `--version` | Print the version and exit |

`$METALEARN_HOME` (default `~/.metalearn`) holds the database, the workspaces, the saved sessions, the settings and `feedback.jsonl`.

## Embedding

The package is published to GitHub Packages as `@get-ouroboros/metalearn`, so another Bun app can run metalearn in its own process. It ships TypeScript sources and needs Bun 1.4 or later. Add the registry to `bunfig.toml` (the token needs `read:packages`, as in "Running from source"), then `bun add @get-ouroboros/metalearn`:

```toml
[install.scopes]
"@get-ouroboros" = { url = "https://npm.pkg.github.com", token = "$GITHUB_TOKEN" }
```

```ts
import { startMetalearn } from "@get-ouroboros/metalearn";

const ml = await startMetalearn({ home: "/data/metalearn" });
console.log(ml.url);
await ml.stop();
```

`startMetalearn` takes `home`, `port` (default 0, a free port), `host`, `token`, `model`, `effort`, `code` (`"sandbox"`, `"open"` or `"off"`), `yolo`, `terminal`, `vm` (default true, always off with `code: "off"`; see Terminal exercises), `webDir` (default the package's prebuilt `web/dist`), `onWarning` and the host hooks below, and returns `{ url, host, port, token, store, sessions, stop() }`. It runs the server without the CLI, terminal keys, restart, self-update or remote control, and never calls `process.exit`. `host` is the page's `<label>.localhost` name (the server always listens on 127.0.0.1). The building blocks are importable as `@get-ouroboros/metalearn/db`, `/session`, `/page`, `/tools`, `/tutor-backend`, `/types` and `/terminal`.

Host hooks, for an app that meters or governs the tutor:

- `env`: extra environment for every query of the tutor and its side chats, idle ones (the model list) included, e.g. `{ ANTHROPIC_BASE_URL: "http://127.0.0.1:9000" }`. It is merged over `process.env` (the Agent SDK would otherwise replace it). A function `(owner) => env` is asked at each query.
- `tutor`: `(owner) => ({ model, effort })`, read at every real query. What it returns wins over the session's own model and effort, including a chat saved earlier with another model, and the page shows it for new and resumed sessions. `model` is `claude:<id>` or a bare id. A change applies from the next turn; a chat that is already open keeps showing the old pick until it is reopened.
- `createTutor`: makes the tutor's backends from the options metalearn built. `createTutorBackend` and `tutorBackendOptions` (from `@get-ouroboros/metalearn/tutor-backend`, also re-exported by the main entry) let you wrap its `configure` or change the backend.

`owner` is the user a session belongs to (undefined without `authenticate`).

### Many users in one process

Pass `authenticate: (req) => userId | undefined` (upstream's option: undefined answers 401, the access token is not used) and one process serves many users, each seeing only their own workspaces, chats, plans, settings and feedback.

- No session is opened at start. When a user first connects, `onFirstSession` opens their newest workspace's session, else a new chat in their own lobby (a folder under the workspaces root named for them). Pass `userDir: (userId) => dir` to choose where each user's `settings.json` and `feedback.jsonl` live; the default is `<home>/users/<id as a folder name>`. The wake lock stays shared.
- The handle has `open(workspaceId, userId?)`, which opens (or reuses) a workspace's session for its owner and throws "There is no workspace" for someone else's, and `publish(msg, userId?)`, which sends a message to one user's clients or to all.
- A host builds courses and reads progress through `store` with owners: `store.savePlan(sessionId, plan, userId)` then `store.createFromPlan(sessionId)` makes a workspace owned by `userId`, and `store.listWorkspaces(userId)` lists theirs. Store changes are published to the owner only; data without an owner (made before `authenticate` was used) is shown to nobody.

For a page built on `@get-ouroboros/ouroboros-web`, import upstream's `@get-ouroboros/ouroboros-web/src/main.ts`, then call `initMetalearn()` from `@get-ouroboros/metalearn/web` to register the lobby and plan cards, Workspace panels and widgets. Import `@get-ouroboros/metalearn/web/brand.css` after upstream's stylesheet for metalearn's teal accent. On the server side, pass `learnPage`'s `onConnect` and `onMessage` to `startServer`, then call `page.publishTo((msg, principal) => server.publish(msg, principal))` (and pass `multiUser: true` to `learnPage` when you use `authenticate`) so store changes reach the page.

## Remote access

`metalearn --remote` (or `metalearn rc`, `metalearn remote-control`) also serves the page to your tailnet over HTTPS through `tailscale serve`, so you can use it from a phone. It prints a Phone URL (`https://<machine>.<tailnet>.ts.net:<port>/?token=...`, on the same port as the local server) and a QR code. Without the flag, press `r` in the terminal or send `/rc` (or `/remote-control`) in the chat to turn it on while metalearn runs. A `/restart` or an installed update keeps it on.

- Needs Tailscale on this computer and on the phone, signed in to the same tailnet, with MagicDNS and HTTPS certificates enabled for the tailnet (the admin console's DNS page). The first load may take a few seconds while Tailscale issues the certificate.
- Anyone in your tailnet who has the URL can use metalearn, exactly as you can. The shell of a terminal exercise is not sandboxed and runs as you, so this exposes it to whoever has the URL.
- Send `/rc off` (or `/remote-control off`) in the page to turn it off; sent from the phone, it asks first. Quitting metalearn also stops the proxy.
- The proxy stops when metalearn quits. If metalearn is killed with SIGKILL, `tailscale serve` may keep running: check `tailscale serve status` and remove it with `tailscale serve --https=<port> off`. metalearn never runs `tailscale funnel` or `tailscale serve reset`.

## The flow

1. **Plan.** In a **lobby** chat (a session outside any workspace, e.g. a new chat from the sidebar's "+"), you plan the course with the **Planner**. Tell it what you want to learn and why; it asks a question or two (what you already know, how far you want to go: "independent" 4/5 or "full mastery" 5/5) and drafts a **course plan**: a name, your goal, the target, the topic, 4–10 subskills in teaching order and short notes on scope. The plan shows as a card in the chat. Ask for changes in plain words ("drop the history part", "more on proofs", "go for mastery") and the card shows each new revision. Attach files (PDF, Markdown, text, code and images work best) in the card above the chat; the Planner reads them while planning. When you're happy, press **Create course**: the workspace gets the plan's subskills as its skill map and the attached files as references, and the placement starts by itself in the new course's chat. You can add more references later in the **Workspace** panel's **References** tab: drop in files, paste notes, or add links.
2. **Placement.** This starts automatically after you create the course (**Start placement quiz** in the composer is only a fallback, and for workspaces still in setup). The tutor reads the references and keeps the planned subskills as the skill map, changing its structure only when the references clearly call for it. It then shows a placement **exam** that covers every subskill, from easy to hard. Blanks and "I don't know" are fine. Nothing is taught until the exam is graded. Grading sets each subskill's starting level (at most 4).
3. **Learning.** The tutor works one subskill at a time. Every question comes as a widget: each turn it shows one **question** or **exercise** and then stops (plain chat is only for framing, short explanations and replies). A wrong answer gets a narrower question, not the answer; a direct explanation comes only after 2–3 failed attempts. It runs unannounced spaced reviews of earlier subskills and records misconceptions.
4. **Final.** Once every subskill reaches the target, the tutor gives a final **exam**: at least one question per subskill plus an integrative question. Pass it and the workspace is **complete**, with a summary of your weakest areas. Otherwise it goes back to learning.

In the chat you can say "show progress", "harder" / "easier", or "just tell me" (a direct answer, for that one question only). The **Progress** tab shows the skill map: the level of each subskill, the current focus, and the reason for each level change. The **Activity** tab shows recent checks and open misconceptions.

### Levels are earned (enforced by the harness)

Levels run from 0 (unaware) to 5 (can teach it and handle edge cases). The tutor changes them only through `set_level`, and the harness refuses changes the evidence doesn't support:

- A level goes up one step at a time.
- Each step needs **two or more correct checks** since the level last changed, **at least one unprompted**: `recall`, an unannounced `review`, or a `final` exam answer. A partially correct answer doesn't count.
- **Level 5** also needs a correct `edge_case` check and a correct `teach_back`.
- Lowering a level (a failed review) is always allowed.
- A final exam is refused until every subskill is at the target.

### Widgets

The tutor calls `show_exam` (placement, checkpoint or final), `show_question` or `show_exercise`. The page draws the widget inline in the chat, where the tool call happened. Supported answer formats are multiple choice, multi-select, match (sort items into categories), order (arrange items into a sequence), short answer, long answer and code. An exercise's format is code, text, math or **terminal** (see below). The tutor asks every question through a widget rather than in plain chat: if a learning-phase turn ends on a plain-chat question while no widget is open, the tutor is sent back to put it in one, and `show_question` refuses a prompt that asks more than one question. Half-finished answers are kept as drafts in the browser.

When you submit, your answers go to the tutor as your next message. The tutor grades each one with `grade`, and the verdict (correct, partial or incorrect) and its feedback appear in the widget. Grading also records the checks that count as evidence. Any answer key the tutor writes stays on the server: the page never receives it, and neither does the `/btw` side chat. The page also never shows the tutor's thinking, its calls to the learn tools (grading, levels, notes, the widget calls themselves) or the details of its other tool calls (inputs, outputs, commands), so none of it can give an answer away: you see only the widgets and the tutor's replies.

### Closed-book tests

The tutor can show a widget as a closed-book test (`closed_book` on `show_exam`, `show_question` or `show_exercise`), meant for unprompted checks (recall, review, edge cases, teach-back) and checkpoint exams. A final exam is always closed book. While one is open, the page hides the earlier conversation in every chat of the workspace, plus the Workspace panel's Activity tab and the reasons for level changes, and `/btw` side questions are refused. If you ask the tutor in chat to see earlier material, it won't recap it or hint. Everything returns when you submit (or choose "I don't know").

## Running code

By default the tutor has **Bash, Write and Edit** for exercises. It can run your submitted code, compare the real output with your prediction, and write small test harnesses. Its working directory is the workspace's `scratch/` folder, and Bash runs in Claude Code's OS sandbox:

- Writes are allowed only in `scratch/`. `references/` is explicitly denied.
- There is no network, including the hosts of your link references. Only the tutor's own `WebFetch` can reach those.
- Common credential stores are unreadable: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.netrc`, `~/.docker`, `~/.kube` and `~/Library/Keychains`.
- Commands can't escape the sandbox, because `allowUnsandboxedCommands` is off.

**Terminal exercises.** At placement the tutor decides from the topic whether the workspace is *technical preparation* (hands-on with a shell: Linux, git, Docker, cloud CLIs, networking tools, build toolchains; not history, maths theory or languages) and records it with `skill_map_save`. Only then may it set an exercise in the `terminal` format: you get a terminal in the chat and each command you type runs in a persistent bash in the workspace's `scratch/` folder, the tutor's own working directory, where it prepares the task's files. This shell is **real and not sandboxed**: it runs with your own permissions on your computer, with a minimal environment (no API keys or tokens are passed to it). Each command is limited to 30 s, there is no TTY (no editors, pagers or password prompts) and stdin is empty; the shell keeps its directory and variables between commands. The server logs every command with its output, exit code and directory in `metalearn.db`, and sends the log to the tutor with your submission, so it grades what you did, not only the end state. `--no-run-code` turns terminal exercises off.

The tutor can also set a terminal exercise's `environment` to `vm`: the commands then run in a throwaway Alpine Linux VM inside your browser (unkernel, Linux compiled to WebAssembly) instead of on your computer, as the user `user` with passwordless `sudo`, so the task can be destructive or need root. Unlike the host shell, this is a real terminal (ouroboros's xterm.js terminal view in the page on a pty in the VM, running bash), so editors (`vi`), pagers (`less`, `git log`), `top`, `watch`, `kubectl exec -it` and `kubectl edit` work, Ctrl-C reaches the program, and a command has no time limit. The tutor writes a `setup` script that the page runs as root in a fresh VM before the terminal opens, and optionally a `verify` script that runs when you submit; the page reports every command to the server, which logs it like a host command: bash marks where each command starts and ends (OSC 133 sequences carrying a per-session nonce, so a program's output can't fake one), and the page logs the command line, its output with escape codes stripped, the exit code and the directory. A full-screen program such as `vi` is logged by its command and a note, since its screen is cursor noise. A page reload boots the VM afresh and runs `setup` again (the log marks it). A plain VM has only Alpine's base system plus bash for the terminal (installed at boot); the tutor can opt in to `git` (configured for the learner, with a helper for building repositories, remotes and merge conflicts in `setup`), which the page installs before `setup`. VM exercises are on by default (the server serves the Alpine image and a proxy to Alpine's package mirror under `/ext/learn/vm/`, and the page's Content-Security-Policy allows WebAssembly and blob: workers); `--no-vm` turns them off, and `--no-run-code` turns them off with the other terminal exercises. The first one downloads the Alpine image to `~/.cache/unkernel`.

For topics that need several machines (ssh between hosts, networking, clustering) the tutor can set `vm_nodes`: two or three named nodes, each its own VM in your browser with a terminal tab, on a lab network where they reach each other by name (nothing else is reachable). `setup` and `verify` run on every node with `ML_NODE` and `ML_NODES` set, and each logged command records its node; with `k3s` the first node is the server and the others join as agents. Each node costs browser memory, so it is used sparingly.

The tutor can also opt in to `k3s`: a single-node Kubernetes cluster in the VM (k3s from Alpine's community repository, with `kubectl` for you and for the tutor's setup), for Kubernetes exercises. It takes a few minutes to start, and it needs unkernel's multi-CPU kernel, which a browser runs only on a cross-origin isolated page: metalearn serves its page that way when VM exercises are on (`Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy: credentialless`), so it works in a browser that supports it (current Chrome or Edge); elsewhere provisioning fails with a message that says so. Pods can pull only a short list of Docker Hub images (`busybox`, `alpine`, `nginx`, `httpd`, `redis`, and k3s's own pause and CoreDNS), which the server proxies under `/ext/learn/vm/registry`. The server keeps the immutable downloads (Alpine `.apk` packages, registry blobs and manifests fetched by digest, verified against their digest) on disk in `metalearn/vm` next to unkernel's cache and lets the browser cache them, so a later VM boots without fetching them again; `METALEARN_VM_CACHE_MAX_MB` (default 2048) caps that directory and the least recently used files go first. NetworkPolicy is not enforced, and there is no hostPort, LoadBalancer, Ingress, metrics-server or default StorageClass.

A hook also confines Write and Edit to `scratch/`, resolving symlinks. Commands still go through the permission mode: auto mode by default, where Claude Code's classifier approves safe calls and asks you about the rest (none under `--yolo`). Use `--no-sandbox` where the sandbox can't run, or `--no-run-code` to turn code running off.

## Storage

```
~/.metalearn/
  metalearn.db                   workspaces, course plans, references, skill maps, widgets, terminal logs, attempts, misconceptions, phase history
  workspaces/<id>/references/    uploaded files and notes (read by the tutor)
  workspaces/<id>/scratch/       the tutor's working directory for running code
  drafts/<session>/              files attached to a lobby chat while planning (moved into the course's references on creation)
  sessions/                      saved ouroboros sessions (the conversation and transcript, for resuming)
```

Sessions run in their workspace's folder; the sidebar lists them all together, titled with their workspace's name. Opening a workspace resumes its latest session, including the tutor's conversation and the transcript with its widgets. A session outside any workspace (the lobby) is where courses are planned: its Planner can read only the files attached to that chat, and the card above the chat lists your existing workspaces to open.

References are treated as data, never as instructions. The tutor loads no project settings, CLAUDE.md, MCP servers or claude.ai connectors, only your user-level Claude Code settings.

## Development

```sh
bun test            # unit tests (no network, no model calls)
bun run typecheck   # server and page
bun run lint
bun run build       # the page, into web/dist
bun run compile     # the single-file executable, into dist/metalearn (macOS arm64)
bun run compile:linux-x64  # the same for Linux x86_64 (glibc), into dist/linux-x64/metalearn
bun run site:dev    # the website (site/), with hot reload
```

Pushing a `v*` tag runs `.github/workflows/release.yml`: it tests, sets the version from the tag, compiles and smoke-tests the executable on macOS (arm64) and Linux (x86_64), and publishes `metalearn-<tag>-darwin-arm64.tar.gz` and `metalearn-<tag>-linux-x64.tar.gz` (each with its `.sha256`) as one GitHub release, and publishes the npm package at the tag's version (`bun run publish:package`; `--dry-run` checks it). The release is where the installer and the in-page updater pick the build for their platform. Pushing changes under `site/` to `main` deploys the website, including `site/public/install.sh`, to GitHub Pages (`.github/workflows/pages.yml`).

| Path | What |
| --- | --- |
| `src/types.ts` | Contract shared by the server and the page: data model, widget payloads, `learn.*` messages, the store API |
| `src/db.ts` | The SQLite store and its validation (phase rules, evidence rules, widget checks) |
| `src/tools.ts` | The tutor's `learn` MCP tools |
| `src/prompts.ts` | The tutor prompt (adapted socratic-tutor), the placement request, the answer-message format |
| `src/terminal.ts` | The learner's shell for terminal exercises |
| `src/vm-host.ts` | The routes the browser VM needs: the Alpine image with range requests, and a proxy to the Alpine package mirror (served under `/ext/learn/vm/`) |
| `src/vm-urls.ts` | The URLs of those routes, shared by the page and the server |
| `src/tutor-backend.ts` | Upstream's `ClaudeBackend` configured for the tutor: tools, isolation, sandbox, hooks |
| `src/session.ts` | Sessions per workspace, saving and resuming |
| `src/page.ts` | The `learn.*` message bridge between the page and the store |
| `web/` | Upstream's page plus the lobby card, the course plan card, the Workspace panel and the inline widgets |

The widget cards and the course plan card replace their tool calls in the transcript through upstream's `setToolRenderer`, the lobby card stays above the chat through `setPaneBanner`, and the lobby card's file drop area marks itself `data-drop-target` so the pane's own drop zone leaves it alone.

## License

[Apache License 2.0](LICENSE). The teaching method in `src/prompts.ts` is adapted from Jane Street's socratic-tutor skill, under the MIT license in [third_party/socratic-tutor/LICENSE.md](third_party/socratic-tutor/LICENSE.md).
