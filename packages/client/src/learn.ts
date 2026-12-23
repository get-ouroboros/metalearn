// Pure logic of the page, kept free of the DOM and of upstream's page modules so `bun test` can exercise it: matching
// a session's cwd to a workspace, answer encoding and drafts, scoring, the mapping from tool calls to widgets, the
// closed-book hiding, and the formatting of the skill map and the reference list.

import { choiceLetter, decodeMatch, decodeMulti, decodeOrder, decodeParts, encodeMatch, encodeMulti, encodeOrder, encodeParts, partLabel, partQuestion, type Answers, DONT_KNOW, type Attempt, type Grade, LEVEL_LABELS, MAX_COMMAND_CHARS, DEFAULT_REFERENCE_BYTES, MAX_REFERENCES, type Level, type Misconception, type PartSpec, type Phase, type QuestionSpec, type Subskill, TERMINAL_TIMEOUT_MS, type TerminalEntry, type Verdict, WIDGET_MARKER_RE, type Widget, type WorkspaceSnapshot, type WorkspaceSummary, isPlacementExam, isTerminalExercise } from "@get-ouroboros/metalearn-protocol";

// --- workspaces and the session's cwd ---

/** A path without trailing slashes (the root "/" stays). */
export function normalizeDir(path: string): string {
	const trimmed = path.replace(/\/+$/, "");
	return trimmed === "" && path.startsWith("/") ? "/" : trimmed;
}

/** macOS reports /var, /tmp and /etc as /private/var and so on; both spellings name one folder. */
const withoutPrivate = (path: string) => path.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, "");

/** Whether two absolute folder paths are the same folder, ignoring trailing slashes and the /private prefix. */
export function sameDir(a: string, b: string): boolean {
	return withoutPrivate(normalizeDir(a)) === withoutPrivate(normalizeDir(b));
}

/** A workspace's folder: its snapshot's dir when known, else <root>/<id>. */
export function workspaceDir(root: string | undefined, id: string, snapshot?: Pick<WorkspaceSnapshot, "dir">): string | undefined {
	if (snapshot?.dir) return snapshot.dir;
	return root ? `${normalizeDir(root)}/${id}` : undefined;
}

/** The workspace whose folder is the session's cwd, if any. */
export function workspaceForCwd(
	cwd: string | undefined,
	workspaces: readonly Pick<WorkspaceSummary, "id">[],
	root: string | undefined,
	snapshots: ReadonlyMap<string, Pick<WorkspaceSnapshot, "dir">>,
): string | undefined {
	if (!cwd) return undefined;
	for (const w of workspaces) {
		const dir = workspaceDir(root, w.id, snapshots.get(w.id));
		if (dir && sameDir(dir, cwd)) return w.id;
	}
	return undefined;
}

/** Whether the cwd is the workspaces root itself (the lobby), as opposed to a workspace or elsewhere. */
export const isLobby = (cwd: string | undefined, root: string | undefined) => !!cwd && !!root && sameDir(cwd, root);

// --- widgets: questions, answers, drafts, scores ---

// The answer wire format lives in packages/protocol/src/answers.ts, shared with the server; the page imports it from here.
export { choiceLetter, decodeMatch, decodeMulti, decodeOrder, decodeParts, encodeMatch, encodeMulti, encodeOrder, encodeParts, partLabel, partQuestion };

/** The questions a widget asks, in order. An exercise is one question keyed "answer". */
export function widgetQuestions(w: Pick<Widget, "payload">): QuestionSpec[] {
	const p = w.payload;
	if (p.kind === "exam") return p.questions;
	if (p.kind === "question") return [p.question];
	return [{ id: "answer", prompt: p.task, format: p.format === "code" ? "code" : "long_answer", language: p.language, starter: p.starter, subskillIds: p.subskillIds }];
}

/** The key under which a widget's answer is stored: the question's id (an exercise's is "answer"). */
export const answerKey = (q: QuestionSpec) => q.id;

/** How many parts of a question with `parts` the value fills with text or a selection (0 for DONT_KNOW and junk). */
const filledParts = (parts: readonly PartSpec[], value: string | undefined) => decodeParts(value, parts).filter((t) => t.trim() !== "").length;

/** How many of a match or order question's items the value places (0 for other formats and for DONT_KNOW). */
function placedCount(q: Pick<QuestionSpec, "format" | "items" | "choices">, value: string | undefined): number {
	const n = q.items?.length ?? 0;
	if (q.format === "match") return decodeMatch(value, n, q.choices?.length).filter((c) => c !== undefined).length;
	if (q.format === "order") return decodeOrder(value, n).length;
	return 0;
}

/** Whether a match or order answer, or a question with parts, is begun but not complete: it is still sent, but counts as unfinished. */
function isPartial(q: Pick<QuestionSpec, "format" | "items" | "choices" | "parts">, value: string | undefined): boolean {
	if (value === undefined || value === DONT_KNOW) return false;
	if (q.parts?.length) {
		const filled = filledParts(q.parts, value);
		return filled > 0 && filled < q.parts.length;
	}
	const placed = placedCount(q, value);
	return placed > 0 && placed < (q.items?.length ?? 0);
}

/** "2 of 4 placed", or "Place every item to submit." when none is. */
function placementHint(q: Pick<QuestionSpec, "format" | "items" | "choices">, value: string | undefined): string {
	const total = q.items?.length ?? 0;
	const placed = value === DONT_KNOW ? 0 : placedCount(q, value);
	if (placed >= total) return "";
	return placed ? `${placed} of ${total} placed` : q.format === "order" ? "Drag the items into order to submit." : "Place every item to submit.";
}

/** Whether the learner has answered: a choice picked, every item placed, every part answered, or text that differs from the starter and is not blank. */
export function isAnswered(q: Pick<QuestionSpec, "format" | "starter"> & Partial<Pick<QuestionSpec, "items" | "choices" | "parts">>, value: string | undefined): boolean {
	if (value === undefined) return false;
	if (value === DONT_KNOW) return true;
	if (q.parts?.length) return filledParts(q.parts, value) === q.parts.length;
	if (q.format === "multiple_choice" || q.format === "multi_select") return value.trim() !== "";
	if (q.format === "match" || q.format === "order") {
		const n = q.items?.length ?? 0;
		return n > 0 && placedCount({ format: q.format, items: q.items, choices: q.choices }, value) === n;
	}
	const text = value.trim();
	return text !== "" && text !== (q.starter ?? "").trim();
}

/** The labels of the parts still blank in a begun answer to a question with `parts` ("(b)"); [] for any other answer. */
export function blankParts(q: Pick<QuestionSpec, "parts">, value: string | undefined): string[] {
	if (!q.parts?.length || value === DONT_KNOW || !filledParts(q.parts, value)) return [];
	return decodeParts(value, q.parts).flatMap((t, i) => (t.trim() ? [] : [partLabel(i)]));
}

/** Whether a single question can be submitted: it is answered or, when it has parts, at least one of them is answered. */
export const canSubmitQuestion = (q: QuestionSpec, value: string | undefined) => isAnswered(q, value) || blankParts(q, value).length > 0;

/** How many of the questions are answered, which are blank or unfinished, and how many of those are partly placed. */
export function answerProgress(questions: readonly QuestionSpec[], answers: Answers) {
	const blank = questions.filter((q) => !isAnswered(q, answers[answerKey(q)]));
	const unfinished = blank.filter((q) => isPartial(q, answers[answerKey(q)])).length;
	return { answered: questions.length - blank.length, total: questions.length, blank, unfinished };
}

/** "3 of 8 answered". */
const progressLine = (answered: number, total: number) => `${answered} of ${total} answered`;

/** The status line under a widget: an exam's "3 of 5 answered" (", 1 unfinished"); a single question's placement hint
 *  or parts count ("1 of 2 parts answered"), or "" once answered. */
export function progressText(kind: Widget["payload"]["kind"], questions: readonly QuestionSpec[], values: Answers): string {
	const { answered, total, unfinished } = answerProgress(questions, values);
	if (kind === "exam") return unfinished ? `${progressLine(answered, total)}, ${unfinished} unfinished` : progressLine(answered, total);
	const q = questions[0]!;
	if (answered) return "";
	if (q.parts?.length) {
		const filled = values[answerKey(q)] === DONT_KNOW ? 0 : filledParts(q.parts, values[answerKey(q)]);
		return filled ? `${filled} of ${q.parts.length} parts answered` : "Answer at least one part to submit.";
	}
	return q.format === "match" || q.format === "order" ? placementHint(q, values[answerKey(q)]) : "Write your answer to submit.";
}

/** What to tell the learner who submits a single question that can't be submitted yet (see canSubmitQuestion). */
export const blankMessage = (q: Pick<QuestionSpec, "format"> & Partial<Pick<QuestionSpec, "parts">>) =>
	q.parts?.length ? "Answer at least one part first." : q.format === "match" ? "Place every item first." : q.format === "order" ? "Drag the items into order first." : "Write your answer first.";

/**
 * The answers to send: every question's key. "I don't know" stays as it is; a match or order answer is always re-encoded
 * from what it places, so a stale or hand-edited draft sends only what the server accepts ("" when nothing is placed);
 * any other blank answer is "".
 */
export function buildAnswers(questions: readonly QuestionSpec[], values: Answers): Answers {
	const out: Answers = {};
	for (const q of questions) {
		const v = values[answerKey(q)] ?? "";
		const n = q.items?.length ?? 0;
		if (v === DONT_KNOW) out[answerKey(q)] = v;
		else if (q.format === "match") out[answerKey(q)] = encodeMatch(decodeMatch(v, n, q.choices?.length));
		else if (q.format === "order") out[answerKey(q)] = encodeOrder(decodeOrder(v, n));
		else if (q.parts?.length) out[answerKey(q)] = encodeParts(decodeParts(v, q.parts));
		else out[answerKey(q)] = isAnswered(q, v) ? v : "";
	}
	return out;
}

/** The draft's key (before upstream's storageKey scopes it to the app): per workspace and widget. */
export const draftKey = (workspaceId: string, widgetId: number) => `learn.draft:${workspaceId}:${widgetId}`;

/** A saved draft: an object of strings, else nothing (malformed data is dropped, not trusted). */
export function parseDraft(raw: string | null | undefined): Answers {
	if (!raw) return {};
	try {
		const v: unknown = JSON.parse(raw);
		if (!v || typeof v !== "object" || Array.isArray(v)) return {};
		const out: Answers = {};
		for (const [k, x] of Object.entries(v)) if (typeof x === "string") out[k] = x;
		return out;
	} catch {
		return {};
	}
}

/** A draft keeps only answers to this widget's questions. */
export function pruneDraft(questions: readonly QuestionSpec[], draft: Answers): Answers {
	const out: Answers = {};
	for (const q of questions) {
		const v = draft[answerKey(q)];
		if (v !== undefined) out[answerKey(q)] = v;
	}
	return out;
}

/** The counts of each verdict among the grades. */
export function scoreOf(grades: readonly Pick<Grade, "verdict">[]) {
	const n: Record<Verdict, number> = { correct: 0, partial: 0, incorrect: 0 };
	for (const g of grades) n[g.verdict]++;
	return { ...n, graded: grades.length };
}

/** "5 of 8 correct", with ", 1 partly" when some were partial. `total` is the number of questions. */
export function scoreLine(grades: readonly Pick<Grade, "verdict">[], total: number): string {
	const s = scoreOf(grades);
	const base = `${s.correct} of ${total} correct`;
	return s.partial ? `${base}, ${s.partial} partly correct` : base;
}

export const VERDICT_LABEL: Record<Verdict, string> = { correct: "Correct", partial: "Partial", incorrect: "Incorrect" };

// --- finding a widget from a tool call ---

/** The widget a tool call showed: by tool call id, else by the marker in the tool's output. */
export function matchWidget(widgets: readonly Widget[], toolUseId: string, output?: string): Widget | undefined {
	const byId = widgets.find((w) => w.toolUseId === toolUseId);
	if (byId) return byId;
	const m = output ? WIDGET_MARKER_RE.exec(output) : null;
	if (!m) return undefined;
	const id = Number(m[1]);
	return widgets.find((w) => w.id === id);
}

/**
 * The widget shown as the pane's foot: the chat's (`sessionId`) latest widget that is not superseded, when no tool call
 * showed it (a dev demo) and no card of a tool call shows it already (`shown`: the ids of the widgets those cards
 * match). A later widget of the chat (the tutor's next one) ends it, so a done demo does not stay below the chat.
 */
export function footWidget(widgets: readonly Widget[], sessionId: string | undefined, shown: ReadonlySet<number>): Widget | undefined {
	if (!sessionId) return undefined;
	const last = widgets.findLast((w) => w.sessionId === sessionId && w.status !== "superseded");
	return last && !last.toolUseId && !shown.has(last.id) ? last : undefined;
}

/** "Independent (4/5)"; a course made or changed by the host may have a target below 4, named by its level. */
export const targetLabel = (target: Level) => `${target === 5 ? "Full mastery" : target === 4 ? "Independent" : levelLabel(target)} (${target}/5)`;

/** The widgets still to answer. */
export const openWidgets = (widgets: readonly Widget[]) => widgets.filter((w) => w.status === "open");

/** The notice shown where the history was hidden; `here` is whether the test's card is in this transcript. */
export function closedBookNotice(kind: Widget["payload"]["kind"], here: boolean): string {
	const noun = kind === "exam" ? "exam" : kind === "exercise" ? "exercise" : "question";
	return here
		? `Closed book: the earlier conversation is hidden until you submit this ${noun}.`
		: `A closed-book ${noun} is open in another chat of this workspace. The conversation comes back once you submit it.`;
}

/** What one role's cutoff is for an open closed-book test: before the card's call, or everything. */
/** A role's closed-book cutoff: what is before the card's call (in the chat holding it), or the whole transcript. */
export type ClosedCutoff =
	| { key: string; kind: Widget["payload"]["kind"]; here: true; before: string }
	| { key: string; kind: Widget["payload"]["kind"]; here: boolean; all: true };

/**
 * The cutoff each role gets (a role has one): the role whose transcript holds the card (`hit`) hides what is before its
 * call; with no card in a log (`hit` undefined) every role in `roles` hides all of its transcript. Empty with no test.
 */
export function closedBookCutoffs(
	open: { kind: Widget["payload"]["kind"]; sessionId?: string } | undefined,
	hit: { role: string; toolId: string } | undefined,
	roles: readonly string[],
	currentSessionId: string | undefined,
): Map<string, ClosedCutoff> {
	const out = new Map<string, ClosedCutoff>();
	if (!open) return out;
	const { kind } = open;
	if (hit) return out.set(hit.role, { key: `before:${hit.toolId}:${kind}`, kind, here: true, before: hit.toolId });
	const here = open.sessionId !== undefined && open.sessionId === currentSessionId;
	for (const role of roles) out.set(role, { key: `all:${kind}:${here}`, kind, here, all: true });
	return out;
}

/** A one-line signature of what a widget shows, so an unchanged one is not re-rendered (and loses nothing typed). */
// An open terminal exercise's log is left out: the page keeps it itself (a snapshot follows every command and must not
// re-render the card under the learner's hands); once the card is read-only the log is part of what it shows.
export const widgetSignature = (w: Widget) => JSON.stringify([w.status, w.answers, w.grades, w.summary, w.payload, w.status === "open" ? undefined : w.terminal]);

// --- terminal exercises ---

/** Whether the widget is a terminal exercise. */
export const isTerminalWidget = (w: Pick<Widget, "payload">) => isTerminalExercise(w.payload);

/** The shell's directory as the prompt shows it: "." is the shell's home (`home`: the scratch folder, or "~" in a VM), other relative paths hang off it, absolute ones stand. */
export function cwdLabel(cwd: string | undefined, home = "scratch"): string {
	if (!cwd || cwd === "." || cwd === "./") return home;
	return cwd.startsWith("/") || cwd.startsWith("~") ? cwd : `${home}/${cwd.replace(/^\.\//, "")}`;
}

/** Terminal output without its colour and cursor escape sequences (the panel shows plain text). */
export const stripAnsi = (text: string): string => text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g"), "");

/** The log as the page holds it: the entries of both, by seq (the later wins), oldest first. */
export function mergeEntries(current: readonly TerminalEntry[], incoming: readonly TerminalEntry[] | undefined): TerminalEntry[] {
	const bySeq = new Map<number, TerminalEntry>();
	for (const e of current) bySeq.set(e.seq, e);
	for (const e of incoming ?? []) bySeq.set(e.seq, e);
	return [...bySeq.values()].toSorted((a, b) => a.seq - b.seq);
}

/** The notes under an entry's output: a failure, a timeout, an exit of the shell, cut output. Empty for a clean run. */
export function entryStatus(e: Pick<TerminalEntry, "exitCode" | "timedOut" | "shellExited" | "truncated" | "vmRestarted">): { kind: "error" | "info"; text: string }[] {
	const out: { kind: "error" | "info"; text: string }[] = [];
	if (e.vmRestarted) out.push({ kind: "info", text: "the VM had restarted before this command: the setup ran again and earlier changes in it were gone" });
	if (e.timedOut) out.push({ kind: "error", text: `timed out after ${Math.round(TERMINAL_TIMEOUT_MS / 1000)} s; the shell was restarted` });
	else if (e.shellExited) out.push({ kind: "info", text: `${e.exitCode ? `exit code ${e.exitCode}; ` : ""}the shell exited; the next command starts a new one` });
	else if (e.exitCode !== null && e.exitCode !== 0) out.push({ kind: "error", text: `exit code ${e.exitCode}` });
	if (e.truncated) out.push({ kind: "info", text: "output truncated" });
	return out;
}

/** What is wrong with a command before it is sent (undefined when nothing; a blank one is just not sent). */
export const commandProblem = (command: string): string | undefined =>
	command.length > MAX_COMMAND_CHARS ? `That command is too long (${command.length} of ${MAX_COMMAND_CHARS} characters).` : undefined;

/** A card's vertical span, measured when a drag starts. */
export interface Span {
	top: number;
	bottom: number;
}

/**
 * Where a dragged card goes: `rects` are the cards' spans in list order at drag start, `from` the dragged card's index
 * and `dy` how far the pointer has moved (scroll included). The offset is clamped to the list's span; the card takes a
 * neighbour's slot once its leading edge passes that neighbour's middle, so it reaches the ends whatever its height.
 */
export function dragPlan(rects: readonly Span[], from: number, dy: number): { dy: number; target: number } {
	const mine = rects[from];
	const first = rects[0];
	const last = rects[rects.length - 1];
	if (!mine || !first || !last) return { dy: 0, target: from };
	const d = Math.min(Math.max(dy, first.top - mine.top), last.bottom - mine.bottom);
	const mid = (r: Span) => (r.top + r.bottom) / 2;
	let target = from;
	if (d < 0) while (target > 0 && mine.top + d < mid(rects[target - 1]!)) target--;
	if (d > 0) while (target < rects.length - 1 && mine.bottom + d > mid(rects[target + 1]!)) target++;
	return { dy: d, target };
}

/** Whether Up (-1) or Down (1) should walk the history: the caret is a bare caret on the first (last) line. */
export function caretOnEdge(value: string, start: number, end: number, dir: -1 | 1): boolean {
	if (start !== end) return false;
	return dir < 0 ? !value.slice(0, start).includes("\n") : !value.slice(end).includes("\n");
}

/**
 * One step through the commands run so far. `pos` is where the input is (commands.length: the learner's own text,
 * `draft`); returns the new position and text, or undefined when there is nowhere to go.
 */
export function historyStep(commands: readonly string[], pos: number, dir: -1 | 1, draft: string): { pos: number; value: string } | undefined {
	const next = pos + dir;
	if (next < 0 || next > commands.length || commands.length === 0) return undefined;
	return { pos: next, value: next === commands.length ? draft : commands[next]! };
}

/** The answer cards' submit shortcut for a platform (navigator.platform): ⌘Enter on Apple devices, Ctrl+Enter elsewhere. */
export function submitShortcut(platform: string): { hint: string; aria: string } {
	const apple = /Mac|iPhone|iPad/.test(platform);
	return apple ? { hint: "⌘Enter", aria: "Meta+Enter" } : { hint: "Ctrl+Enter", aria: "Control+Enter" };
}

/** Whether a keydown is the submit chord: Cmd or Ctrl with Enter, no Shift or Alt, not mid-composition. */
export const isSubmitChord = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "isComposing">) =>
	e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && !e.isComposing;

/** A terminal exercise can be submitted once the learner ran a command or wrote (or declined to write) a note. */
export const terminalReady = (commandsRun: number, noteAnswered: boolean) => commandsRun > 0 || noteAnswered;

// --- the skill map and the lists ---

/** The five segments of a level bar: filled up to the level, and which one is the target. */
export function levelSegments(level: Level, target: Level): { filled: boolean; target: boolean }[] {
	return Array.from({ length: 5 }, (_, i) => ({ filled: i < level, target: i + 1 === target }));
}

export const levelLabel = (level: Level) => LEVEL_LABELS[level];

/** Subskills grouped by branch, in the order each branch first appears; an undefined branch has no heading. */
export function groupByBranch<T extends { branch?: string }>(subskills: readonly T[]): { branch?: string; items: T[] }[] {
	const groups: { branch?: string; items: T[] }[] = [];
	for (const s of subskills) {
		let g = groups.find((x) => x.branch === s.branch);
		if (!g) groups.push((g = { branch: s.branch, items: [] }));
		g.items.push(s);
	}
	return groups;
}

export const percent = (progress: number) => Math.round(Math.min(1, Math.max(0, progress)) * 100);

export const PHASE_LABEL: Record<Phase, string> = { setup: "Setup", placement: "Placement", learning: "Learning", final: "Final exam", complete: "Complete" };
export const PHASE_INFO: Record<Phase, string> = {
	setup: "Add what you want to learn from, then start the placement quiz.",
	placement: "A short quiz shows the tutor where you are, so it starts at the right level.",
	learning: "The tutor teaches one skill at a time with questions, and revisits old skills now and then.",
	final: "Every skill reached your target. Take the final exam to finish.",
	complete: "You passed the final exam. You can keep asking the tutor anything, or ask it to keep practicing your weak spots.",
};

/** The open misconceptions. */
export const openMisconceptions = (list: readonly Misconception[]) => list.filter((m) => !m.resolved);

/** The name of a subskill, else its id (a map revision may have dropped it). */
export const subskillName = (subskills: readonly Subskill[] | undefined, id: string) => subskills?.find((s) => s.id === id)?.name ?? id;

/** Recent attempts first (the server sends them newest first already; this keeps that order stable for equal times). */
export const recentAttempts = (attempts: readonly Attempt[], limit = 30) => attempts.slice(0, limit);

/**
 * Adds the files a learner picked or dropped to those already chosen: duplicates (name, size, modified time) are
 * skipped, and empty files, files over the size limit and anything past the cap are left out with a reason each.
 * `limits.existing` counts files held elsewhere (already uploaded) that also count toward the cap `maxFiles`.
 */
export function chooseAttachments<T extends { name: string; size: number; lastModified: number }>(
	current: readonly T[],
	incoming: readonly T[],
	limits: { maxBytes: number; maxFiles: number; existing?: number } = { maxBytes: DEFAULT_REFERENCE_BYTES, maxFiles: MAX_REFERENCES },
): { chosen: T[]; problems: string[] } {
	const chosen = [...current];
	const problems: string[] = [];
	const existing = limits.existing ?? 0;
	const key = (f: T) => `${f.name}|${f.size}|${f.lastModified}`;
	for (const file of incoming) {
		if (chosen.some((f) => key(f) === key(file))) continue;
		if (file.size === 0) {
			problems.push(`${file.name} is empty.`);
			continue;
		}
		if (file.size > limits.maxBytes) {
			problems.push(`${file.name} is too large: files can be up to ${formatSize(limits.maxBytes)}.`);
			continue;
		}
		if (existing + chosen.length >= limits.maxFiles) {
			problems.push(`A workspace holds at most ${limits.maxFiles} references.`);
			break;
		}
		chosen.push(file);
	}
	return { chosen, problems };
}

/** "12 KB". */
export function formatSize(bytes: number | undefined): string {
	if (bytes === undefined) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", else the date (ISO, YYYY-MM-DD). */
export function timeAgo(iso: string, now = Date.now()): string {
	const t = Date.parse(iso);
	if (Number.isNaN(t)) return "";
	const s = Math.max(0, Math.round((now - t) / 1000));
	if (s < 45) return "just now";
	if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
	if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
	if (s < 7 * 86_400) return `${Math.round(s / 86_400)} d ago`;
	return new Date(t).toISOString().slice(0, 10);
}

/** The first `max` characters of text, cut at a word, with an ellipsis. */
export function excerpt(text: string, max = 110): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= max) return flat;
	const cut = flat.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The content of a data: URL (base64 without the prefix). */
export const stripDataUrl = (url: string) => url.slice(url.indexOf(",") + 1);

/** Whether a link may be opened from the page: http(s) only. */
export const isHttpUrl = (url: string | undefined) => !!url && /^https?:\/\//i.test(url);

/** Whether the placement has stalled: the workspace is in placement, the tutor is idle and no placement exam was shown (its first turn failed). */
export const placementStalled = (snap: Pick<WorkspaceSnapshot, "workspace" | "widgets">, busy: boolean): boolean =>
	snap.workspace.phase === "placement" && !busy && !snap.widgets.some(isPlacementExam);

// --- the sidebar's course groups ---

/** One course in the sidebar: its workspace, its open chats, and whether the per-course cap is reached. */
export interface CourseGroup<S, W> {
	workspace: W;
	sessions: S[];
	atCap: boolean;
}

/**
 * Splits the sessions for the sidebar: the lobby's (in the workspaces root and in no course) and one entry per
 * workspace, in the workspaces' order and also those with no open chat, holding its planner chats (`planners`, session
 * id to workspace id), pinned first, then the sessions `chats` (same shape) assigns to it, each in the sessions' order.
 * Planner chats are lobby sessions, so they don't count for the cap, and stay in the lobby's group while their
 * workspace is not listed.
 * Sessions in none of these are left out for upstream's fallback group.
 */
export function courseGroups<S extends { id: string; cwd: string }, W extends Pick<WorkspaceSummary, "id">>(opts: {
	sessions: readonly S[];
	workspaces: readonly W[];
	chats: ReadonlyMap<string, string>;
	planners?: ReadonlyMap<string, string>;
	root: string | undefined;
	max?: number;
}): { lobby: S[]; courses: CourseGroup<S, W>[] } {
	const { sessions, workspaces, chats, planners = new Map<string, string>(), root, max } = opts;
	const listed = new Set(workspaces.map((w) => w.id));
	const lobby = sessions.filter((s) => !chats.has(s.id) && !listed.has(planners.get(s.id) ?? "") && isLobby(s.cwd, root));
	const courses = workspaces.map((workspace) => {
		const own = sessions.filter((s) => chats.get(s.id) === workspace.id);
		const planning = sessions.filter((s) => !chats.has(s.id) && planners.get(s.id) === workspace.id);
		return { workspace, sessions: [...planning, ...own], atCap: max !== undefined && own.length >= max };
	});
	return { lobby, courses };
}
