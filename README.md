# metalearn

A Socratic learning harness with a local web UI, built on the [ouroboros](https://github.com/get-ouroboros/ouroboros) packages and the Claude Agent SDK. The tutor can also run on a Google Antigravity model (`--model agy:<id>`; needs the `agy` CLI 1.5.5+, signed in; `agy models` lists ids, effort is part of the id). The agy tutor is read-only (no code running, no host terminal exercises; VM exercises work) and works on macOS only for now.

You create a **learning workspace**, upload references (files, pasted notes, links) and take a **placement quiz**. Then a **Tutor** agent teaches you: it asks questions that make you predict, explain and apply, instead of lecturing. It puts **exams**, **questions** and **exercises** in the chat as interactive widgets and tracks a skill map, raising a level only on evidence. A course in progress can be updated too: add references, or chat with its Planner to revise it. The teaching method is adapted from Jane Street's [socratic-tutor](https://github.com/janestreet/agent_skills/tree/master/socratic-tutor) skill (MIT; see [third_party/socratic-tutor](packages/core/third_party/socratic-tutor)).

You can also talk with the tutor in a [voice call](https://get-ouroboros.github.io/metalearn/docs/voice-calls), with an ElevenLabs API key.

## Install

```sh
curl -fsSL https://get-ouroboros.github.io/metalearn/install.sh | sh
```

This installs the `metalearn` executable to `~/.local/bin` (macOS on Apple Silicon, or Linux on x86_64 with glibc). You need a Claude Code login, or `ANTHROPIC_API_KEY`. Then run `metalearn --open`.

## Documentation

The full documentation is on the website, <https://get-ouroboros.github.io/metalearn/>.

- [Getting started](https://get-ouroboros.github.io/metalearn/docs/getting-started)
- [How it works](https://get-ouroboros.github.io/metalearn/docs/how-it-works)
- [Running code & terminal exercises](https://get-ouroboros.github.io/metalearn/docs/running-code)
- [Voice calls](https://get-ouroboros.github.io/metalearn/docs/voice-calls)
- [CLI options](https://get-ouroboros.github.io/metalearn/docs/cli)
- [Remote access](https://get-ouroboros.github.io/metalearn/docs/remote-access)
- [Storage & privacy](https://get-ouroboros.github.io/metalearn/docs/storage)
- [Embedding](https://get-ouroboros.github.io/metalearn/docs/embedding)
- [Development](https://get-ouroboros.github.io/metalearn/docs/development)
- [Architecture](https://get-ouroboros.github.io/metalearn/docs/architecture)

## Development

```sh
GITHUB_TOKEN=$(gh auth token) bun install   # the token needs read:packages
bun test            # unit tests (no network, no model calls)
bun run typecheck   # the app and every package
bun run lint
bun run start       # build the page and start the server
bun run install-dev # put a dev `metalearn` on PATH
bun run site:dev    # the website (site/), with hot reload
```

The code is a Bun workspace: the `metalearn` command at the root and six packages under `packages/` (protocol, core, vm, client, web and server; see [Architecture](https://get-ouroboros.github.io/metalearn/docs/architecture)).

See [Development](https://get-ouroboros.github.io/metalearn/docs/development) for releases and more.

## License

[Apache License 2.0](LICENSE). The teaching method in `packages/core/src/prompts.ts` is adapted from Jane Street's socratic-tutor skill, under the MIT license in [third_party/socratic-tutor/LICENSE.md](packages/core/third_party/socratic-tutor/LICENSE.md).
