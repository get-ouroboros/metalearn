# Handoff: what the ouroboros packages still need for clean reuse

metalearn is built on `@get-ouroboros/ouroboros-server` and `@get-ouroboros/ouroboros-web` **4.11.0**. This lists only what needs a change in the upstream ouroboros packages.

## Still open

- **Prose before a tool call, told apart while it streams.** metalearn must not show the tutor's prose written before a tool call in the same response. Under a widget it reads as a comment on the previous, graded card. The Claude backend emits it as `narration` only when the API returns it as a narration thinking block. Often it comes as ordinary text blocks, streamed live as `text` events, and nothing says a `tool_use` followed in the same message. In the meantime `redacting` (`src/redact.ts`) holds every top-level `text` event until `send` settles. It drops held text when a top-level tool call follows, and drops all text after a widget call. So the chat text that ends a turn is no longer streamed live; `redactHistory` applies the same rule to saved transcripts. Upstream fix: a Claude backend option (e.g. `preToolText: "narration"`) that holds each message's text blocks until the message ends, then emits them as `narration` when it stopped for `tool_use` and as `text` otherwise. An alternative is an event marking the end of each assistant message with its stop reason, so a wrapper can make that call itself.

## Resolved in 4.4.0

- Update installs and restarts no longer cut each other off: the `Updater` waits 100 ms after publishing the "restarting" status before it calls `restart`, so the page sees it, and `startServer` refuses a `/restart` while `updater.installing` is set (and an install while a restart is under way). The `Updater`'s `restart` callback in `src/index.ts` now calls metalearn's `restart()` with no delay; `restart()` lost its `delayMs` parameter, and `rebuild()` no longer checks `updater.get().installing`.
- `qrCode` exported from the server package: `src/banner.ts` imports it for the Phone URL's QR code. Its own copy and tests are gone, and so is the `uqr` dependency. The QR code's colors now follow the environment (`NO_COLOR`, `FORCE_COLOR`, `TERM=dumb`), as metalearn's other terminal output already did.

## Resolved in 4.1.0

- Remote control over Tailscale: `src/index.ts` imports `findTailnet`, `RemoteControl` and `Tailnet` from the server package and passes `startServer({ remoteControl })`, which answers the page's `/rc` and `/rc off` and publishes the Phone URL. The terminal follows `remote.subscribe(...)` for its output; startup and the `r` key call `remote.enable(server.port)`. The copied `src/tailscale.ts` and its tests are gone, and the page can now turn remote control off.

## Resolved in 3.3.0

- Narration told apart from thinking: the Claude backend now emits prose the tutor wrote before a tool call as a `narration` event (its one-line summary), not as `thinking`. metalearn chooses to keep hiding it: `redactEvent` (`src/redact.ts`) drops narration as it drops thinking, now by name rather than as thinking, since nothing checks that such prose holds no answer. The tutor's prompt (`src/prompts.ts`) still tells it that prose before a tool call never reaches the learner, and to put explanations in the next widget's `intro`. The backend's default `narration: "separate"` holds each thinking block until it ends; that costs metalearn nothing, since it shows neither.
- Self-update: `src/index.ts` creates the server package's `Updater` with `{ repo: "get-ouroboros/metalearn", asset: "metalearn" }` (from `package.json`'s `repository`; binary mode in the compiled executable, source mode in a checkout) and passes it to `startServer({ updater })`, which answers the page's check and install requests and broadcasts the status. Automatic checks follow the Settings toggle and `METALEARN_NO_UPDATE_CHECK`. An install relaunches through metalearn's own `restart()`, on the same URL with every chat resumed. The README and the site's Getting started page no longer say that re-running the installer is the only way to update.

## Resolved in 3.2.0

- Messages for the agent only: `src/page.ts` sends the placement request and every widget submission with `session.after(TUTOR, text, undefined, undefined, { hidden: true })`. The `user` event is saved with `hidden: true` and the page shows no bubble, whether the message goes at once or waits for the running turn. The page no longer looks for these bubbles by their rendered text and hides them (that code is gone from `web/widgets.ts`). Transcripts saved before the change still hold them as visible events, so `redactHistory` (`src/redact.ts`) marks them `hidden: true` when such a session is restored, and recognises them by their prefixes with `isHarnessMessage` (`src/prompts.ts`).
