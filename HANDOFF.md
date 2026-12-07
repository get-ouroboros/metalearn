# Handoff: what the ouroboros packages still need for clean reuse

metalearn is built on `@get-ouroboros/ouroboros-server` and `@get-ouroboros/ouroboros-web` **3.2.0**. This lists only what needs a change in the upstream ouroboros packages.

## Still open

### Tell narration apart from thinking

**What metalearn needs.** On current Claude models, prose the agent writes and then follows with a tool call in the same response comes back from the API as a thinking block (a "narration" block) that holds only a one-line summary; the full text is encrypted in its signature. The ouroboros Claude backend (`src/backends/claude.ts`) emits every `thinking_delta` stream event as a `thinking` event, so what the agent meant the user to read is indistinguishable from its private reasoning. metalearn hides all thinking from the learner (`redactEvent` in `src/redact.ts`), so a tutor's explanation written before `show_question` disappeared without a trace: the learner saw the next question and none of the teaching before it.

**What it does in the meantime.** The tutor is told that prose before a tool call never reaches the learner, and puts explanations in the `intro` of the widget it shows next (`show_question`, `show_exercise`; an exam's `instructions`) or in the text that ends a turn (`src/prompts.ts`, the `grade` reply in `src/tools.ts`). Nothing detects a tutor that writes the explanation as prose anyway.

**Upstream change.** Emit narration distinctly from private thinking (for example a `narration` event, or `thinking` with `narration: true`), and have the web client show it as faint text where text goes rather than with thinking. metalearn could then keep the summary for the learner instead of dropping it, and send the tutor back (as `askInWidgets` in `src/question-guard.ts` does for plain-chat questions) when a turn's explanation went out as narration. Two constraints: the public Agent SDK types (`SDKAssistantMessage` in `sdk.d.ts`) do not say which thinking blocks are narration (the CLI tells them apart by a tag inside the block's signature and reports `narration_block_indexes` only on its internal bridge messages), so this may first need the SDK to expose it; and `claude.ts` emits `thinking` live from `thinking_delta` before the complete `assistant` message arrives, so the narration flag has to be known at `content_block_start` (or the thinking held back until the block ends).

## Resolved in 3.2.0

- Messages for the agent only: `src/page.ts` sends the placement request and every widget submission with `session.after(TUTOR, text, undefined, undefined, { hidden: true })`. The `user` event is saved with `hidden: true` and the page shows no bubble, whether the message goes at once or waits for the running turn. The page no longer looks for these bubbles by their rendered text and hides them (that code is gone from `web/widgets.ts`). Transcripts saved before the change still hold them as visible events, so `redactHistory` (`src/redact.ts`) marks them `hidden: true` when such a session is restored, and recognises them by their prefixes with `isHarnessMessage` (`src/prompts.ts`).
