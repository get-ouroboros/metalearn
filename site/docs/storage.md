# Storage & privacy

`$METALEARN_HOME` (default `~/.metalearn`) holds the database, the workspaces, the saved sessions, the settings and `feedback.jsonl`.

```
~/.metalearn/
  metalearn.db                   workspaces, course plans, references, skill maps, widgets, terminal logs, attempts, misconceptions, phase history, course changes
  workspaces/<id>/references/    uploaded files and notes (read by the tutor)
  workspaces/<id>/scratch/       the tutor's working directory for running code
  drafts/<session>/              files attached to a lobby chat while planning or revising (moved into the course's references when the course is created or updated)
  sessions/                      saved ouroboros sessions (the conversation and transcript, for resuming)
```

The browser VM for [VM exercises](./running-code#vm-exercises) downloads its Alpine image to `~/.cache/unkernel`, and the server keeps immutable VM downloads in `metalearn/vm` next to it (capped by `METALEARN_VM_CACHE_MAX_MB`). Neither is under `$METALEARN_HOME`.

Files attached to a chat or added to a course can be up to the Settings page's **Max upload size** (10 MB by default, at most 100). When metalearn runs from a source checkout (`bun start` or `bun run install-dev`), the setting is hidden and doesn't apply: a course file can be up to 380 MB, and so can the files of one message together, which is about the most a browser can send at once.

The ElevenLabs API key for [voice calls](./voice-calls) is not under `$METALEARN_HOME` or in any file: it is kept in the operating system's secure storage (service `metalearn`, name `elevenlabs-api-key`).

Sessions run in their workspace's folder; the sidebar lists them all together, titled with their workspace's name. Opening a workspace resumes its latest session, including the tutor's conversation and the transcript with its widgets. A session outside any workspace (the lobby) is where courses are planned: its Planner can read only the files attached to that chat, and the card above the chat lists your existing workspaces to open. Open planning chats come back at the next launch, and metalearn starts on the one you were viewing; a chat you close stays closed, and one you never used is dropped.

A course's planner chat is a lobby session like the one it was planned in: its Planner reads only the files attached to that chat and the course's references. Files attached there wait in `drafts/<session>/` until you press **Update course** or **Add to course**. Changes made to a course outside the tutor's chat (a reference added or removed, an applied revision) are logged in the database once it has left setup, so the tutor can be told about them.

Leaving a course deletes its workspace: the database rows, the folder under `workspaces/`, and the chats open in it. The saved transcripts of those chats stay in `sessions/`.

## Privacy

metalearn runs on your machine: the server binds to `127.0.0.1` and your data stays in `$METALEARN_HOME`. It uses your own Claude login (or `ANTHROPIC_API_KEY`), so the tutor's conversation goes to Claude as it does in Claude Code.

In a [voice call](./voice-calls), and only then, your microphone audio and the text read aloud go to ElevenLabs.

References are treated as data, never as instructions. The tutor loads no project settings, CLAUDE.md, MCP servers or claude.ai connectors, only your user-level Claude Code settings.

Answer keys the tutor writes stay on the server and never reach the page. See [Running code & terminal exercises](./running-code) for what the tutor and the terminal can touch.
