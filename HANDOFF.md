# Handoff: what the ouroboros packages still need for clean reuse

metalearn is built on `@get-ouroboros/ouroboros-server`, `@get-ouroboros/ouroboros-web` and `@get-ouroboros/ouroboros-terminal` **6.3.0**. This lists only what needs a change in the upstream ouroboros packages.

## Still open

Nothing.

## Resolved in 6.2.0

- The token in a path for extension routes: a request to `/t/<token>/ext/<name>/...` reaches the extension's `onRequest` with `/t/<token>` stripped from `url`. The browser VM's `apk` and the "k3s" feature's registry requests go through unkernel's `fetchRoutes`, which appends the guest's path to a fixed base string, so `apkRouteBase` and `registryRouteBase` (`src/vm-urls.ts`) now return `<origin>/t/<token>/ext/learn/vm/apk` and `.../registry` (no prefix without a token: with `authenticate` the cookie decides). `proxyApk` and `proxyRegistry` (`src/vm-host.ts`) read the guest path from `url.pathname` after their prefix, as real path segments, and ignore a query (containerd adds `?ns=docker.io`). The `path=` parameter, `apkPathOf` and `routePathOf` are gone. The path is never decoded, so a `+` in a package name survives and `%2F` is refused by the allowlists.
- Cross-origin isolation for the page: `startServer`'s `pageHeaders`. When the VM mode is on, `startMetalearn` and the CLI pass `vmPageHeaders` (`src/vm-host.ts`), which adds `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` (not `require-corp`, so cross-origin images in the transcript still load). The page can then run unkernel's SMP kernel, which the "k3s" feature needs; the dev page (`scripts/vm-dev.config.ts`) sets the same headers. The routes' own responses are same-origin and need no `Cross-Origin-Resource-Policy`.

## Resolved in 6.1.0

- The page can compile WebAssembly: `startServer`'s `contentSecurityPolicy`. When the VM mode is on, metalearn passes `vmPageCsp` (`src/vm-host.ts`): `script-src` gains `'wasm-unsafe-eval'`, and `worker-src` is `'self' blob:` because unkernel's web entry starts its workers from `blob:` URLs (they inherit the page's policy, so the kernel compiles there too).
- Extension HTTP routes: `ExtensionHandlers.name` and `onRequest`. `learnPage`'s extension is named `learn`, and its `onRequest` serves the Alpine image (`VM_DISTRO_PATH`, with `Range`) and the package mirror (`VM_APK_PATH`) through `vmHandler`. The VM mode is now on by default whenever code running is (`--no-vm` turns it off), and the dev page (`bun run vm:dev`) is only a test harness.

## Resolved in 5.1.0

- A hook for rendering tool calls: `setToolRenderer` from `extend.ts`. `initWidgets` (`web/widgets.ts`) registers a renderer for each of the tutor's widget tools (`mcp__learn__show_exam`, `show_question`, `show_exercise`). It returns one card per tool call id, live and on replay, and nothing for a failed call. A replayed card stays quiet: it doesn't focus or scroll. `initPlan` (`web/plan.ts`) registers one for `mcp__plan__plan_save`, which returns a slot per completed call, and keeps the course plan card in the latest connected slot. The tool-row scanning is gone, along with the reads of `panes[role].tools` and `turns`, the hiding of upstream's rows and groups, and the tool-row part of both observers. Two observers remain, both for metalearn's own needs. `web/widgets.ts` still watches the pane logs for closed-book hiding (`applyClosedBook`). `web/plan.ts` watches the primary log to put the card back when a rewind or clear removes the slot holding it, and to keep it at the end of the log when its plan has no tool row.
- A banner slot above a pane's transcript: `setPaneBanner`. `place` (`web/workspaces.ts`) makes the lobby card the primary pane's banner while a lobby chat is open and removes it otherwise. The `MutationObserver` that re-inserted the card and the write to `pane.stick` are gone.
- Drags over a nested drop target: `data-drop-target`. `fileDropZone` (`web/parts.ts`) marks its drop area with it, and the synthetic `dragleave` on the pane root is gone.

## Resolved in 4.14.0

- One server for several users (asked for by metalearn-enterprise, which embeds metalearn): `startServer`'s `authenticate` replaces the token check and gives every connection a principal, `SessionManager` records each session's owner, and the server sends each user only their own sessions, settings (`settingsFor`) and feedback (`feedbackFor`) on a per-user topic, with `publish(msg, principal)` for one user and `onFirstSession` to open a new user's first chat. `startMetalearn` (`src/embed.ts`) passes `authenticate` through, builds the per-user stores under `userDir`, and opens a user's newest workspace or their own lobby in `onFirstSession`. `learnPage` (`src/page.ts`) answers with `ctx.principal`'s workspaces only and publishes store changes to the owner's topic.

## Resolved in 4.12.0

- Folder workspaces fully off without a root. `createSessionManager` (`src/session.ts`) builds the `SessionManager` with no root, so the sidebar shows no per-folder groups or "Open folder…". The composer now leaves `/open` out when the server sends no root, so metalearn needs nothing for it. `web/main.ts` calls the new `setSessionGroupLabel("Chats")` from `extend.ts`, so the sidebar's single group (the lobby and every learning workspace's chats) is no longer headed "Current directory".

## Resolved in 4.11.0

- Prose before a tool call, told apart while it streams: `tutorBackendOptions` (`src/tutor-backend.ts`) passes the Claude backend `preToolText: "narration"`, so text the tutor writes before a tool call in the same API response arrives as `narration` and stays out of the turn's text; `redactEvent` (`src/redact.ts`) drops it like thinking. The backend now emits the remaining text a response at a time rather than delta by delta. `redacting` still holds top-level text until `send` settles. The reason is metalearn's own: a response can end on text and a later response of the same turn still call a tool, because metalearn's `askInWidgets` Stop hook (`src/question-guard.ts`) sends the tutor back to put a plain-chat question in a widget. Upstream can't tell those apart while the text streams, so nothing more is asked of it. `redactHistory` keeps the same rule for saved transcripts.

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
