# Embedding in another app

metalearn's packages are published to GitHub Packages, so a Bun app can run metalearn's server inside its own process, or reuse its page parts in a page built on `@get-ouroboros/ouroboros-web`. The packages ship TypeScript sources, so they need Bun 1.4 or later. See [Architecture](./architecture#packages) for what each one holds.

## Install

Add the GitHub Packages registry for the `@get-ouroboros` scope to your `bunfig.toml`:

```toml
[install.scopes]
"@get-ouroboros" = { url = "https://npm.pkg.github.com", token = "$GITHUB_TOKEN" }
```

Then install with a token that has `read:packages` (GitHub Packages asks for one even for public packages):

```sh
GITHUB_TOKEN=$(gh auth token) bun add @get-ouroboros/metalearn-server
```

`metalearn-server` is all a gateway needs, plus `@get-ouroboros/metalearn-web` for the built page. It re-exports what you use with it, so you import no `@get-ouroboros/ouroboros-*` package and nothing from `metalearn-core`: `MAX_MESSAGE_BYTES` (the largest WebSocket message the page may send, for a proxy's `maxPayloadLength`), `DEFAULTS`, and the types `HostLink`, `LearnStore`, `CodeMode`, `Effort`, `ApiUsage`, `FeedbackEntry` (what `listFeedback` returns) and the option types (`AuthenticateFn`, `LinksFn`, `CspFn`, `PageHeadersFn`, `AuthorizeMessageFn`, `EnvOption`, `TutorFn`, `UsageFn`). Add `@get-ouroboros/metalearn-core` only for the tutor backend and sessions, and `@get-ouroboros/metalearn-protocol` for the wire types.

The `@get-ouroboros/ouroboros-*` packages are peer dependencies of metalearn's packages (`^7.21.0`), so your app and metalearn share one copy of each. Bun installs missing peers for you. The ouroboros packages pin each other at exact versions, so keep them all on one version: to move to a newer ouroboros, update every `@get-ouroboros/ouroboros-*` package in your lockfile together (for example with `bun update`), and if you list some in your own `package.json`, give them all the same version. Upgrading only one, such as `ouroboros-server`, leaves the others on the old version with their own nested copies of it.

## Run the server

```ts
import { startMetalearn } from "@get-ouroboros/metalearn-server";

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
| `yolo` | Skip permission prompts. Throws with `permissionPrompts: false` |
| `terminal` | Allow host terminal exercises (the learner's shell in the scratch folder); default on, but always off with `code: "off"` (the tutor prepares the scratch folder with its own tools) |
| `vm` | Allow terminal exercises that run in a Linux VM in the learner's browser; default `true`, independent of `code`: with `code: "off"` the tutor runs no code but can still set them, as they run entirely in the browser (see [Running code](./running-code)) |
| `voice` | [Voice calls](#voice-calls) with the tutor through ElevenLabs: `true` or `{ apiKey }`; default `false` |
| `agy` | Also offer Google Antigravity (`agy:<id>`) models for the tutor in the model picker; default `false`. agy runs on the host with its own sign-in (the `agy` CLI, 1.5.5 or later), read-only in its sandbox: an agy tutor runs no code and sets no host terminal exercises, but it can read files outside the workspace. It calls the tutor's tools at `/ext/learn/mcp/` on `127.0.0.1`, routes that skip the token and `authenticate` because each chat's URL carries its own secret. macOS only for now (see [Antigravity models](./cli#antigravity-models)) |
| `webDir` | The built page to serve; default the prebuilt page in `@get-ouroboros/metalearn-web`'s `dist` |
| `onWarning` | Called with warnings instead of printing them |
| `env`, `tutor`, `createTutor`, `permissionPrompts`, `userSettings`, `contentSecurityPolicy`, `pageHeaders` | Host hooks; see [Host hooks](#host-hooks) |
| `maxChatsPerWorkspace` | The most chats one user may have open in one course at a time (a whole number of at least 1); default no cap. See [Several chats per course](#several-chats-per-course) |
| `authenticate`, `userDir`, `canAuthor`, `showPlannerWork`, `canLeave`, `links`, `feedbackVisible` | Serve many users from one process; see [Many users in one process](#many-users-in-one-process) |

It returns `{ url, host, port, token, store, open, newChat, openPlanner, deleteWorkspace, publish, listFeedback, closeUser, stop() }`. `store` is the SQLite store. `open(workspaceId, userId?)`, `newChat(workspaceId, userId?)`, `openPlanner(workspaceId, userId?)`, `deleteWorkspace(workspaceId, userId?)`, `publish(msg, userId?)` and `closeUser(userId)` are for [many users](#many-users-in-one-process). `closeUser` closes and saves every live session of that user and closes their sockets without opening a replacement; their next connection starts afresh. It also returns `sessions`, the session manager of ouroboros-core, which is deprecated: use `open`, `closeUser` and `publish`.

The server package exports `startMetalearn`, `learnPage` and the types `Metalearn`, `MetalearnOptions`, `LearnPage`, `LearnPageOptions` and `ApiUsage`. The building blocks are in `@get-ouroboros/metalearn-core` (`LearnStore`, `createSessionManager`, `buildSession`, `createTutorBackend`, `createTerminalRunner` and the rest) and their types in `@get-ouroboros/metalearn-protocol`.

## Voice calls

`voice` turns on [voice calls](./voice-calls):

- `voice: true`: the user enters an ElevenLabs API key in the page, kept in the secure storage of the account metalearn runs under. One keychain can't be shared between users, so this throws with `authenticate` or `hosted`.
- `voice: { apiKey }`: your key, used for every user and never sent to a page. The page can't change it.

The page's Content-Security-Policy then allows `wss://api.elevenlabs.io`, and speech is served at `/ext/learn/voice/speech` behind the usual access check. There is no per-user limit on calls or speech, so with your own key every signed-in user spends your ElevenLabs quota. The page needs HTTPS or `localhost` for the microphone.

## Host hooks

For an app that meters or governs the tutor. `owner` is the user a session belongs to; it is undefined without `authenticate`.

| Option | Meaning |
| --- | --- |
| `env` | Extra environment for every query of the tutor and its side chats, idle ones (the model list) included, e.g. `{ ANTHROPIC_BASE_URL: "http://127.0.0.1:9000" }`. It is merged over `process.env`, which the Agent SDK would otherwise replace. A function `(owner) => env` is asked at each query. |
| `tutor` | `(owner) => ({ model, effort })`, read at every real query. What it returns wins over the session's own model and effort, including a chat saved earlier with another model, and the page shows it for new and resumed sessions. `model` is `claude:<id>` or a bare id. A change applies from the next turn; a chat that is already open keeps showing the old pick until it is reopened. |
| `createTutor` | Makes the tutor's backends (and its side chats') from the options metalearn built. `createTutorBackend` and `tutorBackendOptions`, from `@get-ouroboros/metalearn-core`, let you wrap its `configure` or change the backend. |
| `permissionPrompts` | Default `true`. With `false`, no tool permission prompt ever reaches the page: a tool call of the tutor, its side chats or the lobby Planner that would need approval is denied, and the agent is told "Tool calls that need approval are not allowed here.". `yolo: true` with it throws, and a saved session's own `/yolo` is not restored. A `/yolo` typed in the page is upstream's: block its `setYolo` message in your gateway. |
| `userSettings` | Default `true`. With `false` the tutor loads no Claude Code user settings or skills (`settingSources: []`), idle queries included. |
| `contentSecurityPolicy`, `pageHeaders` | Upstream's `startServer` options, applied after metalearn's own: your function gets the directives (or headers) as left by the VM's changes, or as they are without the VM, and returns the ones to send. Use them, for example, to add your gateway's WebSocket origin to `connect-src`. |

```ts
import { ClaudeBackend } from "@get-ouroboros/ouroboros-core";
import { tutorBackendOptions } from "@get-ouroboros/metalearn-core";

await startMetalearn({
	home: "/data/metalearn",
	createTutor: (o) => {
		const base = tutorBackendOptions(o);
		return new ClaudeBackend({
			...base,
			// Adjust the Agent SDK options metalearn built for each query.
			configure: (options, ctx) => ({ ...base.configure!(options, ctx), maxTurns: 50 }),
		});
	},
});
```

## Many users in one process

Pass `authenticate: (req) => userId | undefined` (upstream's option: undefined answers 401, and the access token is not used) and one process serves many users, each seeing only their own workspaces, chats, plans, settings and feedback.

- No session is opened at start. When a user first connects, `onFirstSession` opens their newest workspace's session and the planning chats they had open at the last run (first the one they were viewing), else a new chat in their own lobby (a folder under the workspaces root named for them).
- `userDir: (userId) => dir` chooses where each user's `settings.json` and `feedback.jsonl` live; the default is `<home>/users/<id as a folder name>`. The wake lock stays shared.
- Course files (the plan card's attachments and a course's references) follow each user's `maxUploadMB` setting, like files attached to messages. A `hosted` server has no settings, so there course files can be up to 25 MB.
- `feedbackVisible: (userId) => boolean` says who sees the page's feedback panel (the agents' reports about the harness); default everyone. It is asked once when a client connects. A user who doesn't see the panel gets no feedback list, then or when reports come in later, and their `deleteFeedback` and `dismissFeedback` are refused. Their tutors' reports are still stored in their own `feedback.jsonl`. If the function throws, the panel is hidden. For example, `feedbackVisible: (userId) => isAdmin(userId)` shows the panel to admins only.
- The handle's `listFeedback(userId?, limit?)` reads a user's stored reports, the newest `limit` (default 100) in order from oldest to newest, whether or not that user sees the panel. Without `userId` it reads the home store, which is the one single-user use writes to. Use it to show users' tutor reports on an admin page of your own.
- The handle's `open(workspaceId, userId?)` opens (or reuses) a workspace's session for its owner, and throws "There is no workspace" for someone else's. `publish(msg, userId?)` sends a message to one user's clients, or to all without `userId`.
- A host builds courses and reads progress through `store` with owners: `store.savePlan(sessionId, plan, userId)` then `store.createFromPlan(sessionId)` makes a workspace owned by `userId`, and `store.listWorkspaces(userId)` lists theirs. A created plan can be revised the same way: `store.savePlan(sessionId, plan, userId)` again saves a proposal, and `store.updateFromPlan(sessionId)` applies it to the course, with the chat's draft files. Store changes are published to the owner only; data without an owner (made before `authenticate` was used) is shown to nobody.

- `canAuthor: (userId) => boolean` says who may author courses; default everyone. For a user who may not, the page hides the plan card's attachments and create button and the "Revise with the Planner" actions, refuses `learn.createFromPlan`, `learn.updateFromPlan`, `learn.openPlanner`, `learn.addDraftFile` and `learn.removeDraftFile`, and the lobby chat gets no plan tools and no file reading (it says courses are given to them and appear in their workspace list). Courses you build through `store` are unaffected. Choosing a user's model and effort is `tutor`'s job, above.
- `showPlannerWork: boolean | (userId) => boolean` says whose lobby Planner work the page shows; default nobody. For a user it says yes to (`true` means everyone), the Planner's summarized thinking, narration and tool calls with their inputs and outputs (`plan_get`, `plan_save`, `archive_extract`, `pdf_read`, Read/Grep/Glob on the draft files) appear in the chat, and again when that user reopens the planning chat; `plan_save` still shows as the plan card. It only applies to users who pass `canAuthor`. Course tutors and /btw side chats stay redacted whatever it says, so learners never see reasoning or answer keys. It is asked at each query. A host for admins to check plans passes, for example, `(u) => !!u && isAdmin(u)`.
- `canLeave: (userId) => boolean` says who may leave (delete) a course from the page; default everyone. For a user who may not, the page hides the "Leave course" action and refuses `learn.deleteWorkspace`. A host that lets only some users leave passes, for example, `(u) => isAdmin(u)`. Your own `deleteWorkspace` calls are unaffected.
- `links: (userId) => [{ label, href, method? }]` puts links to your own pages in the page's sidebar, e.g. `[{ label: "Admin", href: "/admin" }, { label: "Sign out", href: "/signout", method: "post" }]`. It is asked once per connecting client, so each user can get their own, and may be async. An `href` must be a same-origin path (`/admin`); others are dropped. A link opens in the same tab, and `method: "post"` makes it a form that POSTs (for signing out).

## Several chats per course

A course (workspace) can have several chats open at once, each its own session with the same tutor context; progress belongs to the course, so every chat shares it. The page asks for another with `learn.newChat` (`{ type: "learn.newChat", workspaceId }`, answered by `learn.opened` with the new `sessionId`), and a host does the same with `newChat(workspaceId, userId?)`, which returns `{ sessionId }`.

Set `maxChatsPerWorkspace` to cap them. A chat is open while its session is live; each user's chats are counted separately, a lobby chat is not in a course and never counts, and closing a chat frees its slot. At the cap `learn.newChat`, `newChat` and a `forkSession` of a chat in that course are refused with a sentence such as "You have 3 open chats in "Algebra". Close a chat to start another." Opening a course (`learn.open`, `open`) reuses a live chat and only starts one when there is none, so it never goes over the cap. A cap lower than the chats already open refuses new chats but closes none.

A course also has a **planner chat**, a lobby session in which the Planner revises it. It never counts towards the cap. The page asks for it with `learn.openPlanner` (`{ type: "learn.openPlanner", workspaceId }`, answered by `learn.opened`), and a host does the same with `openPlanner(workspaceId, userId?)`.

The server tells the page about the chats with `learn.chats`: `{ type: "learn.chats", chats: [{ sessionId, workspaceId }], planners: [{ sessionId, workspaceId }], maxPerWorkspace? }`. `chats` lists the user's live chats that are in a course, `planners` the live planner chats of their courses (other lobby chats are in neither), and `maxPerWorkspace` carries the cap (absent: no cap). It is sent on connect and again to the user (to everyone in single-user use) whenever one of their sessions is added or removed, or a planner chat gets or loses its course.

metalearn-web's page (`@get-ouroboros/metalearn-web/page`) shows this as a courses sidebar: a "Planning" group ("Welcome" for a user who can't author courses) for the lobby chats, with a button that starts a new lobby chat (while an author has no lobby chats, a "Create a new course" button above the courses replaces the group), then one group per course, courses with no open chat included, each with its planner chats pinned above its other chats, a "New chat" button, a "Revise with the Planner" button (for a user who can author courses) and a "Leave course" button (see `canLeave`). At the cap "New chat" is disabled, with the hint "Close a chat to start another". A page of your own gets the same sidebar by calling `initCourseSidebar()` from `@get-ouroboros/metalearn-web` after `initMetalearn()`.

## Copy a course between workspaces

`store.exportWorkspace(id)` returns a workspace's content as a plain object (`WorkspaceContent`): its name, goal and target, the skill map's topic, `technical` flag and subskills without levels or progress, and its references in order. Files carry their bytes and type, notes their title and exact text, and links their URL and title. A workspace with no skill map yet exports without one.

`store.importWorkspace(content, userId?)` builds a new workspace in the setup phase from that object, for `userId` or for nobody. It checks everything first and throws a `ValidationError` listing every problem. If a step fails after that, the half-built workspace and its folder are removed. No plan is saved, and one change is published when it is done. Use the pair to publish one workspace as a course and give each learner their own copy.

`deleteWorkspace(workspaceId, userId?)` deletes one user's workspace: it closes and saves that user's chats in it, then removes the workspace, its folder, progress, references and widgets. Connected pages get the updated course list and chats, so the course drops out of the sidebar. With `authenticate` it opens no replacement chat: if those were all the user's chats, their sockets close and their next connection starts afresh, as after `closeUser`. Without `authenticate`, a fresh chat opens when those were the only ones. It throws a sentence when the workspace is not that user's, and it ignores `canLeave`. A host that gives each learner their own copy of a course calls it to let them leave the course, for example from a "Leave course" POST route. The page has the same action for the learner ("Leave course", `learn.deleteWorkspace`), unless `canLeave` says no. The plan that made a course stays, no longer linked to it. Saved transcripts of the closed chats stay in the sessions folder.

## Use the page parts in your own page

For a page built on `@get-ouroboros/ouroboros-web`, import upstream's page entry first, then register metalearn's lobby and plan cards, Workspace panels and widgets:

```ts
import "@get-ouroboros/ouroboros-web/page";
import { initMetalearn } from "@get-ouroboros/metalearn-web";

initMetalearn();
```

For metalearn's teal accent, also import `@get-ouroboros/metalearn-web/brand.css` after upstream's main module.

On the server side, pass `learnPage`'s `onConnect` and `onMessage` to upstream's `startServer`, so the page's `learn.*` messages reach the store, then call `page.publishTo((msg, principal) => server.publish(msg, principal))` so store changes reach the page. Pass `multiUser: true` to `learnPage` when you use `authenticate`.

To embed the app in a compiled executable, generate its entry with `writeCompileEntry` from `@get-ouroboros/metalearn-server/compile`. It takes `entry`, `outFile` and optionally `platform`, `arch`, `servers` and `webDir`; `webDir` defaults to the built page in `@get-ouroboros/metalearn-web` and it throws when `index.html` is missing there. Inside the executable `startMetalearn` serves the embedded page and needs no `webDir`.

## Testing

`@get-ouroboros/metalearn-server/testing` exports `FakeTutor`, a backend that answers "ok" without starting the Claude CLI: `startMetalearn({ createTutor: (o) => new FakeTutor(o) })`.

## Migrating from `@get-ouroboros/metalearn`

metalearn used to be one package, `@get-ouroboros/metalearn`. It is now split into the packages below, all released at the same version. Add the ones you import from as dependencies, and remove `@get-ouroboros/metalearn`.

| Before | Now |
| --- | --- |
| `.`: `startMetalearn`, `Metalearn`, `MetalearnOptions` and `ApiUsage` | `@get-ouroboros/metalearn-server` |
| `.`: `APP_NAME`, `DEFAULTS`, `LearnStore`, the session API (`backendFactory`, `buildSession`, `createSessionManager`, `openWorkspace`, `resumeSession`, `SessionStores` and so on), `createTerminalRunner`, `createTutorBackend` and `tutorBackendOptions` | `@get-ouroboros/metalearn-core` |
| `.`: the types it re-exported | `@get-ouroboros/metalearn-protocol` |
| `./db`, `./session`, `./tools`, `./tutor-backend`, `./terminal` | `@get-ouroboros/metalearn-core` (one entry; import by name) |
| `./types` | `@get-ouroboros/metalearn-protocol` |
| `./page` | `@get-ouroboros/metalearn-server` (`learnPage`) |
| `./web` | `@get-ouroboros/metalearn-web` |
| `./web/brand.css` | `@get-ouroboros/metalearn-web/brand.css` |
| `./web/dist/*` | `@get-ouroboros/metalearn-web/dist/*` |

`metalearn-server` no longer re-exports the names from core and protocol: import them from their own packages.

## Releases

A `v*` tag publishes the packages at the tag's version, alongside the executables; see [Development & releases](./development#releases).
