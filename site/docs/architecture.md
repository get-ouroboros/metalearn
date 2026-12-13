# Architecture

metalearn is a server (`src/`) and a page (`web/`) built on the [ouroboros](https://get-ouroboros.github.io/) packages. The server runs the tutor through upstream's `ClaudeBackend` and the Claude Agent SDK, and keeps everything in a SQLite store; the page is upstream's page plus metalearn's cards, panels and widgets.

## Server

| Path | What |
| --- | --- |
| `src/types.ts` | Contract shared by the server and the page: data model, widget payloads, `learn.*` messages, the store API |
| `src/db.ts` | The SQLite store and its validation (phase rules, evidence rules, widget checks) |
| `src/tools.ts` | The tutor's `learn` MCP tools |
| `src/prompts.ts` | The tutor prompt (adapted socratic-tutor), the placement request, the answer-message format |
| `src/answers.ts` | The wire format of a learner's answers, shared by the server and the page |
| `src/question-guard.ts` | Keeps the tutor's questions in widgets, one question each |
| `src/redact.ts` | What the page may see of the tutor's work: no thinking and no tool inputs or outputs, so nothing gives an answer away |
| `src/terminal.ts` | The learner's shell for terminal exercises |
| `src/vm-host.ts` | The routes the browser VM needs: the Alpine image with range requests, and a proxy to the Alpine package mirror (served under `/ext/learn/vm/`) |
| `src/vm-urls.ts` | The URLs of those routes, shared by the page and the server |
| `src/tutor-backend.ts` | Upstream's `ClaudeBackend` configured for the tutor: tools, isolation, sandbox, hooks |
| `src/session.ts` | Sessions per workspace, saving and resuming |
| `src/page.ts` | The `learn.*` message bridge between the page and the store |
| `src/cli.ts` | Command-line parsing, apart from `index.ts` so it can be tested |
| `src/index.ts` | The `metalearn` command: flags, the first session, terminal keys, `/restart`, self-update and remote control |
| `src/embed.ts` | The package's main entry: `startMetalearn` and the re-exports; see [Embedding](./embedding) |
| `src/banner.ts` | The startup banner |
| `src/defaults.ts` | metalearn's name and model defaults |

## Page

| Path | What |
| --- | --- |
| `web/` | Upstream's page plus the lobby card, the course plan card, the Workspace panel and the inline widgets |
| `web/main.ts` | The standalone page's entry: upstream's page, then `initMetalearn()` and the teal accent (`brand.css`) |
| `web/embed.ts` | `initMetalearn()`, the entry for a host's own page |
| `web/state.ts` | The client store: workspaces, snapshots and the viewed session's workspace, fed by `learn.*` messages |
| `web/learn.ts` | The page's pure logic, free of the DOM so tests can run it: answer encoding and drafts, scoring, closed-book hiding |
| `web/widgets.ts` | The inline exam, question and exercise cards |
| `web/workspace.ts` | The Workspace panel: Progress, References and Activity tabs |
| `web/workspaces.ts` | The lobby card |
| `web/plan.ts` | The course plan card |
| `web/vm.ts` | The Alpine VM behind `vm` terminal exercises, run by unkernel in the browser; loaded only by a dynamic `import()` |
| `web/vm-term.ts`, `web/vm-shell.ts`, `web/vm-protocol.ts` | The learner's terminal in the VM: the xterm view, the shell on a pty, and the marks that let the page log each command |
| `web/vm-cluster.ts`, `web/vm-net.ts` | Multi-node exercises: running scripts on every node, and the lab network between the VMs |
| `web/vm-git.ts`, `web/vm-k3s.ts` | The `git` and `k3s` VM features' provisioning scripts |
| `web/vm-dev.ts` | A standalone page for trying the VM (`bun run vm:dev`) |

The widget cards and the course plan card replace their tool calls in the transcript through upstream's `setToolRenderer`, the lobby card stays above the chat through `setPaneBanner`, and the lobby card's file drop area marks itself `data-drop-target` so the pane's own drop zone leaves it alone.

## Teaching method and license

The teaching method in `src/prompts.ts` is adapted from Jane Street's [socratic-tutor](https://github.com/janestreet/agent_skills/tree/master/socratic-tutor) skill, which is MIT licensed. Its text and license are kept in `third_party/socratic-tutor`. The rest of metalearn is under the Apache License 2.0.
