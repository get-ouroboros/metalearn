# Architecture

metalearn is a server and a page built on the [ouroboros](https://get-ouroboros.github.io/) packages. The server runs the tutor through upstream's `ClaudeBackend` and the Claude Agent SDK, and keeps everything in a SQLite store; the page is upstream's page plus metalearn's cards, panels and widgets. The code is a Bun workspace of small packages under `packages/`, the same split upstream ouroboros uses, plus the `metalearn` command at the repository root.

## Packages

| Package | What it holds | Depends on |
| --- | --- | --- |
| `@get-ouroboros/metalearn-protocol` (`packages/protocol`) | The contract shared by the server and the page: the data model, widget payloads, `learn.*` messages and the answers' wire format | nothing |
| `@get-ouroboros/metalearn-core` (`packages/core`) | The learning domain, with no HTTP: the store, the tutor's prompt and tools, sessions, redaction, the learner's shell | protocol |
| `@get-ouroboros/metalearn-vm` (`packages/vm`) | The browser VM for `vm` terminal exercises: its server routes and the page-side code | protocol |
| `@get-ouroboros/metalearn-client` (`packages/client`) | The page's state and logic, free of the DOM | protocol |
| `@get-ouroboros/metalearn-web` (`packages/web`) | The page: cards, panels and widgets, and the built standalone page | client, protocol, vm |
| `@get-ouroboros/metalearn-server` (`packages/server`) | `startMetalearn` and `learnPage`, which put the above behind upstream's server | core, protocol, vm, web |

Each also depends on the matching upstream packages. The `metalearn` command (`src/` and `test/` at the repository root) is a private app on top of them and is not published.

## Server

| Path | What |
| --- | --- |
| `packages/protocol/src/types.ts` | Contract shared by the server and the page: data model, widget payloads, `learn.*` messages, the store API |
| `packages/protocol/src/answers.ts` | The wire format of a learner's answers, shared by the server and the page |
| `packages/core/src/db.ts` | The SQLite store and its validation (phase rules, evidence rules, widget checks) |
| `packages/core/src/tools.ts` | The tutor's `learn` MCP tools |
| `packages/core/src/prompts.ts` | The tutor prompt (adapted socratic-tutor), the placement request, the answer-message format |
| `packages/core/src/question-guard.ts` | Keeps the tutor's questions in widgets, one question each |
| `packages/core/src/redact.ts` | What the page may see of the tutor's work: no thinking and no tool inputs or outputs, so nothing gives an answer away |
| `packages/core/src/terminal.ts` | The learner's shell for terminal exercises |
| `packages/core/src/tutor-backend.ts` | Upstream's `ClaudeBackend` configured for the tutor: tools, isolation, sandbox, hooks |
| `packages/core/src/session.ts` | Sessions per workspace, saving and resuming |
| `packages/core/src/voice.ts` | [Voice calls](./voice-calls): the API key store, the ElevenLabs requests, which chats are in a call and the note that tells the tutor |
| `packages/core/src/defaults.ts` | metalearn's name and model defaults |
| `packages/vm/src/server.ts` | The routes the browser VM needs: the Alpine image with range requests, and a proxy to the Alpine package mirror (served under `/ext/learn/vm/`) |
| `packages/vm/src/urls.ts` | The URLs of those routes, shared by the page and the server |
| `packages/server/src/page.ts` | The `learn.*` message bridge between the page and the store |
| `packages/server/src/embed.ts` | `startMetalearn`; see [Embedding](./embedding) |
| `src/cli.ts` | Command-line parsing, apart from `index.ts` so it can be tested |
| `src/index.ts` | The `metalearn` command: flags, the first session, terminal keys, `/restart`, self-update and remote control |
| `src/banner.ts` | The startup banner |

## Page

| Path | What |
| --- | --- |
| `packages/web/src/` | Upstream's page plus the lobby card, the course plan card, the Workspace panel and the inline widgets |
| `packages/web/src/main.ts` | The standalone page's entry: upstream's page, then `initMetalearn()` and the teal accent (`brand.css`) |
| `packages/web/src/embed.ts` | `initMetalearn()`, the entry for a host's own page |
| `packages/client/src/state.ts` | The client store: workspaces, snapshots and the viewed session's workspace, fed by `learn.*` messages |
| `packages/client/src/learn.ts` | The page's pure logic, free of the DOM so tests can run it: answer encoding and drafts, scoring, closed-book hiding |
| `packages/web/src/widgets.ts` | The inline exam, question and exercise cards |
| `packages/web/src/workspace.ts` | The Workspace panel: Progress, References and Activity tabs |
| `packages/web/src/workspaces.ts` | The lobby card |
| `packages/web/src/plan.ts` | The course plan card |
| `packages/vm/src/web/vm.ts` | The Alpine VM behind `vm` terminal exercises, run by unkernel in the browser; loaded only by a dynamic `import()` |
| `packages/vm/src/web/term.ts`, `shell.ts`, `protocol.ts` | The learner's terminal in the VM: the xterm view, the shell on a pty, and the marks that let the page log each command |
| `packages/vm/src/web/cluster.ts`, `net.ts` | Multi-node exercises: running scripts on every node, and the lab network between the VMs |
| `packages/vm/src/web/git.ts`, `k3s.ts` | The `git` and `k3s` VM features' provisioning scripts |
| `packages/vm/dev/` | A standalone page for trying the VM (`bun run vm:dev`) |

The widget cards and the course plan card replace their tool calls in the transcript through upstream's `setToolRenderer`, the lobby card stays above the chat through `setPaneBanner`, and the lobby card's file drop area marks itself `data-drop-target` so the pane's own drop zone leaves it alone.

## Teaching method and license

The teaching method in `packages/core/src/prompts.ts` is adapted from Jane Street's [socratic-tutor](https://github.com/janestreet/agent_skills/tree/master/socratic-tutor) skill, which is MIT licensed. Its text and license are kept in `packages/core/third_party/socratic-tutor`. The rest of metalearn is under the Apache License 2.0.
