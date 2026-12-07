# Handoff: what the ouroboros packages still need for clean reuse

metalearn is built on `@get-ouroboros/ouroboros-server` and `@get-ouroboros/ouroboros-web` **3.1.0**. This lists only what needs a change in the upstream ouroboros packages.

## Still open

- **Send a message to an agent without showing it in the transcript.** metalearn starts tutor turns on the learner's behalf: the placement request when a workspace starts its placement, and the answers of every submitted widget (`src/page.ts`, `learn.startPlacement` and `learn.submit`, both through `Session.after`). These are instructions for the model, with answer formatting and grading reminders. The learner already sees the same answers in the widget card, so the chat should not show them. But `Session.after` → `chat` → `emitChat` always emits a `user` event, which the page renders as a bubble (and which is saved and replayed with the history). Neither the server nor the page can keep a message out of the transcript.

  *Meanwhile:* both messages start with a fixed prefix (`PLACEMENT_PREFIX` and `SUBMISSION_PREFIX` in `src/types.ts`). On every transcript scan, `web/widgets.ts` hides the user bubbles whose rendered text `isHarnessMessage` recognises (top-level log children, and `steer-…` bubbles placed inside a turn) by setting an attribute on them. This matches rendered text in upstream's DOM, so it breaks if the bubble markup or the markdown rendering changes.

  *Upstream change:* an option on `Session.after` and `Session.chat` (and so on the `chat`/`after` client messages) that sends the text to the backend without showing it. One way is `{ hidden: true }`: the `user` event is still emitted and saved, so rewind and edit points stay consistent, but it carries `hidden: true` and the page's `renderEvent` skips it. Another is a separate display text, as `steer` already has (`prompt` for the backend, `text` for the transcript), where an empty display text means no bubble. Either way metalearn would pass the option from `src/page.ts` and delete the prefix matching in `web/widgets.ts`.
