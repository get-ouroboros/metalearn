# Agent notes for metalearn

## Requesting upstream ouroboros changes

metalearn is built on the upstream ouroboros packages (`@get-ouroboros/ouroboros-server` and `@get-ouroboros/ouroboros-web`). Don't patch them in `node_modules`. Don't work around them with hacks either, such as filtering their private hooks or shadowing their methods. If you find something metalearn can't do cleanly because of ouroboros, or a change upstream that would make ouroboros better, write it up as a request in `HANDOFF.md` at the repository root. Create the file if it doesn't exist yet.

- Start the file with a title and the ouroboros version metalearn uses (see `package.json`).
- List requests under `## Still open`. For each one, say what metalearn needs, what it does in the meantime (the workaround and where it lives in the code) and the upstream change that would fix it.
- Once a release fixes a request, move it to a `## Resolved in <version>` section, say how metalearn now uses the fix, and remove the workaround.
- List only changes that belong in ouroboros. Bugs and features of metalearn itself don't go here.

`../sec-ouroboros/HANDOFF.md` is an example of the format.

### When running in the ouroboros harness

If you're running in the ouroboros harness and have its `suggest_new_session` tool, suggest a new session for the request instead of writing it to `HANDOFF.md`. Set `folder` to the upstream checkout the change belongs in (`../ouroboros`) and give it a self-contained prompt, since the new session doesn't see your conversation: what metalearn needs, the workaround it uses in the meantime and where it lives in this repository, and the upstream change you propose. Suggest one session per request. Keep the workaround until a release with the fix is out, then remove it. If the tool isn't available, or the upstream folder isn't one of the folders the harness has open, write the request to `HANDOFF.md` as described above.
