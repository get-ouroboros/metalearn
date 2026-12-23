# How it works

You create a **learning workspace**, upload references (files, pasted notes, links) and take a **placement quiz**. Then a **Tutor** agent teaches you: it asks questions that make you predict, explain and apply, instead of lecturing. It puts **exams**, **questions** and **exercises** in the chat as interactive widgets and tracks a skill map, raising a level only on evidence.

The teaching method is adapted from Jane Street's [socratic-tutor](https://github.com/janestreet/agent_skills/tree/master/socratic-tutor) skill (MIT).

## The flow

1. **Plan.** In a **lobby** chat (a session outside any workspace, e.g. a new chat from the sidebar's "+"), you plan the course with the **Planner**. Tell it what you want to learn and why; it asks a question or two (what you already know, how far you want to go: "independent" 4/5 or "full mastery" 5/5) and drafts a **course plan**: a name, your goal, the target, the topic, 4 to 10 subskills in teaching order and short notes on scope. The plan shows as a card in the chat. Ask for changes in plain words ("drop the history part", "more on proofs", "go for mastery") and the card shows each new revision. Attach files (PDF, Markdown, text, code and images work best) in the card above the chat; the Planner reads them while planning. It can also read the files in a `.zip`: it extracts the archive, and the files take its place as attachments. Other archive formats (`.rar`, `.7z`, `.tar.gz`) aren't readable. When you're happy, press **Create course**: the workspace gets the plan's subskills as its skill map and the attached files as references, and the placement starts by itself in the new course's chat. You can add more references later, and change the course itself; see [Changing a course in progress](#changing-a-course).
2. **Placement.** This starts automatically after you create the course (**Start placement quiz** in the composer is only a fallback, and for workspaces still in setup). The tutor reads the references and keeps the planned subskills as the skill map, changing its structure only when the references clearly call for it. It then shows a placement **exam** that covers every subskill, from easy to hard. Blanks and "I don't know" are fine. Nothing is taught until the exam is graded. Grading sets each subskill's starting level (at most 4).
3. **Learning.** The tutor works one subskill at a time. Every question comes as a widget: each turn it shows one **question** or **exercise** and then stops (plain chat is only for framing, short explanations and replies). A wrong answer gets a narrower question, not the answer; a direct explanation comes only after 2 to 3 failed attempts. It runs unannounced spaced reviews of earlier subskills and records misconceptions.
4. **Final.** Once every subskill reaches the target, the tutor gives a final **exam**: at least one question per subskill plus an integrative question. Pass it and the workspace is **complete**, with a summary of your weakest areas. Otherwise it goes back to learning.

In the chat you can say "show progress", "harder" / "easier", or "just tell me" (a direct answer, for that one question only). The **Progress** tab shows the skill map: the level of each subskill, the current focus, and the reason for each level change. The **Activity** tab shows recent checks and open misconceptions.

## Changing a course in progress {#changing-a-course}

**Add references** in the **Workspace** panel's **References** tab: drop in files, paste notes, or add links. The tutor is told about what you add or remove before its next turn.

**Revise the course with the Planner** when new material or a new aim should change what you study. The chat where the course was planned stays its **planner chat**. It is pinned under the course in the sidebar, above the course's chats, and doesn't count towards the cap on chats. Open it with **Revise with the Planner** on the course in the sidebar, or **Revise the course with the Planner** in the Workspace panel. A course without one gets a new one.

In the planner chat, ask for changes in plain words or attach new material. Nothing changes until you press the button on the plan card:

- **Update course** applies a proposed revision, together with any attached files. The card shows what would change: new and changed subskills are marked, dropped ones are listed with their level, and a new name or target is stated.
- **Add to course** shows when you attached files and there is no revision. The files become references.

Subskills that stay keep their levels and history. **The progress on a dropped subskill is lost.** A complete course goes back to learning when a subskill is now below the target.

A revision is refused while a chat of the course is running a turn, during the final exam, when the skill map changed since the revision was saved, and when an open or submitted widget tests a subskill it would drop. The card says why.

## Levels are earned (enforced by the harness) {#levels-are-earned-enforced-by-the-harness}

Levels run from 0 (unaware) to 5 (can teach it and handle edge cases). The tutor changes them only through `set_level`, and the harness refuses changes the evidence doesn't support:

- A level goes up one step at a time.
- Each step needs **two or more correct checks** since the level last changed, **at least one unprompted**: `recall`, an unannounced `review`, or a `final` exam answer. A partially correct answer doesn't count.
- **Level 5** also needs a correct `edge_case` check and a correct `teach_back`.
- Lowering a level (a failed review) is always allowed.
- A final exam is refused until every subskill is at the target.

## Widgets

The tutor calls `show_exam` (placement, checkpoint or final), `show_question` or `show_exercise`. The page draws the widget inline in the chat, where the tool call happened.

Supported answer formats are multiple choice, multi-select, match (sort items into categories), order (arrange items into a sequence), short answer, long answer and code. A short or long answer can be split into parts, each answered in a text box or by selecting from choices. An exercise's format is code, text, math or **terminal** (see [Running code & terminal exercises](./running-code)).

The tutor asks every question through a widget rather than in plain chat: if a learning-phase turn ends on a plain-chat question while no widget is open, the tutor is sent back to put it in one, and `show_question` refuses a prompt that asks more than one question. Half-finished answers are kept as drafts in the browser.

When you submit, your answers go to the tutor as your next message. The tutor grades each one with `grade`, and the verdict (correct, partial or incorrect) and its feedback appear in the widget. Grading also records the checks that count as evidence.

Any answer key the tutor writes stays on the server: the page never receives it, and neither does the `/btw` side chat. The page also never shows the tutor's thinking, its calls to the learn tools (grading, levels, notes, the widget calls themselves) or the details of its other tool calls (inputs, outputs, commands), so none of it can give an answer away: you see only the widgets and the tutor's replies.

## Closed-book tests {#closed-book-tests}

The tutor can show a widget as a closed-book test (`closed_book` on `show_exam`, `show_question` or `show_exercise`), meant for unprompted checks (recall, review, edge cases, teach-back) and checkpoint exams. A final exam is always closed book.

While one is open, the page hides the earlier conversation in every chat of the workspace, plus the Workspace panel's Activity tab and the reasons for level changes, and `/btw` side questions are refused. If you ask the tutor in chat to see earlier material, it won't recap it or hint. Everything returns when you submit (or choose "I don't know").
