# Handoff: what the ouroboros packages still need for clean reuse

metalearn is built on `@get-ouroboros/ouroboros-server` and `@get-ouroboros/ouroboros-web` **4.3.1**. This lists only what needs a change in the upstream ouroboros packages.

## Still open

### Let the "restarting" update status reach the page, and say when an install is under way

**What metalearn needs.** `Updater.install()` publishes `installing: { phase: "restarting" }` and calls the app's `restart` on the same tick. An app's restart stops the server first, and `startServer`'s `stop()` closes every socket at once (`server.stop(true)`), so the frame never reaches the page, and Settings stays on "Verifying…" while the sessions close. Also, a `/restart` started while an update downloads would relaunch the old executable while the download goes on in the wrapper process. The app can tell an install is under way only from `updater.get().installing`, which is set once the download starts, not while `install()` waits for a check already in flight.

**What it does in the meantime.** `src/index.ts`: the `Updater`'s `restart` callback passes a 100 ms delay to metalearn's `restart()`, which waits that long (after printing its status line) before tearing anything down, as `startServer` itself does after `{ type: "restarted" }`. `rebuild()`, which runs before every `/restart`, refuses while `updater.get().installing` is set.

**Upstream change.** Have `Updater` give the "restarting" status time to go out before it calls `restart` (or have `startServer`'s `stop()` let pending frames flush). Expose whether an install has begun (an `installing` getter that covers the wait for a running check), and have `startServer` refuse `/restart` while it does, since it already holds the updater.

### Export the QR code of the Phone URL from ouroboros-server

**What metalearn needs.** A QR code of the Phone URL for the terminal, so a phone can scan it.

**What it does in the meantime.** `src/banner.ts` renders it with the `uqr` dependency (`qrCode`), copied from the upstream app.

**Upstream change.** Export `qrCode` from `@get-ouroboros/ouroboros-server`, so apps don't copy it.

## Resolved in 4.1.0

- Remote control over Tailscale: `src/index.ts` imports `findTailnet`, `RemoteControl` and `Tailnet` from the server package and passes `startServer({ remoteControl })`, which answers the page's `/rc` and `/rc off` and publishes the Phone URL. The terminal follows `remote.subscribe(...)` for its output; startup and the `r` key call `remote.enable(server.port)`. The copied `src/tailscale.ts` and its tests are gone, and the page can now turn remote control off.

## Resolved in 3.3.0

- Narration told apart from thinking: the Claude backend now emits prose the tutor wrote before a tool call as a `narration` event (its one-line summary), not as `thinking`. metalearn chooses to keep hiding it: `redactEvent` (`src/redact.ts`) drops narration as it drops thinking, now by name rather than as thinking, since nothing checks that such prose holds no answer. The tutor's prompt (`src/prompts.ts`) still tells it that prose before a tool call never reaches the learner, and to put explanations in the next widget's `intro`. The backend's default `narration: "separate"` holds each thinking block until it ends; that costs metalearn nothing, since it shows neither.
- Self-update: `src/index.ts` creates the server package's `Updater` with `{ repo: "get-ouroboros/metalearn", asset: "metalearn" }` (from `package.json`'s `repository`; binary mode in the compiled executable, source mode in a checkout) and passes it to `startServer({ updater })`, which answers the page's check and install requests and broadcasts the status. Automatic checks follow the Settings toggle and `METALEARN_NO_UPDATE_CHECK`. An install relaunches through metalearn's own `restart()`, on the same URL with every chat resumed. The README and the site's Getting started page no longer say that re-running the installer is the only way to update.

## Resolved in 3.2.0

- Messages for the agent only: `src/page.ts` sends the placement request and every widget submission with `session.after(TUTOR, text, undefined, undefined, { hidden: true })`. The `user` event is saved with `hidden: true` and the page shows no bubble, whether the message goes at once or waits for the running turn. The page no longer looks for these bubbles by their rendered text and hides them (that code is gone from `web/widgets.ts`). Transcripts saved before the change still hold them as visible events, so `redactHistory` (`src/redact.ts`) marks them `hidden: true` when such a session is restored, and recognises them by their prefixes with `isHarnessMessage` (`src/prompts.ts`).
