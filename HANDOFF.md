# Handoff: what the ouroboros packages still need for clean reuse

metalearn is built on `@get-ouroboros/ouroboros-server` and `@get-ouroboros/ouroboros-web` **3.3.0**. This lists only what needs a change in the upstream ouroboros packages.

## Still open

### Let the "restarting" update status reach the page, and say when an install is under way

**What metalearn needs.** `Updater.install()` publishes `installing: { phase: "restarting" }` and calls the app's `restart` on the same tick. An app's restart stops the server first, and `startServer`'s `stop()` closes every socket at once (`server.stop(true)`), so the frame never reaches the page, and Settings stays on "Verifying…" while the sessions close. Also, a `/restart` started while an update downloads would relaunch the old executable while the download goes on in the wrapper process. The app can tell an install is under way only from `updater.get().installing`, which is set once the download starts, not while `install()` waits for a check already in flight.

**What it does in the meantime.** `src/index.ts`: the `Updater`'s `restart` callback passes a 100 ms delay to metalearn's `restart()`, which waits that long (after printing its status line) before tearing anything down, as `startServer` itself does after `{ type: "restarted" }`. `rebuild()`, which runs before every `/restart`, refuses while `updater.get().installing` is set.

**Upstream change.** Have `Updater` give the "restarting" status time to go out before it calls `restart` (or have `startServer`'s `stop()` let pending frames flush). Expose whether an install has begun (an `installing` getter that covers the wait for a running check), and have `startServer` refuse `/restart` while it does, since it already holds the updater.

## Resolved in 3.3.0

- Narration told apart from thinking: the Claude backend now emits prose the tutor wrote before a tool call as a `narration` event (its one-line summary), not as `thinking`, and the page shows it as faint text where text goes. `redactEvent` (`src/redact.ts`) keeps the tutor's own narration for the learner and drops a subagent's, as it does their text; thinking is still dropped. The tutor's prompt (`src/prompts.ts`) and the `grade` reply and `intro` field (`src/tools.ts`) now say such prose reaches the learner only as a faint one-line summary, so explanations still go in the next widget's `intro`, and the prose must never hold an answer or a closed-book hint. The backend's default `narration: "separate"` holds each thinking block until it ends; that costs metalearn nothing, since it shows no thinking.
- Self-update: `src/index.ts` creates the server package's `Updater` with `{ repo: "get-ouroboros/metalearn", asset: "metalearn" }` (from `package.json`'s `repository`; binary mode in the compiled executable, source mode in a checkout) and passes it to `startServer({ updater })`, which answers the page's check and install requests and broadcasts the status. Automatic checks follow the Settings toggle and `METALEARN_NO_UPDATE_CHECK`. An install relaunches through metalearn's own `restart()`, on the same URL with every chat resumed. The README and the site's Getting started page no longer say that re-running the installer is the only way to update.

## Resolved in 3.2.0

- Messages for the agent only: `src/page.ts` sends the placement request and every widget submission with `session.after(TUTOR, text, undefined, undefined, { hidden: true })`. The `user` event is saved with `hidden: true` and the page shows no bubble, whether the message goes at once or waits for the running turn. The page no longer looks for these bubbles by their rendered text and hides them (that code is gone from `web/widgets.ts`). Transcripts saved before the change still hold them as visible events, so `redactHistory` (`src/redact.ts`) marks them `hidden: true` when such a session is restored, and recognises them by their prefixes with `isHarnessMessage` (`src/prompts.ts`).
