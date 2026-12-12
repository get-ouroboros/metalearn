# Embedding in another app

`@get-ouroboros/metalearn` is published to GitHub Packages, so a Bun app can run metalearn's server inside its own process, or reuse its page parts in a page built on `@get-ouroboros/ouroboros-web`. The package ships TypeScript sources, so it needs Bun 1.4 or later.

## Install

Add the GitHub Packages registry for the `@get-ouroboros` scope to your `bunfig.toml`:

```toml
[install.scopes]
"@get-ouroboros" = { url = "https://npm.pkg.github.com", token = "$GITHUB_TOKEN" }
```

Then install with a token that has `read:packages` (GitHub Packages asks for one even for public packages):

```sh
GITHUB_TOKEN=$(gh auth token) bun add @get-ouroboros/metalearn
```

## Run the server

```ts
import { startMetalearn } from "@get-ouroboros/metalearn";

const ml = await startMetalearn({ home: "/data/metalearn" });
console.log(ml.url); // http://<label>.localhost:<port>/?token=...
// later
await ml.stop();
```

`startMetalearn` runs the same server as the `metalearn` command, minus the CLI, the terminal keys, `/restart`, self-update and remote control. It never calls `process.exit`. All options are optional:

| Option | Meaning |
| --- | --- |
| `home` | Data directory; see [Storage & privacy](./storage) |
| `port` | Port; default `0`, a free port |
| `host` | The page's `<label>.localhost` host name (default a random one); the server always listens on 127.0.0.1 |
| `token` | Access token for the page and the WebSocket |
| `model`, `effort` | Tutor model and effort, as for the [CLI](./cli) |
| `code` | `"sandbox"`, `"open"` or `"off"`: how the tutor runs code (`--no-sandbox` is `"open"`, `--no-run-code` is `"off"`) |
| `yolo` | Skip permission prompts |
| `terminal` | Allow terminal exercises |
| `webDir` | The built page to serve; default the package's prebuilt `web/dist` |
| `onWarning` | Called with warnings instead of printing them |

It returns `{ url, host, port, token, store, sessions, stop() }`. `store` is the SQLite store and `sessions` the session manager.

The building blocks are importable by module: `@get-ouroboros/metalearn/db`, `/session`, `/page`, `/tools`, `/types` and `/terminal`.

## Use the page parts in your own page

For a page built on `@get-ouroboros/ouroboros-web`, import upstream's main module first, then register metalearn's lobby and plan cards, Workspace panels and widgets:

```ts
import "@get-ouroboros/ouroboros-web/src/main.ts";
import { initMetalearn } from "@get-ouroboros/metalearn/web";

initMetalearn();
```

For metalearn's teal accent, also import `@get-ouroboros/metalearn/web/brand.css` after upstream's main module.

On the server side, pass `learnPage`'s `onConnect` and `onMessage` to upstream's `startServer`, so the page's `learn.*` messages reach the store, then call `page.publishTo((msg) => server.publish(msg))` so store changes reach every page.

## Releases

A `v*` tag publishes the package at the tag's version, alongside the executables.
