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
| `yolo` | Skip permission prompts. Throws with `permissionPrompts: false` |
| `terminal` | Allow terminal exercises; default on unless `code` is `"off"` |
| `vm` | Allow terminal exercises that run in a Linux VM in the learner's browser; default `true`, and always off with `code: "off"` (see [Running code](./running-code)) |
| `webDir` | The built page to serve; default the package's prebuilt `web/dist` |
| `onWarning` | Called with warnings instead of printing them |
| `env`, `tutor`, `createTutor`, `permissionPrompts`, `userSettings`, `contentSecurityPolicy`, `pageHeaders` | Host hooks; see [Host hooks](#host-hooks) |
| `authenticate`, `userDir`, `canAuthor` | Serve many users from one process; see [Many users in one process](#many-users-in-one-process) |

It returns `{ url, host, port, token, store, sessions, open, publish, stop() }`. `store` is the SQLite store and `sessions` the session manager. `open(workspaceId, userId?)` and `publish(msg, userId?)` are for [many users](#many-users-in-one-process).

The building blocks are importable by module: `@get-ouroboros/metalearn/db`, `/session`, `/page`, `/tools`, `/tutor-backend`, `/types` and `/terminal`. The main entry also re-exports `createTutorBackend` and `tutorBackendOptions`.

## Host hooks

For an app that meters or governs the tutor. `owner` is the user a session belongs to; it is undefined without `authenticate`.

| Option | Meaning |
| --- | --- |
| `env` | Extra environment for every query of the tutor and its side chats, idle ones (the model list) included, e.g. `{ ANTHROPIC_BASE_URL: "http://127.0.0.1:9000" }`. It is merged over `process.env`, which the Agent SDK would otherwise replace. A function `(owner) => env` is asked at each query. |
| `tutor` | `(owner) => ({ model, effort })`, read at every real query. What it returns wins over the session's own model and effort, including a chat saved earlier with another model, and the page shows it for new and resumed sessions. `model` is `claude:<id>` or a bare id. A change applies from the next turn; a chat that is already open keeps showing the old pick until it is reopened. |
| `createTutor` | Makes the tutor's backends (and its side chats') from the options metalearn built. `createTutorBackend` and `tutorBackendOptions`, from `@get-ouroboros/metalearn/tutor-backend`, let you wrap its `configure` or change the backend. |
| `permissionPrompts` | Default `true`. With `false`, no tool permission prompt ever reaches the page: a tool call of the tutor, its side chats or the lobby Planner that would need approval is denied, and the agent is told "Tool calls that need approval are not allowed here.". `yolo: true` with it throws, and a saved session's own `/yolo` is not restored. A `/yolo` typed in the page is upstream's: block its `setYolo` message in your gateway. |
| `userSettings` | Default `true`. With `false` the tutor loads no Claude Code user settings or skills (`settingSources: []`), idle queries included. |
| `contentSecurityPolicy`, `pageHeaders` | Upstream's `startServer` options, applied after metalearn's own: your function gets the directives (or headers) as left by the VM's changes, or as they are without the VM, and returns the ones to send. Use them, for example, to add your gateway's WebSocket origin to `connect-src`. |

```ts
import { ClaudeBackend } from "@get-ouroboros/ouroboros-server";
import { tutorBackendOptions } from "@get-ouroboros/metalearn/tutor-backend";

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

- No session is opened at start. When a user first connects, `onFirstSession` opens their newest workspace's session, else a new chat in their own lobby (a folder under the workspaces root named for them).
- `userDir: (userId) => dir` chooses where each user's `settings.json` and `feedback.jsonl` live; the default is `<home>/users/<id as a folder name>`. The wake lock stays shared.
- The handle's `open(workspaceId, userId?)` opens (or reuses) a workspace's session for its owner, and throws "There is no workspace" for someone else's. `publish(msg, userId?)` sends a message to one user's clients, or to all without `userId`.
- A host builds courses and reads progress through `store` with owners: `store.savePlan(sessionId, plan, userId)` then `store.createFromPlan(sessionId)` makes a workspace owned by `userId`, and `store.listWorkspaces(userId)` lists theirs. Store changes are published to the owner only; data without an owner (made before `authenticate` was used) is shown to nobody.

- `canAuthor: (userId) => boolean` says who may author courses; default everyone. For a user who may not, the page hides the plan card's attachments and create button, refuses `learn.createFromPlan`, `learn.addDraftFile` and `learn.removeDraftFile`, and the lobby chat gets no plan tools and no file reading (it says courses are given to them and appear in their workspace list). Courses you build through `store` are unaffected. Choosing a user's model and effort is `tutor`'s job, above.

## Copy a course between workspaces

`store.exportWorkspace(id)` returns a workspace's content as a plain object (`WorkspaceContent`): its name, goal and target, the skill map's topic, `technical` flag and subskills without levels or progress, and its references in order. Files carry their bytes and type, notes their title and exact text, and links their URL and title. A workspace with no skill map yet exports without one.

`store.importWorkspace(content, userId?)` builds a new workspace in the setup phase from that object, for `userId` or for nobody. It checks everything first and throws a `ValidationError` listing every problem. If a step fails after that, the half-built workspace and its folder are removed. No plan is saved, and one change is published when it is done. Use the pair to publish one workspace as a course and give each learner their own copy.

## Use the page parts in your own page

For a page built on `@get-ouroboros/ouroboros-web`, import upstream's main module first, then register metalearn's lobby and plan cards, Workspace panels and widgets:

```ts
import "@get-ouroboros/ouroboros-web/src/main.ts";
import { initMetalearn } from "@get-ouroboros/metalearn/web";

initMetalearn();
```

For metalearn's teal accent, also import `@get-ouroboros/metalearn/web/brand.css` after upstream's main module.

On the server side, pass `learnPage`'s `onConnect` and `onMessage` to upstream's `startServer`, so the page's `learn.*` messages reach the store, then call `page.publishTo((msg, principal) => server.publish(msg, principal))` so store changes reach the page. Pass `multiUser: true` to `learnPage` when you use `authenticate`.

## Releases

A `v*` tag publishes the package at the tag's version, alongside the executables; see [Development & releases](./development#releases).
