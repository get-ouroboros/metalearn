# Handoff: what the ouroboros packages still need for clean reuse

metalearn is built on `@get-ouroboros/ouroboros-core`, `@get-ouroboros/ouroboros-server`, `@get-ouroboros/ouroboros-client`, `@get-ouroboros/ouroboros-web` and `@get-ouroboros/ouroboros-terminal` **7.24.0**. This lists only what needs a change in the upstream ouroboros packages.

## Still open

Nothing.

## Resolved in 7.24.0

- Observing live session events without taking them from the transcript: `onSessionEvent`. In a voice call, `initCall` (`packages/web/src/call.ts`) registers `hear` with it to read the tutor's chat text aloud when a turn ends; a replayed history isn't reported, so it is never read. Before, it wrapped `setNotificationText`, which an embedder setting its own wording would have silently replaced.

## Resolved in 7.12.1

- Extension routes that check their own credential: `ExtensionHandlers.publicRoutes`. The agy tutor calls metalearn's tools as HTTP MCP servers at `/ext/learn/mcp/<secret>/<server>` (`AgyToolBridge`, `packages/core/src/agy-tools.ts`) and can send neither the token nor a session cookie. The "learn" extension (`learnPage`, `packages/server/src/page.ts`) marks those routes public, and the bridge checks the secret in the path. The tool URLs no longer carry `/t/<token>`, and `startMetalearn` (`packages/server/src/embed.ts`) offers agy models with its new `agy` option, also with `authenticate`. Before, agy worked only in the metalearn command.

## Resolved in 7.6.0

- Naming the host app in the sidebar's version label: upstream now shows `appName` with the version from `startServer`'s `version` option. The CLI (`src/index.ts`) passes metalearn's package version, and `startMetalearn` (`packages/server/src/embed.ts`) passes its new `version` option, by default the `@get-ouroboros/metalearn-server` package version, so the label reads "metalearn v0.1.0" instead of "Ouroboros v7.5.0".

## Resolved in 7.0.0

- The core/server split: metalearn depends on `@get-ouroboros/ouroboros-core` and imports the domain from it (sessions, backends, stores, `toolUseIdOf`, `compiled` from `/compiled`), the host utilities (`startServer`, `qrCode`, `ServerExtension` and the like) from `@get-ouroboros/ouroboros-server`, and the shared types (`AgentEvent`, `Backend`, `Effort`, `EFFORTS`, `FixedRole`, `SessionEvent`, `TurnResult`) from `@get-ouroboros/ouroboros-protocol`. No deep imports into the server are left.
- The client/web split: the page imports the connection, bus, state and `storageKey` from `@get-ouroboros/ouroboros-client`, the extension points and panes from `@get-ouroboros/ouroboros-web/extend`, the UI kit from `@get-ouroboros/ouroboros-web/ui` and upstream's page entry from `@get-ouroboros/ouroboros-web/page`. No `ouroboros-web/src/*` imports are left.

## Resolved in 6.7.0

- Changing a role's fixed model or effort while its session lives: `Session.setFixed`. `syncTutorFixed` (`packages/core/src/session.ts`) asks `startMetalearn`'s `tutor(principal)` again for a live session's owner and calls `setFixed` with what it fixes now (`tutorFixed`, the same reasons as at build time). `startMetalearn` (`packages/server/src/embed.ts`) runs it when a client connects (sending that socket the new state itself when the fix changed, since it got the old one and isn't subscribed yet) and in `authorizeMessage` before each message, so the Session's own refusals use the current fix. `fixedTutorGuard` is gone. A chat or edit carrying another model or effort than the fixed one is now refused by the Session rather than stripped. An idle page sees the change at its next connect or message.
- Hiding a pane's whole transcript: `setPaneCutoff(role, { all: true, placeholder })`. `applyClosedBook` (`packages/web/src/widgets.ts`) gives each role one cutoff, chosen by `closedBookCutoffs` (`packages/client/src/learn.ts`): `before` the test's call in the pane holding its card, else `all` in every pane (another chat's test, or this chat's after a rewind or clear removed the card). The widget renderers' `removed` callback (`callRemoved`) reapplies it at once when a rewind or clear drops a card, so the transcript isn't shown in between. `hideAll`, the `data-metalearn-closed-book-all` attribute and its CSS rule, and `packages/web/src/foot.ts` are gone.
- Knowing when a tool renderer's element leaves the log: `setToolRenderer(name, render, { removed })`. `packages/web/src/plan.ts` registers `slotRemoved` for `mcp__plan__plan_save`, which moves the plan card to the last remaining slot or the pane foot (after a frame on a replay, which renders the slot again). The `MutationObserver` on the primary log is gone.

## Resolved in 6.6.0

- Hiding the model and effort pickers for a fixed role: `RoleOption.fixed`. `tutorRole` (`packages/core/src/session.ts`) sets it from `startMetalearn`'s `tutor(principal)` (a model as the backend applies it, so a blank or non-Claude model fixes nothing), with the reason "The tutor's model is set by your administrator." (or effort, or both). The `Session` refuses the changes itself, `edit`'s new `spec`/`effort` included, and the page disables the pickers and leaves out `/model` and `/effort`. `fixedTutorGuard` now strips `spec`/`effort` from `edit` too and stays only as the backstop for a live change (still open, above).
- Leaving out a session's coding-agent features: `SessionFeatures.questions`, `suggestions` and `research`. `buildSession` (`packages/core/src/session.ts`) passes all three off, so no backend (tutor, side chat or Planner) gets `outstandingQuestions`, `suggestSessions` or `research`, and the page doesn't offer them. `tutorBackendOptions` (`packages/core/src/tutor-backend.ts`) no longer drops them.
- Explaining why a tool call was denied: `askPermission` may answer `{ allow: false, message }`. With permission prompts off, `tutorBackendOptions` answers `{ allow: false, message: NO_PERMISSION_PROMPTS }`; the `denyPrompts` wrapper around upstream's `canUseTool` is gone.
- Hiding a pane's earlier transcript: `setPaneCutoff`. `applyClosedBook` (`packages/web/src/widgets.ts`) sets a cutoff before the open closed-book test's tool call, with its notice as the placeholder, and clears it when the test closes. The `data-metalearn-closed-book-hidden` attribute and the pane-log `MutationObserver` are gone. Hiding the other chats of the workspace is still open, above.
- Keeping an extension card in place: `setPaneFoot`. When the plan has no `plan_save` slot, `packages/web/src/plan.ts` makes the card the primary pane's foot instead of appending it to the log and moving it back. What remains of its observer only handles a slot removed by a rewind (still open, above).
- Turning a session's side chat off for a while: `Session.setSideChat`. `pauseSideChatsOnClosedBook` (`packages/core/src/session.ts`) turns the tutor's side chat off with `SIDE_REFUSED` while a closed-book test is open in the workspace and on again after, and `buildSession` does so for a session built while one is open. The page leaves `/btw` out meanwhile. `pausedDuringClosedBook` is gone.

## Resolved in 6.5.0

- Each API response's token usage: `ClaudeBackendOptions.onApiUsage`. `startMetalearn({ onUsage(owner, usage) })` (`packages/server/src/embed.ts`) passes it to `SessionDeps.onUsage`. `backendFactory` (`packages/core/src/session.ts`) then gives every backend it builds `onApiUsage` bound to the session's owner: the tutor, its side chats and the lobby Planner. An embedder no longer needs a metering proxy in front of the Anthropic API, and Bedrock, Vertex and Foundry are counted too. `ApiUsage` is re-exported from `packages/server/src/embed.ts`.
- Refusing model and effort changes on the server: `startServer`'s `authorizeMessage`. When `startMetalearn` gets the `tutor` option, it passes `authorizeMessage` built by `fixedTutorGuard` (`packages/core/src/session.ts`). For what `tutor(principal)` fixes, this refuses the tutor's `setModel`/`setEffort` and strips `spec`/`effort` from `chat`. The embedder's gateway no longer has to do this. (`newSession` and `forkSession` carry no `spec`/`effort` in 6.5.0.) Hiding the pickers on the page is still open, above.

## Resolved in 6.2.0

- The token in a path for extension routes: a request to `/t/<token>/ext/<name>/...` reaches the extension's `onRequest` with `/t/<token>` stripped from `url`. The browser VM's `apk` and the "k3s" feature's registry requests go through unkernel's `fetchRoutes`, which appends the guest's path to a fixed base string, so `apkRouteBase` and `registryRouteBase` (`packages/vm/src/urls.ts`) now return `<origin>/t/<token>/ext/learn/vm/apk` and `.../registry` (no prefix without a token: with `authenticate` the cookie decides). `proxyApk` and `proxyRegistry` (`packages/vm/src/server.ts`) read the guest path from `url.pathname` after their prefix, as real path segments, and ignore a query (containerd adds `?ns=docker.io`). The `path=` parameter, `apkPathOf` and `routePathOf` are gone. The path is never decoded, so a `+` in a package name survives and `%2F` is refused by the allowlists.
- Cross-origin isolation for the page: `startServer`'s `pageHeaders`. When the VM mode is on, `startMetalearn` and the CLI pass `vmPageHeaders` (`packages/vm/src/server.ts`), which adds `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` (not `require-corp`, so cross-origin images in the transcript still load). The page can then run unkernel's SMP kernel, which the "k3s" feature needs; the dev page (`packages/vm/dev/vite.config.ts`) sets the same headers. The routes' own responses are same-origin and need no `Cross-Origin-Resource-Policy`.

## Resolved in 6.1.0

- The page can compile WebAssembly: `startServer`'s `contentSecurityPolicy`. When the VM mode is on, metalearn passes `vmPageCsp` (`packages/vm/src/server.ts`): `script-src` gains `'wasm-unsafe-eval'`, and `worker-src` is `'self' blob:` because unkernel's web entry starts its workers from `blob:` URLs (they inherit the page's policy, so the kernel compiles there too).
- Extension HTTP routes: `ExtensionHandlers.name` and `onRequest`. `learnPage`'s extension is named `learn`, and its `onRequest` serves the Alpine image (`VM_DISTRO_PATH`, with `Range`) and the package mirror (`VM_APK_PATH`) through `vmHandler`. The VM mode is now on by default whenever code running is (`--no-vm` turns it off), and the dev page (`bun run vm:dev`) is only a test harness.

## Resolved in 5.1.0

- A hook for rendering tool calls: `setToolRenderer` from `extend.ts`. `initWidgets` (`packages/web/src/widgets.ts`) registers a renderer for each of the tutor's widget tools (`mcp__learn__show_exam`, `show_question`, `show_exercise`). It returns one card per tool call id, live and on replay, and nothing for a failed call. A replayed card stays quiet: it doesn't focus or scroll. `initPlan` (`packages/web/src/plan.ts`) registers one for `mcp__plan__plan_save`, which returns a slot per completed call, and keeps the course plan card in the latest connected slot. The tool-row scanning is gone, along with the reads of `panes[role].tools` and `turns`, the hiding of upstream's rows and groups, and the tool-row part of both observers. Two observers remain, both for metalearn's own needs. `packages/web/src/widgets.ts` still watches the pane logs for closed-book hiding (`applyClosedBook`). `packages/web/src/plan.ts` watches the primary log to put the card back when a rewind or clear removes the slot holding it, and to keep it at the end of the log when its plan has no tool row.
- A banner slot above a pane's transcript: `setPaneBanner`. `place` (`packages/web/src/workspaces.ts`) makes the lobby card the primary pane's banner while a lobby chat is open and removes it otherwise. The `MutationObserver` that re-inserted the card and the write to `pane.stick` are gone.
- Drags over a nested drop target: `data-drop-target`. `fileDropZone` (`packages/web/src/parts.ts`) marks its drop area with it, and the synthetic `dragleave` on the pane root is gone.

## Resolved in 4.14.0

- One server for several users (asked for by metalearn-enterprise, which embeds metalearn): `startServer`'s `authenticate` replaces the token check and gives every connection a principal, `SessionManager` records each session's owner, and the server sends each user only their own sessions, settings (`settingsFor`) and feedback (`feedbackFor`) on a per-user topic, with `publish(msg, principal)` for one user and `onFirstSession` to open a new user's first chat. `startMetalearn` (`packages/server/src/embed.ts`) passes `authenticate` through, builds the per-user stores under `userDir`, and opens a user's newest workspace or their own lobby in `onFirstSession`. `learnPage` (`packages/server/src/page.ts`) answers with `ctx.principal`'s workspaces only and publishes store changes to the owner's topic.

## Resolved in 4.12.0

- Folder workspaces fully off without a root. `createSessionManager` (`packages/core/src/session.ts`) builds the `SessionManager` with no root, so the sidebar shows no per-folder groups or "Open folder…". The composer now leaves `/open` out when the server sends no root, so metalearn needs nothing for it. `packages/web/src/main.ts` calls the new `setSessionGroupLabel("Chats")` from `extend.ts`, so the sidebar's single group (the lobby and every learning workspace's chats) is no longer headed "Current directory".

## Resolved in 4.11.0

- Prose before a tool call, told apart while it streams: `tutorBackendOptions` (`packages/core/src/tutor-backend.ts`) passes the Claude backend `preToolText: "narration"`, so text the tutor writes before a tool call in the same API response arrives as `narration` and stays out of the turn's text; `redactEvent` (`packages/core/src/redact.ts`) drops it like thinking. The backend now emits the remaining text a response at a time rather than delta by delta. `redacting` still holds top-level text until `send` settles. The reason is metalearn's own: a response can end on text and a later response of the same turn still call a tool, because metalearn's `askInWidgets` Stop hook (`packages/core/src/question-guard.ts`) sends the tutor back to put a plain-chat question in a widget. Upstream can't tell those apart while the text streams, so nothing more is asked of it. `redactHistory` keeps the same rule for saved transcripts.

## Resolved in 4.4.0

- Update installs and restarts no longer cut each other off: the `Updater` waits 100 ms after publishing the "restarting" status before it calls `restart`, so the page sees it, and `startServer` refuses a `/restart` while `updater.installing` is set (and an install while a restart is under way). The `Updater`'s `restart` callback in `src/index.ts` now calls metalearn's `restart()` with no delay; `restart()` lost its `delayMs` parameter, and `rebuild()` no longer checks `updater.get().installing`.
- `qrCode` exported from the server package: `src/banner.ts` imports it for the Phone URL's QR code. Its own copy and tests are gone, and so is the `uqr` dependency. The QR code's colors now follow the environment (`NO_COLOR`, `FORCE_COLOR`, `TERM=dumb`), as metalearn's other terminal output already did.

## Resolved in 4.1.0

- Remote control over Tailscale: `src/index.ts` imports `findTailnet`, `RemoteControl` and `Tailnet` from the server package and passes `startServer({ remoteControl })`, which answers the page's `/rc` and `/rc off` and publishes the Phone URL. The terminal follows `remote.subscribe(...)` for its output; startup and the `r` key call `remote.enable(server.port)`. The copied `src/tailscale.ts` and its tests are gone, and the page can now turn remote control off.

## Resolved in 3.3.0

- Narration told apart from thinking: the Claude backend now emits prose the tutor wrote before a tool call as a `narration` event (its one-line summary), not as `thinking`. metalearn chooses to keep hiding it: `redactEvent` (`packages/core/src/redact.ts`) drops narration as it drops thinking, now by name rather than as thinking, since nothing checks that such prose holds no answer. The tutor's prompt (`packages/core/src/prompts.ts`) still tells it that prose before a tool call never reaches the learner, and to put explanations in the next widget's `intro`. The backend's default `narration: "separate"` holds each thinking block until it ends; that costs metalearn nothing, since it shows neither.
- Self-update: `src/index.ts` creates the server package's `Updater` with `{ repo: "get-ouroboros/metalearn", asset: "metalearn" }` (from `package.json`'s `repository`; binary mode in the compiled executable, source mode in a checkout) and passes it to `startServer({ updater })`, which answers the page's check and install requests and broadcasts the status. Automatic checks follow the Settings toggle and `METALEARN_NO_UPDATE_CHECK`. An install relaunches through metalearn's own `restart()`, on the same URL with every chat resumed. The README and the site's Getting started page no longer say that re-running the installer is the only way to update.

## Resolved in 3.2.0

- Messages for the agent only: `packages/server/src/page.ts` sends the placement request and every widget submission with `session.after(TUTOR, text, undefined, undefined, { hidden: true })`. The `user` event is saved with `hidden: true` and the page shows no bubble, whether the message goes at once or waits for the running turn. The page no longer looks for these bubbles by their rendered text and hides them (that code is gone from `packages/web/src/widgets.ts`). Transcripts saved before the change still hold them as visible events, so `redactHistory` (`packages/core/src/redact.ts`) marks them `hidden: true` when such a session is restored, and recognises them by their prefixes with `isHarnessMessage` (`packages/core/src/prompts.ts`).
