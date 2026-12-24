// The learning store: one SQLite database at <home>/metalearn.db holding the workspaces, their references, skill maps,
// widgets (what the tutor shows in the chat), attempts (the evidence) and misconceptions, plus the workspace folders
// under <home>/workspaces/<id>/ where the references live as files. All validation sits here so the tutor's tools and
// the page bridge share it, including the evidence rules that decide when a skill level may rise.

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isPartsAnswer, ANSWER_FORMATS, CHOICE_FORMATS, type Answers, type Attempt, type CourseChange, type CoursePlan, type ChatFile, type DraftFile, MAX_PLAN_NOTES_CHARS, type LinkedCoursePlan, type PlanChanges, type PlanCourse, type PlanSnapshot, hasProposal, planChanges, type PlannedSubskill, CHECKS, type Check, DEFAULT_TARGET, EXAM_PURPOSES, type ExamPayload, type Grade, LEVELS, LEVEL_LABELS, type Level, type TargetLevel, type LearnStoreApi, type ExerciseSettings, isClosedBook, ITEM_FORMATS, MAX_CHOICES, MAX_ITEMS, MAX_NOTE_CHARS, MAX_PARTS, MIN_PARTS, PART_FORMATS, MAX_REFERENCE_BYTES, MAX_REFERENCES, DONT_KNOW, EXERCISE_FORMATS, isTerminalExercise, isVmExercise, MAX_VM_SCRIPT_CHARS, TERMINAL_ENVIRONMENTS, VM_FEATURES, VM_MAX_NODES, VM_MIN_NODES, VM_NODE_NAME, terminalEnvironment, type VmScriptResult, SCRATCH_DIR, MAX_COMMAND_CHARS, MAX_TERMINAL_ENTRIES, MAX_TERMINAL_OUTPUT, type TerminalEntry, MAX_SUBSKILLS, MAX_SUGGESTIONS, MIN_SUGGESTIONS, SUGGESTION_FORMATS, MIN_CHOICES, MIN_ITEMS, MIN_SUBSKILLS, type Misconception, type Phase, PHASES, type QuestionSpec, type Reference, type SkillMap, type Subskill, UNPROMPTED_CHECKS, VERDICTS, type Verdict, type Widget, type WidgetPayload, type WidgetStatus, type LevelEvidenceReport, type WorkspaceContent, type WorkspaceContentReference, type WorkspaceSnapshot, type WorkspaceSummary } from "@get-ouroboros/metalearn-protocol";
import { sanitizeFileName } from "./file-name.ts";
import { unzip, UnzipError } from "./unzip.ts";

export { sanitizeFileName };

/** Thrown for a refused write; message is the problems as plain sentences. */
/** The problems with a list of subskills (count, slugs, duplicates, names, descriptions); `noun` names the owner ("plan"). */
function subskillProblems(noun: string, subs: { id: string; name?: string; description?: string }[]): string[] {
	const problems: string[] = [];
	if (subs.length < MIN_SUBSKILLS || subs.length > MAX_SUBSKILLS) problems.push(`The ${noun} needs ${MIN_SUBSKILLS} to ${MAX_SUBSKILLS} subskills, not ${subs.length}`);
	const seen = new Set<string>();
	for (const s of subs) {
		if (!SUBSKILL_ID_RE.test(s.id)) problems.push(`Subskill id "${s.id}" must be a lowercase slug of letters, digits and hyphens (at most 40 characters, not starting with a hyphen)`);
		else if (seen.has(s.id)) problems.push(`Subskill id "${s.id}" is used twice`);
		seen.add(s.id);
		if (!s.name?.trim()) problems.push(`Subskill "${s.id}" needs a name`);
		if (!s.description?.trim()) problems.push(`Subskill "${s.id}" needs a description`);
	}
	return problems;
}

/** The problems with a workspace name and target level. */
function workspaceProblems(name: string, target: Level): string[] {
	const problems: string[] = [];
	if (!name) problems.push("The workspace needs a name");
	if (name.length > 100) problems.push("The workspace name may be at most 100 characters");
	if (!LEVELS.includes(target) || target < 1) problems.push("The target level must be an integer from 1 to 5");
	return problems;
}

const REOPEN_HINT = " (the course is complete; if the learner asks to keep practicing, set_phase learning first)";

export class ValidationError extends Error {
	constructor(readonly problems: string[]) {
		super(problems.map((p) => (/[.!?]$/.test(p) ? p : `${p}.`)).join(" "));
		this.name = "ValidationError";
	}
}

/** Longest answer, in characters, a learner may submit for one question. */
export const MAX_ANSWER_CHARS = 50_000;
/** Most bytes the files of one attached archive may add up to. */
export const MAX_ARCHIVE_BYTES = 500 * 1024 * 1024;
/** Ids of subskills: a short slug. */
export const SUBSKILL_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The widget check an exam's answers are recorded under, by exam purpose. */
export const EXAM_CHECK = { placement: "placement", checkpoint: "review", final: "final" } as const;

const refuse = (...problems: string[]): never => {
	throw new ValidationError(problems);
};

/** A lowercase ascii slug, `-` separated, at most `max` characters; `fallback` when nothing is left. */
export function slugify(text: string, max: number, fallback: string): string {
	const s = text
		.normalize("NFKD")
		.replace(/[̀-ͯ]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, max)
		.replace(/-+$/g, "");
	return s || fallback;
}

/** The question ids a widget is answered and graded by: an exam's question ids, a question's id, "answer" for an exercise. */
export function questionIdsOf(p: WidgetPayload): string[] {
	return p.kind === "exam" ? p.questions.map((q) => q.id) : p.kind === "question" ? [p.question.id] : ["answer"];
}

/** The subskills each question id of a widget tests. */
function subskillsByQuestion(p: WidgetPayload): Map<string, string[]> {
	if (p.kind === "exam") return new Map(p.questions.map((q) => [q.id, q.subskillIds]));
	if (p.kind === "question") return new Map([[p.question.id, p.question.subskillIds]]);
	return new Map([["answer", p.subskillIds]]);
}

// --- the evidence rules ---

/** What a subskill has shown since its level last changed. */
export interface LevelEvidence {
	/** Correct, non-placement attempts since the level last changed. */
	correct: number;
	/** Of those, with a check in UNPROMPTED_CHECKS. */
	unprompted: number;
	edgeCase: number;
	teachBack: number;
}

/** Counts a subskill's evidence: its correct attempts created after its level last changed (all of them if never),
 *  placement-check attempts excluded. `attempts` may hold any attempts; other subskills' are ignored. */
export function levelEvidence(sub: Pick<Subskill, "id" | "levelChangedAt">, attempts: readonly Attempt[]): LevelEvidence {
	const e: LevelEvidence = { correct: 0, unprompted: 0, edgeCase: 0, teachBack: 0 };
	for (const a of attempts) {
		if (a.subskillId !== sub.id || a.verdict !== "correct" || a.check === "placement") continue;
		if (sub.levelChangedAt && a.createdAt <= sub.levelChangedAt) continue;
		e.correct++;
		if (UNPROMPTED_CHECKS.includes(a.check)) e.unprompted++;
		if (a.check === "edge_case") e.edgeCase++;
		if (a.check === "teach_back") e.teachBack++;
	}
	return e;
}

/** What is still missing before `sub` may be raised to level+1, or [] when the evidence suffices (the level cap of 5 aside). */
export function missingForRaise(sub: Pick<Subskill, "id" | "level" | "levelChangedAt">, e: LevelEvidence): string[] {
	const to = sub.level + 1;
	const missing: string[] = [];
	if (e.correct < 2) missing.push(`${2 - e.correct} more correct check${2 - e.correct === 1 ? "" : "s"}`);
	if (e.unprompted < 1) missing.push("one unprompted correct check (recall, review or final)");
	if (to >= 5) {
		if (!e.edgeCase) missing.push("a correct edge_case check");
		if (!e.teachBack) missing.push("a correct teach_back check");
	}
	return missing;
}

const filled = (x: unknown) => typeof x === "string" && !!x.trim();

/** Why `q` may not carry parts (empty when it may). */
function partsProblem(q: QuestionSpec): string {
	const p = q.parts ?? [];
	if (!PART_FORMATS.includes(q.format)) return `has parts but its format is ${q.format}; only ${PART_FORMATS.join(" and ")} take parts`;
	if (!Array.isArray(p) || p.length < MIN_PARTS || p.length > MAX_PARTS || p.some((x) => !filled(typeof x === "string" ? x : x?.prompt))) return `needs ${MIN_PARTS} to ${MAX_PARTS} non-empty parts`;
	for (const [i, part] of p.entries()) {
		if (typeof part === "string") continue;
		const c = part.choices;
		if (!Array.isArray(c) || c.length < MIN_CHOICES || c.length > MAX_CHOICES || !c.every(filled)) return `needs ${MIN_CHOICES} to ${MAX_CHOICES} non-empty choices in part ${i + 1} (a part answered in a text box is a plain string)`;
	}
	if (q.suggestions?.length) return "has both parts and suggestions; suggestions are for a single-answer question in a question widget";
	if (q.starter?.trim()) return "has both parts and a starter; a question with parts has one answer per part, so drop the starter";
	return "";
}

/** Why `q` may not carry suggestions in `payload` (empty when it may). */
function suggestionsProblem(q: QuestionSpec, payload: WidgetPayload): string {
	const s = q.suggestions ?? [];
	if (payload.kind !== "question") return "has suggestions, but only a question widget (show_question) takes them, not an exam";
	if (!SUGGESTION_FORMATS.includes(q.format)) return `has suggestions but its format is ${q.format}; only ${SUGGESTION_FORMATS.join(" and ")} take them`;
	if (payload.check !== "probe") return `has suggestions on a ${payload.check} check, which would give away the answer of an unprompted check; suggestions are for a probe where the learner makes something of their own`;
	if (isClosedBook(payload)) return "has suggestions on a closed-book check, which would give away the answer; suggestions are for an open-book probe";
	if (!Array.isArray(s) || s.length < MIN_SUGGESTIONS || s.length > MAX_SUGGESTIONS || s.some((x) => typeof x !== "string" || !x.trim())) return `needs ${MIN_SUGGESTIONS} to ${MAX_SUGGESTIONS} non-empty suggestions`;
	if (q.format === "short_answer" && s.some((x) => /[\r\n]/.test(x))) return "has a suggestion of several lines, which a short_answer box cannot hold; use long_answer";
	if (new Set(s.map((x) => x.trim())).size !== s.length) return "has two identical suggestions";
	return "";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The plain sentence a refused raise gets: what the level needs and what the subskill has. */
function raiseRefusal(sub: Subskill, to: number, e: LevelEvidence): string {
	const has = [`${plural(e.correct, "correct check")}`, e.unprompted ? `${e.unprompted} unprompted` : "none unprompted"];
	let s = `Raising ${sub.id} to ${to} needs 2 correct checks since its level last changed, at least one unprompted (recall, review or final)`;
	let have = `it has ${has[0]}, ${has[1]}`;
	if (to >= 5) {
		s += ", plus a correct edge_case check and a correct teach_back check";
		have += `; edge_case: ${e.edgeCase ? "yes" : "none"}, teach_back: ${e.teachBack ? "yes" : "none"}`;
	}
	return `${s}; ${have}.`;
}

// --- rows ---

interface WsRow {
	id: string;
	name: string;
	goal: string;
	target: number;
	phase: string;
	technical: number;
	created_at: string;
	updated_at: string;
	last_session: string | null;
	owner: string | null;
}
interface RefRow {
	id: number;
	kind: string;
	name: string;
	path: string | null;
	url: string | null;
	size: number | null;
	mime_type: string | null;
	added_at: string;
}
interface SubRow {
	id: string;
	name: string;
	description: string;
	branch: string | null;
	level: number;
	level_changed_at: string | null;
	level_reason: string | null;
}
interface WidgetRow {
	id: number;
	workspace_id: string;
	session_id: string | null;
	tool_use_id: string | null;
	payload: string;
	answer_key: string | null;
	status: string;
	answers: string | null;
	submitted_at: string | null;
	grades: string | null;
	summary: string | null;
	graded_at: string | null;
	setup_result: string | null;
	verify_result: string | null;
	created_at: string;
}
interface TermRow {
	widget_id: number;
	seq: number;
	command: string;
	output: string;
	exit_code: number | null;
	cwd: string;
	timed_out: number;
	shell_exited: number;
	truncated: number;
	vm_restarted: number;
	node: string | null;
	duration_ms: number;
	ran_at: string;
}
interface AttemptRow {
	id: number;
	subskill_id: string;
	check_kind: string;
	verdict: string;
	widget_id: number | null;
	question_id: string | null;
	note: string | null;
	created_at: string;
}
interface MisRow {
	id: number;
	subskill_id: string | null;
	text: string;
	resolved: number;
	created_at: string;
}

const widgetOf = (r: WidgetRow): Widget => ({
	id: r.id,
	workspaceId: r.workspace_id,
	...(r.session_id ? { sessionId: r.session_id } : {}),
	...(r.tool_use_id ? { toolUseId: r.tool_use_id } : {}),
	payload: JSON.parse(r.payload) as WidgetPayload,
	status: r.status as WidgetStatus,
	...(r.answers ? { answers: JSON.parse(r.answers) as Answers } : {}),
	...(r.submitted_at ? { submittedAt: r.submitted_at } : {}),
	...(r.grades ? { grades: JSON.parse(r.grades) as Grade[] } : {}),
	...(r.summary ? { summary: r.summary } : {}),
	...(r.graded_at ? { gradedAt: r.graded_at } : {}),
	...(r.setup_result ? { setupResult: JSON.parse(r.setup_result) as VmScriptResult } : {}),
	...(r.verify_result ? { verifyResult: JSON.parse(r.verify_result) as VmScriptResult } : {}),
	createdAt: r.created_at,
});
/** A script result with its output cut to MAX_TERMINAL_OUTPUT characters. */
const clipResult = (r: VmScriptResult): VmScriptResult => ({ ...r, output: r.output.slice(0, MAX_TERMINAL_OUTPUT) });
const termOf = (r: TermRow): TerminalEntry => ({
	seq: r.seq,
	command: r.command,
	output: r.output,
	exitCode: r.exit_code,
	cwd: r.cwd,
	...(r.timed_out ? { timedOut: true } : {}),
	...(r.shell_exited ? { shellExited: true } : {}),
	...(r.truncated ? { truncated: true } : {}),
	...(r.vm_restarted ? { vmRestarted: true } : {}),
	...(r.node ? { node: r.node } : {}),
	durationMs: r.duration_ms,
	ranAt: r.ran_at,
});
const attemptOf = (r: AttemptRow): Attempt => ({
	id: r.id,
	subskillId: r.subskill_id,
	check: r.check_kind as Check,
	verdict: r.verdict as Verdict,
	...(r.widget_id !== null ? { widgetId: r.widget_id } : {}),
	...(r.question_id ? { questionId: r.question_id } : {}),
	...(r.note ? { note: r.note } : {}),
	createdAt: r.created_at,
});
const subskillOf = (r: SubRow): Subskill => ({
	id: r.id,
	name: r.name,
	description: r.description,
	...(r.branch ? { branch: r.branch } : {}),
	level: r.level as Level,
	...(r.level_changed_at ? { levelChangedAt: r.level_changed_at } : {}),
	...(r.level_reason ? { levelReason: r.level_reason } : {}),
});
const refOf = (r: RefRow): Reference => ({
	id: r.id,
	kind: r.kind as Reference["kind"],
	name: r.name,
	...(r.path ? { path: r.path } : {}),
	...(r.url ? { url: r.url } : {}),
	...(r.size !== null ? { size: r.size } : {}),
	...(r.mime_type ? { mimeType: r.mime_type } : {}),
	addedAt: r.added_at,
});

/** Schema migrations; PRAGMA user_version is the number applied. Append only. */
const MIGRATIONS: string[] = [
	`
CREATE TABLE workspaces (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	goal TEXT NOT NULL DEFAULT '',
	target INTEGER NOT NULL,
	phase TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	last_session TEXT
);
CREATE TABLE phase_history (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
	phase TEXT NOT NULL,
	by TEXT NOT NULL,
	at TEXT NOT NULL
);
CREATE TABLE refs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	name TEXT NOT NULL,
	path TEXT,
	url TEXT,
	size INTEGER,
	mime_type TEXT,
	added_at TEXT NOT NULL
);
CREATE TABLE skill_maps (
	workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
	topic TEXT NOT NULL,
	focus TEXT,
	updated_at TEXT NOT NULL
);
CREATE TABLE subskills (
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	position INTEGER NOT NULL,
	name TEXT NOT NULL,
	description TEXT NOT NULL,
	branch TEXT,
	level INTEGER NOT NULL DEFAULT 0,
	level_changed_at TEXT,
	level_reason TEXT,
	PRIMARY KEY (workspace_id, id)
);
CREATE TABLE widgets (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
	session_id TEXT,
	tool_use_id TEXT,
	payload TEXT NOT NULL,
	answer_key TEXT,
	status TEXT NOT NULL,
	answers TEXT,
	submitted_at TEXT,
	grades TEXT,
	summary TEXT,
	graded_at TEXT,
	created_at TEXT NOT NULL
);
CREATE TABLE attempts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
	subskill_id TEXT NOT NULL,
	check_kind TEXT NOT NULL,
	verdict TEXT NOT NULL,
	widget_id INTEGER,
	question_id TEXT,
	note TEXT,
	created_at TEXT NOT NULL
);
CREATE INDEX attempts_by_subskill ON attempts (workspace_id, subskill_id, id);
CREATE TABLE misconceptions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
	subskill_id TEXT,
	text TEXT NOT NULL,
	resolved INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL
);
`,
	`
ALTER TABLE workspaces ADD COLUMN technical INTEGER NOT NULL DEFAULT 0;
CREATE TABLE terminal_log (
	widget_id INTEGER NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	command TEXT NOT NULL,
	output TEXT NOT NULL,
	exit_code INTEGER,
	cwd TEXT NOT NULL,
	timed_out INTEGER NOT NULL DEFAULT 0,
	shell_exited INTEGER NOT NULL DEFAULT 0,
	truncated INTEGER NOT NULL DEFAULT 0,
	duration_ms INTEGER NOT NULL DEFAULT 0,
	ran_at TEXT NOT NULL,
	PRIMARY KEY (widget_id, seq)
);
`,
	`
CREATE TABLE plans (
	session_id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	goal TEXT NOT NULL,
	target INTEGER NOT NULL,
	topic TEXT NOT NULL,
	technical INTEGER NOT NULL,
	subskills TEXT NOT NULL,
	notes TEXT,
	revision INTEGER NOT NULL,
	workspace_id TEXT,
	updated_at TEXT NOT NULL
);
`,
	// owners: several users on one metalearn; null keeps the single-user behaviour
	`
ALTER TABLE workspaces ADD COLUMN owner TEXT;
ALTER TABLE plans ADD COLUMN owner TEXT;
`,
	// "vm" terminal exercises: the page's setup and verify runs (JSON of a VmScriptResult), and a command logged after a VM reboot
	`
ALTER TABLE widgets ADD COLUMN setup_result TEXT;
ALTER TABLE widgets ADD COLUMN verify_result TEXT;
ALTER TABLE terminal_log ADD COLUMN vm_restarted INTEGER NOT NULL DEFAULT 0;
`,
	// multi-node vm exercises: the node whose terminal tab ran a command
	`
ALTER TABLE terminal_log ADD COLUMN node TEXT;
`,
	// the exercise settings each Claude conversation's tutor prompt reflects
	`
CREATE TABLE tutor_prompts (
	session_id TEXT PRIMARY KEY,
	code TEXT NOT NULL,
	vm INTEGER NOT NULL,
	host_terminal INTEGER NOT NULL,
	updated_at TEXT NOT NULL
);
`,
	// the lobby (planner) chats that are open, to reopen them at the next launch
	`
CREATE TABLE lobby_chats (
	session_id TEXT PRIMARY KEY,
	owner TEXT,
	viewed INTEGER NOT NULL DEFAULT 0,
	opened_at TEXT NOT NULL
);
`,
	// a course in progress can be updated: what the course took over from its planner chat, and what its tutor is told
	`
ALTER TABLE plans ADD COLUMN applied_revision INTEGER;
ALTER TABLE plans ADD COLUMN base_map_at TEXT;
UPDATE plans SET applied_revision = revision WHERE workspace_id IS NOT NULL;
CREATE TABLE course_changes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
	text TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX course_changes_by_workspace ON course_changes (workspace_id, id);
CREATE TABLE course_changes_seen (
	session_id TEXT PRIMARY KEY,
	change_id INTEGER NOT NULL
);
`,
	// files sent with a planner chat's messages: the draft file each became, or why it could not be added
	`
CREATE TABLE chat_files (
	session_id TEXT NOT NULL,
	path TEXT NOT NULL,
	name TEXT,
	error TEXT,
	PRIMARY KEY (session_id, path),
	CHECK (name IS NULL OR error IS NULL)
);
`,
];

/** Owner ids that are safe folder names stay as they are; any other is "~" + lowercase hex of its UTF-8, which cannot
 *  clash ("~" is not a plain character). Both forms are lowercase only, so ids differing in case ("Alice", "alice") get
 *  distinct folders on case-insensitive file systems (macOS, Windows). */
const PLAIN_OWNER_RE = /^[a-z0-9_-]{1,64}$/;
export const encodeOwner = (owner: string): string => (PLAIN_OWNER_RE.test(owner) ? owner : `~${Buffer.from(owner, "utf8").toString("hex")}`);
const decodeOwner = (name: string): string => (name.startsWith("~") ? Buffer.from(name.slice(1).toLowerCase(), "hex").toString("utf8") : name.toLowerCase());

/** Lobby session ids are used as folder names, so they stay plain. */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
interface PlanRow {
	session_id: string;
	name: string;
	goal: string;
	target: number;
	topic: string;
	technical: number;
	subskills: string;
	notes: string | null;
	revision: number;
	workspace_id: string | null;
	updated_at: string;
	owner: string | null;
	applied_revision: number | null;
	base_map_at: string | null;
}
function planOf(r: PlanRow): CoursePlan {
	const content = {
		sessionId: r.session_id,
		...(r.owner !== null ? { owner: r.owner } : {}),
		name: r.name,
		goal: r.goal,
		target: r.target as Level,
		topic: r.topic,
		technical: !!r.technical,
		subskills: JSON.parse(r.subskills) as PlannedSubskill[],
		...(r.notes ? { notes: r.notes } : {}),
		revision: r.revision,
		updatedAt: r.updated_at,
	};
	// a linked row always has an applied revision (createFromPlan, linkPlanner and the migration set both)
	return r.workspace_id ? { ...content, workspaceId: r.workspace_id, appliedRevision: r.applied_revision ?? r.revision } : content;
}

/** A planned or saved subskill without anything but the plan's fields. */
const plannedOf = (s: PlannedSubskill): PlannedSubskill => ({ id: s.id, name: s.name, description: s.description, ...(s.branch ? { branch: s.branch } : {}) });

/** Text the tutor is shown that came from a learner or a file name: quoted, and unable to close a system-reminder. */
const untrusted = (text: string, max = 500) => JSON.stringify(text.length > max ? `${text.slice(0, max)}...` : text).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

/** What applying `plan` changes in a course, as the tutor is told it; "" when nothing it would notice. */
function revisionSummary(plan: CoursePlan, changes: PlanChanges, reopened: boolean): string {
	const out: string[] = [];
	if (changes.name) out.push(`New name: ${untrusted(plan.name)}.`);
	if (changes.goal) out.push(`New goal: ${untrusted(plan.goal)}.`);
	if (changes.target) out.push(`New target level: ${plan.target} (${LEVEL_LABELS[plan.target]}).`);
	if (changes.technical) out.push(`The course is now ${plan.technical ? "" : "not "}technical.`);
	if (changes.topic) out.push(`New topic: ${untrusted(plan.topic)}.`);
	const named = (subs: PlannedSubskill[]) => subs.map((s) => `${s.id} (${untrusted(s.name, 100)})`).join(", ");
	const planned = (ids: string[]) => named(plan.subskills.filter((s) => ids.includes(s.id)));
	if (changes.added.length) out.push(`Subskills added: ${planned(changes.added)}.`);
	if (changes.dropped.length) out.push(`Subskills dropped: ${named(changes.dropped)}.`);
	if (changes.changed.length) out.push(`Subskills changed: ${planned(changes.changed)}.`);
	if (changes.reordered) out.push("The order of the subskills changed.");
	if (reopened) out.push("The course was complete and is reopened for learning.");
	return out.length ? `The learner applied a revised course plan. ${out.join(" ")}` : "";
}

/** "report.pdf" -> "report (2).pdf" for n = 2. */
function numbered(name: string, n: number): string {
	if (n < 2) return name;
	const dot = name.lastIndexOf(".");
	return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

export class LearnStore implements LearnStoreApi {
	readonly workspacesRoot: string;
	private readonly db: Database;
	private readonly listeners = new Set<(id: string | undefined, owner?: string) => void>();
	private readonly planListeners = new Set<(sessionId: string, owner?: string) => void>();
	private lastStamp = 0;

	/** The largest file the store accepts, in bytes; Infinity for no limit. */
	private readonly maxReferenceBytes: number;

	constructor(readonly home: string, opts: { /** Default: MAX_REFERENCE_BYTES. */ maxReferenceBytes?: number } = {}) {
		this.maxReferenceBytes = opts.maxReferenceBytes ?? MAX_REFERENCE_BYTES;
		mkdirSync(home, { recursive: true });
		this.workspacesRoot = join(home, "workspaces");
		mkdirSync(this.workspacesRoot, { recursive: true });
		this.db = new Database(join(home, "metalearn.db"));
		this.db.exec("PRAGMA busy_timeout = 5000");
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA foreign_keys = ON");
		const { user_version: v } = this.db.query("PRAGMA user_version").get() as { user_version: number };
		for (let i = v; i < MIGRATIONS.length; i++) {
			this.db.transaction(() => {
				this.db.exec(MIGRATIONS[i] as string);
				this.db.exec(`PRAGMA user_version = ${i + 1}`);
			})();
		}
	}

	close(): void {
		this.db.close();
	}

	/** An ISO timestamp strictly later than any this store issued before, so "created after" comparisons never tie. */
	private now(): string {
		this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
		return new Date(this.lastStamp).toISOString();
	}

	/** While above 0 (buildWorkspace), emit and emitPlan stay silent: one broadcast at the end. */
	private quiet = 0;

	/** `given`: the owner, when the row is already gone (deleteWorkspace). */
	private emit(id: string | undefined, given?: string): void {
		if (this.quiet) return;
		const owner = given ?? (id === undefined ? undefined : this.ownerOf(id));
		for (const fn of this.listeners) {
			try {
				fn(id, owner);
			} catch {
				// a listener's failure must not break the write
			}
		}
	}

	subscribe(fn: (workspaceId: string | undefined, owner?: string) => void): () => void {
		this.listeners.add(fn);
		return () => void this.listeners.delete(fn);
	}

	/** `given`: the owner of a lobby chat that has no saved plan yet (its draft files changed). */
	private emitPlan(sessionId: string, given?: string): void {
		if (this.quiet) return;
		const owner = this.plan(sessionId)?.owner ?? given;
		for (const fn of this.planListeners) {
			try {
				fn(sessionId, owner);
			} catch {
				// a listener's failure must not break the write
			}
		}
	}

	subscribePlans(fn: (sessionId: string, owner?: string) => void): () => void {
		this.planListeners.add(fn);
		return () => void this.planListeners.delete(fn);
	}

	private ownerOf(id: string): string | undefined {
		const r = this.db.query("SELECT owner FROM workspaces WHERE id = ?").get(id) as { owner: string | null } | null;
		return r?.owner ?? undefined;
	}

	/** Where an owner's workspaces live (and their lobby cwd): `workspacesRoot` for no owner, else `workspacesRoot/@<enc>`. "@" never starts a workspace id, so ids and owner roots cannot clash. Created on demand. */
	rootOf(owner?: string): string {
		const dir = this.ownerDir(owner);
		if (owner !== undefined) mkdirSync(dir, { recursive: true });
		return dir;
	}

	/** rootOf without creating it, for lookups that must not touch the disk. */
	private ownerDir(owner?: string): string {
		return owner === undefined ? this.workspacesRoot : join(this.workspacesRoot, `@${encodeOwner(owner)}`);
	}

	lobbyOwner(dir: string): { owner?: string } | undefined {
		let real: string;
		try {
			real = realpathSync(dir);
		} catch {
			real = resolve(dir);
		}
		let root = this.workspacesRoot;
		try {
			root = realpathSync(root);
		} catch {
			// not created yet: compare unresolved
		}
		if (real === root) return {};
		const name = basename(real);
		if (real !== join(root, name) || !name.startsWith("@") || name.length < 2) return undefined;
		return { owner: decodeOwner(name.slice(1)) };
	}

	private touch(id: string, at = this.now()): void {
		this.db.query("UPDATE workspaces SET updated_at = ? WHERE id = ?").run(at, id);
	}

	private row(id: string): WsRow {
		const r = this.db.query("SELECT * FROM workspaces WHERE id = ?").get(id) as WsRow | null;
		if (!r) throw new ValidationError([`There is no workspace "${id}"`]);
		return r;
	}

	private summaryOf(r: WsRow): WorkspaceSummary {
		const subs = this.db.query("SELECT level FROM subskills WHERE workspace_id = ?").all(r.id) as { level: number }[];
		const progress = subs.length && r.target > 0 ? subs.reduce((sum, s) => sum + Math.min(s.level, r.target) / r.target, 0) / subs.length : 0;
		const { n } = this.db.query("SELECT COUNT(*) AS n FROM refs WHERE workspace_id = ?").get(r.id) as { n: number };
		return {
			id: r.id,
			...(r.owner !== null ? { owner: r.owner } : {}),
			name: r.name,
			goal: r.goal,
			target: r.target as Level,
			phase: r.phase as Phase,
			technical: !!r.technical,
			progress,
			referenceCount: n,
			createdAt: r.created_at,
			updatedAt: r.updated_at,
		};
	}

	// --- open lobby chats ---

	lobbyChats(owner?: string): { sessionId: string; viewed: boolean }[] {
		const rows = this.db.query("SELECT session_id, viewed FROM lobby_chats WHERE owner IS ? ORDER BY opened_at").all(owner ?? null) as { session_id: string; viewed: number }[];
		return rows.map((r) => ({ sessionId: r.session_id, viewed: !!r.viewed }));
	}

	addLobbyChat(sessionId: string, owner?: string): void {
		this.db.query("INSERT INTO lobby_chats (session_id, owner, opened_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO NOTHING").run(sessionId, owner ?? null, this.now());
	}

	removeLobbyChat(sessionId: string): void {
		this.db.query("DELETE FROM lobby_chats WHERE session_id = ?").run(sessionId);
	}

	setViewedSession(sessionId: string, owner?: string): void {
		this.db.query("UPDATE lobby_chats SET viewed = (session_id = ?) WHERE owner IS ?").run(sessionId, owner ?? null);
	}

	// --- workspaces ---

	listWorkspaces(owner?: string): WorkspaceSummary[] {
		const rows = (owner === undefined
			? this.db.query("SELECT * FROM workspaces ORDER BY updated_at DESC, created_at DESC").all()
			: this.db.query("SELECT * FROM workspaces WHERE owner = ? ORDER BY updated_at DESC, created_at DESC").all(owner)) as WsRow[];
		return rows.map((r) => this.summaryOf(r));
	}

	workspace(id: string): WorkspaceSummary | undefined {
		const r = this.db.query("SELECT * FROM workspaces WHERE id = ?").get(id) as WsRow | null;
		return r ? this.summaryOf(r) : undefined;
	}

	dirOf(id: string): string {
		return join(this.ownerDir(this.ownerOf(id)), id);
	}

	scratchDir(id: string): string {
		return join(this.dirOf(id), SCRATCH_DIR);
	}

	workspaceByDir(dir: string): WorkspaceSummary | undefined {
		let real: string;
		try {
			real = realpathSync(dir);
		} catch {
			return undefined;
		}
		// A workspace folder is <owner root>/<id>, so its parent names the owner and its name the workspace.
		const lobby = this.lobbyOwner(dirname(real));
		if (!lobby) return undefined;
		const ws = this.workspace(basename(real));
		return ws && ws.owner === lobby.owner ? ws : undefined;
	}

	createWorkspace(input: { name: string; goal?: string; target?: Level; owner?: string }): WorkspaceSummary {
		const name = input.name.trim();
		const target = input.target ?? DEFAULT_TARGET;
		const problems = workspaceProblems(name, target);
		if (problems.length) throw new ValidationError(problems);
		const base = slugify(name, 40, "workspace");
		const root = this.rootOf(input.owner);
		let id = base;
		// ids are unique across owners (the primary key), so a taken id is skipped even when its folder is elsewhere
		for (let n = 2; this.workspace(id) || existsSync(join(root, id)); n++) id = `${base.slice(0, 40 - `-${n}`.length).replace(/-+$/, "")}-${n}`;
		const at = this.now();
		mkdirSync(join(root, id, "references"), { recursive: true });
		this.db.transaction(() => {
			this.db.query("INSERT INTO workspaces (id, name, goal, target, phase, created_at, updated_at, owner) VALUES (?, ?, ?, ?, 'setup', ?, ?, ?)").run(id, name, (input.goal ?? "").trim(), target, at, at, input.owner ?? null);
			this.db.query("INSERT INTO phase_history (workspace_id, phase, by, at) VALUES (?, 'setup', 'learner', ?)").run(id, at);
		})();
		this.emit(id);
		return this.workspace(id) as WorkspaceSummary;
	}

	updateWorkspace(id: string, patch: { name?: string; goal?: string; target?: Level }): WorkspaceSummary {
		const r = this.row(id);
		const name = patch.name === undefined ? r.name : patch.name.trim();
		const target = patch.target ?? (r.target as Level);
		const problems = workspaceProblems(name, target);
		if (problems.length) throw new ValidationError(problems);
		this.db.query("UPDATE workspaces SET name = ?, goal = ?, target = ? WHERE id = ?").run(name, patch.goal === undefined ? r.goal : patch.goal.trim(), target, id);
		this.touch(id);
		this.emit(id);
		return this.workspace(id) as WorkspaceSummary;
	}

	setTarget(id: string, target: TargetLevel): WorkspaceSummary {
		const phase = this.row(id).phase as Phase;
		if (target !== 4 && target !== 5) refuse(`The target level is 4 (independent) or 5 (full mastery), not ${target}`);
		if (phase === "final") refuse("The final exam is out, so the target stays as it is: grade it, or set_phase learning first and then change the target");
		if (phase === "complete") refuse("The course is complete; its target can no longer change");
		if (phase === "setup") refuse("The course has not started yet; the learner sets the target before placement");
		this.db.query("UPDATE workspaces SET target = ? WHERE id = ?").run(target, id);
		this.touch(id);
		this.emit(id);
		return this.workspace(id) as WorkspaceSummary;
	}

	/** Who moved the workspace to which phase, when, oldest first. */
	phaseHistory(id: string): { phase: Phase; by: "learner" | "tutor"; at: string }[] {
		this.row(id);
		return this.db.query("SELECT phase, by, at FROM phase_history WHERE workspace_id = ? ORDER BY id").all(id) as { phase: Phase; by: "learner" | "tutor"; at: string }[];
	}

	snapshot(id: string): WorkspaceSnapshot {
		const workspace = this.workspace(id);
		if (!workspace) throw new ValidationError([`There is no workspace "${id}"`]);
		const map = this.skillMap(id);
		return {
			workspace,
			dir: this.dirOf(id),
			references: this.listReferences(id),
			...(map ? { skillMap: map } : {}),
			widgets: this.listWidgets(id),
			attempts: this.attempts(id, { limit: 50 }),
			misconceptions: this.misconceptions(id),
		};
	}

	lastSession(id: string): string | undefined {
		return this.row(id).last_session ?? undefined;
	}

	setLastSession(id: string, sessionId: string): void {
		this.row(id);
		this.db.query("UPDATE workspaces SET last_session = ? WHERE id = ?").run(sessionId, id);
		this.emit(id);
	}

	promptSettings(claudeSessionId: string): ExerciseSettings | undefined {
		const r = this.db.query("SELECT code, vm, host_terminal FROM tutor_prompts WHERE session_id = ?").get(claudeSessionId) as { code: ExerciseSettings["code"]; vm: number; host_terminal: number } | null;
		if (!r) return undefined;
		return r.code === "off" ? { code: "off", vm: !!r.vm, hostTerminal: false } : { code: r.code, vm: !!r.vm, hostTerminal: !!r.host_terminal };
	}

	setPromptSettings(claudeSessionId: string, s: ExerciseSettings): void {
		this.db
			.query("INSERT INTO tutor_prompts (session_id, code, vm, host_terminal, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET code = excluded.code, vm = excluded.vm, host_terminal = excluded.host_terminal, updated_at = excluded.updated_at")
			.run(claudeSessionId, s.code, s.vm ? 1 : 0, s.hostTerminal ? 1 : 0, this.now());
	}

	// --- references ---

	listReferences(id: string): Reference[] {
		return (this.db.query("SELECT * FROM refs WHERE workspace_id = ? ORDER BY id").all(id) as RefRow[]).map(refOf);
	}

	private checkRoom(id: string): void {
		const { n } = this.db.query("SELECT COUNT(*) AS n FROM refs WHERE workspace_id = ?").get(id) as { n: number };
		if (n >= MAX_REFERENCES) refuse(`A workspace holds at most ${MAX_REFERENCES} references; remove one first`);
	}

	/** Writes `bytes` to references/<name> under a name not yet taken, and returns the name used. */
	private writeReference(id: string, wanted: string, bytes: Uint8Array | string): string {
		const dir = join(this.dirOf(id), "references");
		mkdirSync(dir, { recursive: true });
		const taken = new Set((this.db.query("SELECT path FROM refs WHERE workspace_id = ?").all(id) as { path: string | null }[]).map((r) => r.path));
		let name = wanted;
		for (let n = 2; taken.has(`references/${name}`) || existsSync(join(dir, name)); n++) name = numbered(wanted, n);
		writeFileSync(join(dir, name), bytes);
		return name;
	}

	private insertReference(id: string, r: Omit<RefRow, "id" | "added_at">): Reference {
		const at = this.now();
		const res = this.db.query("INSERT INTO refs (workspace_id, kind, name, path, url, size, mime_type, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, r.kind, r.name, r.path, r.url, r.size, r.mime_type, at);
		this.touch(id, at);
		this.logReference(id, "added", r);
		this.emit(id);
		return refOf(this.db.query("SELECT * FROM refs WHERE id = ?").get(Number(res.lastInsertRowid)) as RefRow);
	}

	addFile(id: string, input: { name: string; mimeType?: string; data: Uint8Array }): Reference {
		this.row(id);
		this.checkRoom(id);
		if (!input.data.byteLength) refuse("The file is empty");
		if (input.data.byteLength > this.maxReferenceBytes) refuse(`The file is larger than the ${Math.round(this.maxReferenceBytes / 1024 / 1024)} MB limit`);
		const name = this.writeReference(id, sanitizeFileName(input.name), input.data);
		return this.insertReference(id, { kind: "file", name, path: `references/${name}`, url: null, size: input.data.byteLength, mime_type: input.mimeType || null });
	}

	addNote(id: string, input: { title: string; text: string }): Reference {
		this.row(id);
		this.checkRoom(id);
		const title = input.title.trim();
		const problems: string[] = [];
		if (!title) problems.push("The note needs a title");
		if (!input.text.trim()) problems.push("The note is empty");
		if (input.text.length > MAX_NOTE_CHARS) problems.push(`The note is longer than ${MAX_NOTE_CHARS} characters`);
		if (problems.length) throw new ValidationError(problems);
		return this.storeNote(id, title, input.text.trim());
	}

	/** Writes a note's file ("# <title>\n\n<text>\n": the text is kept as given) and its row. */
	private storeNote(id: string, title: string, text: string): Reference {
		const body = `# ${title}\n\n${text}\n`;
		const name = this.writeReference(id, `${slugify(title, 60, "note")}.md`, body);
		return this.insertReference(id, { kind: "note", name: title, path: `references/${name}`, url: null, size: Buffer.byteLength(body), mime_type: "text/markdown" });
	}

	addLink(id: string, input: { url: string; title?: string }): Reference {
		this.row(id);
		this.checkRoom(id);
		let url: URL;
		try {
			url = new URL(input.url.trim());
		} catch {
			return refuse("The link is not a valid URL");
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") refuse("Only http and https links can be added");
		return this.insertReference(id, { kind: "link", name: input.title?.trim() || url.href, path: null, url: url.href, size: null, mime_type: null });
	}

	removeReference(id: string, referenceId: number): void {
		const r = this.db.query("SELECT * FROM refs WHERE id = ? AND workspace_id = ?").get(referenceId, id) as RefRow | null;
		if (!r) refuse(`There is no reference ${referenceId} in this workspace`);
		const ref = r as RefRow;
		this.db.query("DELETE FROM refs WHERE id = ?").run(referenceId);
		if (ref.path) {
			const file = join(this.dirOf(id), "references", basename(ref.path));
			rmSync(file, { force: true });
		}
		this.touch(id);
		this.logReference(id, "removed", ref);
		this.emit(id);
	}

	// --- changes to a course in progress ---

	/** Records a change made outside the tutor's chat. A course in setup has no tutor conversation to tell. */
	private logChange(id: string, text: string): void {
		if (this.row(id).phase === "setup") return;
		this.db.query("INSERT INTO course_changes (workspace_id, text, created_at) VALUES (?, ?, ?)").run(id, text, this.now());
	}

	private logReference(id: string, what: "added" | "removed", r: Pick<RefRow, "kind" | "name" | "path" | "url">): void {
		const where = r.kind === "link" ? untrusted(r.url ?? "", 2000) : untrusted(r.path ?? "");
		this.logChange(id, `The learner ${what} the ${r.kind} reference ${untrusted(r.name)} (${where}).`);
	}

	courseChanges(id: string, after: number): CourseChange[] {
		return this.db.query("SELECT id, text FROM course_changes WHERE workspace_id = ? AND id > ? ORDER BY id").all(id, after) as CourseChange[];
	}

	seenCourseChange(claudeSessionId: string): number | undefined {
		const r = this.db.query("SELECT change_id FROM course_changes_seen WHERE session_id = ?").get(claudeSessionId) as { change_id: number } | null;
		return r?.change_id;
	}

	setSeenCourseChange(claudeSessionId: string, changeId: number): void {
		this.db.query("INSERT INTO course_changes_seen (session_id, change_id) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET change_id = excluded.change_id").run(claudeSessionId, changeId);
	}

	// --- phases ---

	private setPhaseRow(id: string, phase: Phase, by: "learner" | "tutor"): void {
		const at = this.now();
		this.db.query("UPDATE workspaces SET phase = ? WHERE id = ?").run(phase, id);
		this.db.query("INSERT INTO phase_history (workspace_id, phase, by, at) VALUES (?, ?, ?, ?)").run(id, phase, by, at);
		this.touch(id, at);
	}

	private examWidgets(id: string, purpose: string): Widget[] {
		return this.listWidgets(id).filter((w) => w.payload.kind === "exam" && w.payload.purpose === purpose);
	}

	setPhase(id: string, phase: Phase, by: "learner" | "tutor"): void {
		const from = this.row(id).phase as Phase;
		if (!PHASES.includes(phase)) refuse(`"${phase}" is not a phase`);
		if (by === "learner") {
			if (!(from === "setup" && phase === "placement")) refuse(`The learner can only move a workspace from setup to placement, not from ${from} to ${phase}`);
		} else {
			const map = this.skillMap(id);
			const key = `${from}->${phase}`;
			if (key === "placement->learning") {
				if (!map) refuse("Save the skill map before moving from placement to learning");
				if (!this.examWidgets(id, "placement").some((w) => w.status === "graded")) refuse("Grade the placement exam before moving from placement to learning");
			} else if (key === "learning->final") {
				if (!map || !map.subskills.every((s) => s.level >= this.target(id))) refuse("The final phase starts when every subskill has reached the target level; show a final exam once it has");
			} else if (key === "final->learning") {
				// a failed final exam: back to teaching
			} else if (key === "complete->learning") {
				// the learner asked to keep working on gaps after completing; completing again needs a new passed final exam
			} else if (key === "final->complete") {
				const finals = this.examWidgets(id, "final");
				const latest = finals[finals.length - 1];
				if (!latest || latest.status !== "graded") refuse("Grade the latest final exam before completing the course");
			} else {
				refuse(`The tutor cannot move a workspace from ${from} to ${phase}`);
			}
		}
		this.db.transaction(() => {
			// Back from final: a final exam still open is abandoned, so it no longer holds closed-book mode or takes answers.
			if (from === "final" && phase === "learning") this.db.query("UPDATE widgets SET status = 'superseded' WHERE workspace_id = ? AND status = 'open'").run(id);
			this.setPhaseRow(id, phase, by);
		})();
		this.emit(id);
	}

	private target(id: string): Level {
		return this.row(id).target as Level;
	}

	// --- skill map ---

	skillMap(id: string): SkillMap | undefined {
		const m = this.db.query("SELECT * FROM skill_maps WHERE workspace_id = ?").get(id) as { topic: string; focus: string | null; updated_at: string } | null;
		if (!m) return undefined;
		const subs = this.db.query("SELECT * FROM subskills WHERE workspace_id = ? ORDER BY position").all(id) as SubRow[];
		return { topic: m.topic, subskills: subs.map(subskillOf), ...(m.focus ? { focus: m.focus } : {}), updatedAt: m.updated_at };
	}

	saveSkillMap(id: string, input: { topic: string; technical?: boolean; subskills: { id: string; name: string; description: string; branch?: string }[] }): SkillMap {
		const phase = this.row(id).phase;
		const problems: string[] = [];
		if (!["placement", "learning", "final"].includes(phase)) problems.push(`The skill map can be saved in the placement, learning and final phases, not in ${phase}`);
		if (!input.topic.trim()) problems.push("The skill map needs a topic");
		problems.push(...subskillProblems("skill map", input.subskills));
		if (problems.length) throw new ValidationError(problems);
		return this.storeSkillMap(id, input);
	}

	/** Writes an already validated skill map (any phase). */
	private storeSkillMap(id: string, input: { topic: string; technical?: boolean; subskills: { id: string; name: string; description: string; branch?: string }[] }): SkillMap {
		const subs = input.subskills;
		const seen = new Set(subs.map((s) => s.id));
		const at = this.now();
		this.db.transaction(() => {
			const old = new Map((this.db.query("SELECT * FROM subskills WHERE workspace_id = ?").all(id) as SubRow[]).map((s) => [s.id, s]));
			const prev = this.db.query("SELECT focus FROM skill_maps WHERE workspace_id = ?").get(id) as { focus: string | null } | null;
			const focus = prev?.focus && seen.has(prev.focus) ? prev.focus : null;
			this.db.query("DELETE FROM subskills WHERE workspace_id = ?").run(id);
			subs.forEach((s, i) => {
				const o = old.get(s.id);
				this.db
					.query("INSERT INTO subskills (workspace_id, id, position, name, description, branch, level, level_changed_at, level_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
					.run(id, s.id, i, s.name.trim(), s.description.trim(), s.branch?.trim() || null, o?.level ?? 0, o?.level_changed_at ?? null, o?.level_reason ?? null);
			});
			this.db
				.query("INSERT INTO skill_maps (workspace_id, topic, focus, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id) DO UPDATE SET topic = excluded.topic, focus = excluded.focus, updated_at = excluded.updated_at")
				.run(id, input.topic.trim(), focus, at);
			if (input.technical !== undefined) this.db.query("UPDATE workspaces SET technical = ? WHERE id = ?").run(input.technical ? 1 : 0, id);
			this.touch(id, at);
		})();
		this.emit(id);
		return this.skillMap(id) as SkillMap;
	}

	// --- course plans ---

	private sessionId(sessionId: string): string {
		if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) refuse("That is not a valid session id");
		return sessionId;
	}

	private planRow(sessionId: string): PlanRow | undefined {
		return (this.db.query("SELECT * FROM plans WHERE session_id = ?").get(this.sessionId(sessionId)) as PlanRow | null) ?? undefined;
	}

	/** The course's content in a plan's terms. */
	private courseContent(ws: WorkspaceSummary): Pick<CoursePlan, "name" | "goal" | "target" | "topic" | "technical" | "subskills"> {
		const map = this.skillMap(ws.id);
		return { name: ws.name, goal: ws.goal, target: ws.target, topic: map?.topic ?? ws.name, technical: ws.technical, subskills: map?.subskills.map(plannedOf) ?? [] };
	}

	/** With nothing proposed, a linked chat's plan is the course as it is now, not as it was last saved. */
	plan(sessionId: string): CoursePlan | undefined {
		const r = this.planRow(sessionId);
		if (!r) return undefined;
		const saved = planOf(r);
		if (!saved.workspaceId || hasProposal(saved)) return saved;
		const ws = this.workspace(saved.workspaceId);
		return ws ? { ...saved, ...this.courseContent(ws) } : saved;
	}

	savePlan(sessionId: string, input: { name: string; goal: string; target: TargetLevel; topic: string; technical: boolean; subskills: PlannedSubskill[]; notes?: string }, owner?: string): CoursePlan {
		this.sessionId(sessionId);
		const prev = this.planRow(sessionId);
		const problems: string[] = [];
		const name = (input.name ?? "").trim();
		if (!name || name.length > 100) problems.push("The plan needs a name of 1 to 100 characters");
		const goal = (input.goal ?? "").trim();
		if (goal.length > 4000) problems.push("The goal may be at most 4000 characters");
		if (input.target !== 4 && input.target !== 5) problems.push("The target level is 4 (independent) or 5 (full mastery)");
		const topic = (input.topic ?? "").trim();
		if (!topic) problems.push("The plan needs a topic");
		const notes = input.notes?.trim() ?? "";
		if (notes.length > MAX_PLAN_NOTES_CHARS) problems.push(`The notes may be at most ${MAX_PLAN_NOTES_CHARS} characters`);
		const subs = Array.isArray(input.subskills) ? input.subskills : [];
		problems.push(...subskillProblems("plan", subs));
		if (problems.length) throw new ValidationError(problems);
		const clean = subs.map((s) => ({ id: s.id, name: s.name.trim(), description: s.description.trim(), ...(s.branch?.trim() ? { branch: s.branch.trim() } : {}) }));
		const revision = (prev?.revision ?? 0) + 1;
		// What the proposal was made against: updateFromPlan refuses it once the map has changed under it.
		const baseMapAt = prev?.workspace_id ? (this.skillMap(prev.workspace_id)?.updatedAt ?? null) : null;
		this.db
			.query(
				"INSERT INTO plans (session_id, name, goal, target, topic, technical, subskills, notes, revision, workspace_id, updated_at, owner, base_map_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET name = excluded.name, goal = excluded.goal, target = excluded.target, topic = excluded.topic, technical = excluded.technical, subskills = excluded.subskills, notes = excluded.notes, revision = excluded.revision, updated_at = excluded.updated_at, owner = COALESCE(plans.owner, excluded.owner), base_map_at = excluded.base_map_at",
			)
			.run(sessionId, name, goal, input.target, topic, input.technical ? 1 : 0, JSON.stringify(clean), notes || null, revision, this.now(), owner ?? null, baseMapAt);
		this.emitPlan(sessionId);
		return this.plan(sessionId) as CoursePlan;
	}

	draftDir(sessionId: string): string {
		return join(this.home, "drafts", this.sessionId(sessionId));
	}

	listDraftFiles(sessionId: string): DraftFile[] {
		const dir = this.draftDir(sessionId);
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return [];
		}
		const files: DraftFile[] = [];
		for (const name of names) {
			try {
				const st = statSync(join(dir, name));
				if (st.isFile()) files.push({ name, path: join(dir, name), size: st.size, addedAt: st.mtime.toISOString() });
			} catch {
				// vanished while listing
			}
		}
		return files.toSorted((a, b) => a.addedAt.localeCompare(b.addedAt) || a.name.localeCompare(b.name));
	}

	/** The most files that may be attached: the course's references take their share once it exists. */
	private draftRoom(sessionId: string): number {
		const wid = this.planRow(sessionId)?.workspace_id;
		return MAX_REFERENCES - (wid ? this.listReferences(wid).length : 0);
	}

	private draftsFull(sessionId: string): string {
		return this.planRow(sessionId)?.workspace_id
			? `A course holds at most ${MAX_REFERENCES} references, its own and the attached files together; remove one first`
			: `At most ${MAX_REFERENCES} files can be attached; remove one first`;
	}

	/** `owner`: the lobby chat's user, so the change reaches them before any plan (which records the owner) is saved. */
	addDraftFile(sessionId: string, input: { name: string; data: Uint8Array }, owner?: string): DraftFile {
		const dir = this.draftDir(sessionId);
		if (this.listDraftFiles(sessionId).length >= this.draftRoom(sessionId)) refuse(this.draftsFull(sessionId));
		if (!input.data.byteLength) refuse("The file is empty");
		if (input.data.byteLength > this.maxReferenceBytes) refuse(`The file is larger than the ${Math.round(this.maxReferenceBytes / 1024 / 1024)} MB limit`);
		mkdirSync(dir, { recursive: true });
		const wanted = sanitizeFileName(input.name);
		let name = wanted;
		for (let n = 2; existsSync(join(dir, name)); n++) name = numbered(wanted, n);
		writeFileSync(join(dir, name), input.data);
		this.emitPlan(sessionId, owner);
		return this.listDraftFiles(sessionId).find((f) => f.name === name) as DraftFile;
	}

	removeDraftFile(sessionId: string, name: string, owner?: string): void {
		const dir = this.draftDir(sessionId);
		if (!name || name !== basename(name) || name === "." || name === ".." || !existsSync(join(dir, name))) refuse(`There is no attached file "${name}"`);
		rmSync(join(dir, name), { force: true });
		this.db.query("DELETE FROM chat_files WHERE session_id = ? AND name = ?").run(sessionId, name);
		this.emitPlan(sessionId, owner);
	}

	addChatFile(sessionId: string, input: { name: string; path: string }, owner?: string): void {
		this.sessionId(sessionId);
		const row = this.db.query("SELECT error FROM chat_files WHERE session_id = ? AND path = ?").get(sessionId, input.path) as { error: string | null } | null;
		// an edited or resent message lists the same paths, and its draft may have moved on since
		if (row && row.error === null) return;
		let name: string | null = null;
		let error: string | null = null;
		// subscribers hear of it once the row is there
		this.quiet++;
		try {
			name = this.addDraftFile(sessionId, { name: input.name, data: readFileSync(input.path) }, owner).name;
		} catch (e) {
			error = e instanceof ValidationError ? e.message : `The file could not be attached: ${(e as Error).message}`;
		} finally {
			this.quiet--;
		}
		this.db.query("INSERT OR REPLACE INTO chat_files (session_id, path, name, error) VALUES (?, ?, ?, ?)").run(sessionId, input.path, name, error);
		this.emitPlan(sessionId, owner);
	}

	chatFiles(sessionId: string): ChatFile[] {
		const rows = this.db.query("SELECT path, name, error FROM chat_files WHERE session_id = ? ORDER BY rowid").all(this.sessionId(sessionId)) as { path: string; name: string | null; error: string | null }[];
		return rows.map(({ path, name, error }) => {
			if (error !== null) return { path, status: "failed", error };
			return name !== null ? { path, status: "attached", name } : { path, status: "consumed" };
		});
	}

	/** Draft `name` (all of them without one) is used up: its sent files stay recorded, but no longer name it, as a later
	 *  file may get the same name. */
	private draftConsumed(sessionId: string, name?: string): void {
		this.db.query("UPDATE chat_files SET name = NULL WHERE session_id = ?1 AND (?2 IS NULL OR name = ?2)").run(sessionId, name ?? null);
	}

	/** Replaces an attached .zip with the files in it: all of them, or (on any failure) none, keeping the archive. */
	async extractDraftArchive(sessionId: string, name: string, owner?: string): Promise<DraftFile[]> {
		const archive = join(this.draftDir(sessionId), name);
		// the files that may take the archive's place; refuses when it can no longer be extracted
		const room = () => {
			// gone too when a course was created or updated from this chat meanwhile: its files moved there
			const files = this.listDraftFiles(sessionId);
			if (!files.some((f) => f.name === name)) refuse(`There is no attached file "${name}"`);
			return Math.max(0, this.draftRoom(sessionId) - (files.length - 1));
		};
		return this.extractArchive(sessionId, { name, path: archive, room, replaced: true }, owner);
	}

	async extractReferenceArchive(sessionId: string, referenceId: number, owner?: string): Promise<DraftFile[]> {
		const find = () => {
			const id = this.planRow(sessionId)?.workspace_id;
			const ref = id ? this.listReferences(id).find((r) => r.id === referenceId && r.kind === "file") : undefined;
			if (!id || !ref?.path) return refuse(`There is no file reference ${referenceId} in this chat's course`);
			return { name: ref.name, path: join(this.dirOf(id), ref.path) };
		};
		const { name, path } = find();
		// the reference stays, so the files come on top of it and of the drafts
		const room = () => {
			find();
			return Math.max(0, this.draftRoom(sessionId) - this.listDraftFiles(sessionId).length);
		};
		return this.extractArchive(sessionId, { name, path, room, replaced: false }, owner);
	}

	/** Puts the files of the .zip at `path` among the draft files, all or none. `room`: how many may be added, throwing
	 *  when the archive can no longer be extracted. `replaced`: the archive is a draft file, removed for them. */
	private async extractArchive(sessionId: string, { name, path: archive, room, replaced }: { name: string; path: string; room: () => number; replaced: boolean }, owner?: string): Promise<DraftFile[]> {
		const dir = this.draftDir(sessionId);
		const maxFiles = room();
		if (!/\.zip$/i.test(name)) refuse(`"${name}" is not a .zip archive`);
		const { ino } = statSync(archive);
		mkdirSync(dirname(dir), { recursive: true });
		// "." is not allowed in a session id, so this is no chat's folder
		const staging = mkdtempSync(join(dirname(dir), ".unzip-"));
		const added: string[] = [];
		try {
			const names: string[] = [];
			for await (const file of unzip(await readFile(archive), { maxFiles, maxFileBytes: this.maxReferenceBytes, maxTotalBytes: MAX_ARCHIVE_BYTES })) {
				await writeFile(join(staging, String(names.length)), file.data);
				names.push(sanitizeFileName(file.name));
			}
			// another call or a course creation may have run meanwhile
			if (names.length > room()) refuse(this.draftsFull(sessionId));
			if (statSync(archive).ino !== ino) refuse(`"${name}" changed while it was being extracted; try again`);
			mkdirSync(dir, { recursive: true });
			const start = Date.now();
			for (const [i, wanted] of names.entries()) {
				let target = wanted;
				for (let n = 2; existsSync(join(dir, target)); n++) target = numbered(wanted, n);
				const staged = join(staging, String(i));
				// listDraftFiles goes by time, so this keeps the archive's order
				const at = new Date(start + 2 * i);
				utimesSync(staged, at, at);
				renameSync(staged, join(dir, target));
				added.push(target);
			}
			if (replaced) {
				rmSync(archive);
				this.draftConsumed(sessionId, name);
			}
		} catch (e) {
			for (const f of added) rmSync(join(dir, f), { force: true });
			if (e instanceof UnzipError) return refuse(e.message);
			throw e;
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
		this.emitPlan(sessionId, owner);
		const files = new Map(this.listDraftFiles(sessionId).map((f) => [f.name, f]));
		return added.map((f) => files.get(f) as DraftFile);
	}

	planSnapshot(sessionId: string): PlanSnapshot {
		const plan = this.plan(sessionId);
		const files = this.listDraftFiles(sessionId);
		if (!plan) return { sessionId, files };
		return plan.workspaceId === undefined ? { sessionId, plan, files } : { sessionId, plan, files, course: this.planCourse(plan.workspaceId) };
	}

	private planCourse(id: string): PlanCourse {
		const ws = this.summaryOf(this.row(id));
		const map = this.skillMap(id);
		return {
			id,
			name: ws.name,
			goal: ws.goal,
			target: ws.target,
			phase: ws.phase,
			technical: ws.technical,
			...(map ? { topic: map.topic } : {}),
			subskills: map?.subskills.map((s) => ({ ...plannedOf(s), level: s.level })) ?? [],
			referenceCount: ws.referenceCount,
		};
	}

	/** Creates a workspace and runs `fill` on it without broadcasting. When anything fails the workspace row and its folder
	 *  are removed and the error is rethrown, so nothing is left half-made. The caller emits once afterwards. */
	private buildWorkspace(input: { name: string; goal?: string; target?: Level; owner?: string }, fill: (ws: WorkspaceSummary) => void): WorkspaceSummary {
		let ws: WorkspaceSummary;
		this.quiet++;
		try {
			ws = this.createWorkspace(input);
			try {
				fill(ws);
			} catch (e) {
				const dir = this.dirOf(ws.id); // before the row goes: the folder depends on the owner
				this.db.query("DELETE FROM workspaces WHERE id = ?").run(ws.id);
				rmSync(dir, { recursive: true, force: true });
				throw e;
			}
		} finally {
			this.quiet--;
		}
		return ws;
	}

	deleteWorkspace(id: string, owner?: string): void {
		const ws = this.workspace(id);
		// Someone else's workspace is reported like a missing one, so ids can't be probed.
		if (!ws || (owner !== undefined && ws.owner !== owner)) return refuse(`There is no workspace "${id}"`);
		const dir = this.dirOf(id); // before the row goes: the folder depends on the owner
		let cleared: string[] = [];
		this.db.transaction(() => {
			const rows = this.db.query("SELECT * FROM plans WHERE workspace_id = ?").all(id) as PlanRow[];
			cleared = rows.map((r) => r.session_id);
			// The chat goes back to planning: what it shows afterwards is the course's last content, not an outdated plan.
			const c = this.courseContent(ws);
			for (const r of rows) {
				if (r.applied_revision !== r.revision) continue;
				this.db.query("UPDATE plans SET name = ?, goal = ?, target = ?, topic = ?, technical = ?, subskills = ? WHERE session_id = ?").run(c.name, c.goal, c.target, c.topic, c.technical ? 1 : 0, JSON.stringify(c.subskills), r.session_id);
			}
			this.db.query("UPDATE plans SET workspace_id = NULL, applied_revision = NULL, base_map_at = NULL WHERE workspace_id = ?").run(id);
			this.db.query("DELETE FROM workspaces WHERE id = ?").run(id);
		})();
		rmSync(dir, { recursive: true, force: true });
		this.emit(id, ws.owner);
		for (const sessionId of cleared) this.emitPlan(sessionId);
	}

	/**
	 * A workspace's content, to copy it into another with importWorkspace: name, goal, target, the skill map's topic,
	 * `technical` and subskills (without levels or progress), and the references in order, with each file's bytes and
	 * type, each note's title and exact text, and each link's URL and title. Throws for an unknown workspace.
	 * A workspace without a skill map yet exports without `skillMap`.
	 */
	exportWorkspace(id: string): WorkspaceContent {
		const ws = this.workspace(id);
		if (!ws) return refuse(`There is no workspace "${id}"`);
		const map = this.skillMap(id);
		const references = this.listReferences(id).map((r): WorkspaceContentReference => {
			if (r.kind === "link") return { kind: "link", url: r.url ?? "", ...(r.name !== r.url ? { title: r.name } : {}) };
			const raw = readFileSync(join(this.dirOf(id), r.path ?? ""));
			if (r.kind === "file") return { kind: "file", name: r.name, ...(r.mimeType ? { mimeType: r.mimeType } : {}), data: new Uint8Array(raw) };
			// "# <title>\n\n<text>\n": take the header and the final newline off, leaving the text as it was given
			let text = raw.toString("utf8");
			const head = `# ${r.name}\n\n`;
			if (text.startsWith(head)) text = text.slice(head.length);
			if (text.endsWith("\n")) text = text.slice(0, -1);
			return { kind: "note", title: r.name, text };
		});
		return {
			name: ws.name,
			goal: ws.goal,
			target: ws.target,
			...(map
				? { skillMap: { topic: map.topic, technical: ws.technical, subskills: map.subskills.map((s) => ({ id: s.id, name: s.name, description: s.description, ...(s.branch ? { branch: s.branch } : {}) })) } }
				: {}),
			references,
		};
	}

	/**
	 * Builds a new workspace (phase setup, no plan) for `owner` from content that exportWorkspace made, all or nothing:
	 * everything is validated first (throwing a ValidationError with every problem), and when a step still fails the
	 * workspace and its folder are removed. Notes keep their text exactly (an empty or blank note is refused). One
	 * change is broadcast at the end.
	 */
	importWorkspace(content: WorkspaceContent, owner?: string): WorkspaceSummary {
		const name = (content.name ?? "").trim();
		const problems = workspaceProblems(name, content.target ?? DEFAULT_TARGET);
		const map = content.skillMap;
		if (map) {
			if (!map.topic?.trim()) problems.push("The skill map needs a topic");
			problems.push(...subskillProblems("skill map", map.subskills ?? []));
		}
		const refs = content.references ?? [];
		if (refs.length > MAX_REFERENCES) problems.push(`A workspace holds at most ${MAX_REFERENCES} references, not ${refs.length}`);
		refs.forEach((r, i) => {
			const at = `Reference ${i + 1}`;
			if (r.kind === "file") {
				if (!(r.data instanceof Uint8Array) || !r.data.byteLength) problems.push(`${at} (file) is empty`);
				else if (r.data.byteLength > this.maxReferenceBytes) problems.push(`${at} (file) is larger than the ${Math.round(this.maxReferenceBytes / 1024 / 1024)} MB limit`);
				if (!r.name?.trim()) problems.push(`${at} (file) needs a name`);
			} else if (r.kind === "note") {
				if (!r.title?.trim()) problems.push(`${at} (note) needs a title`);
				if (!r.text?.trim()) problems.push(`${at} (note) is empty`);
				else if (r.text.length > MAX_NOTE_CHARS) problems.push(`${at} (note) is longer than ${MAX_NOTE_CHARS} characters`);
			} else if (r.kind === "link") {
				try {
					const u = new URL((r.url ?? "").trim());
					if (u.protocol !== "http:" && u.protocol !== "https:") problems.push(`${at} (link) must be an http or https URL`);
				} catch {
					problems.push(`${at} (link) is not a valid URL`);
				}
			} else problems.push(`${at} has an unknown kind`);
		});
		if (problems.length) throw new ValidationError(problems);
		const ws = this.buildWorkspace({ name, goal: content.goal, target: content.target, ...(owner !== undefined ? { owner } : {}) }, (w) => {
			if (map) this.storeSkillMap(w.id, map);
			for (const r of refs) {
				if (r.kind === "file") this.addFile(w.id, r);
				else if (r.kind === "note") this.storeNote(w.id, r.title.trim(), r.text);
				else this.addLink(w.id, r);
			}
		});
		this.emit(ws.id);
		return this.workspace(ws.id) as WorkspaceSummary;
	}

	createFromPlan(sessionId: string): WorkspaceSummary {
		const plan = this.plan(sessionId);
		if (!plan) return refuse("There is no plan in this chat yet; ask the Planner to draft one first");
		if (plan.workspaceId) refuse(`The course was already created from this plan (${plan.workspaceId})`);
		if (!plan.subskills.length) refuse("The plan has no subskills yet; ask the Planner to draft them first");
		const files = this.listDraftFiles(sessionId);
		const ws = this.buildWorkspace({ name: plan.name, goal: plan.goal, target: plan.target, ...(plan.owner !== undefined ? { owner: plan.owner } : {}) }, (w) => {
			this.storeSkillMap(w.id, { topic: plan.topic, technical: plan.technical, subskills: plan.subskills });
			for (const f of files) this.addFile(w.id, { name: f.name, data: new Uint8Array(readFileSync(f.path)) });
			this.db.query("UPDATE plans SET workspace_id = ?, applied_revision = revision, base_map_at = NULL WHERE session_id = ?").run(w.id, sessionId);
		});
		rmSync(this.draftDir(sessionId), { recursive: true, force: true });
		this.draftConsumed(sessionId);
		this.emit(ws.id);
		this.emitPlan(sessionId);
		return this.workspace(ws.id) as WorkspaceSummary;
	}

	updateFromPlan(sessionId: string): WorkspaceSummary {
		const row = this.planRow(sessionId);
		if (!row?.workspace_id) return refuse("This chat has no course yet; create the course first");
		const id = row.workspace_id;
		const ws = this.workspace(id);
		if (!ws) return refuse(`There is no workspace "${id}"`);
		const plan = planOf(row);
		const pending = hasProposal(plan);
		const changes = planChanges(this.planCourse(id), plan);
		const files = this.listDraftFiles(sessionId);
		if (!pending && !files.length) refuse("There is nothing to apply: ask the Planner for a revision or attach a file first");
		if (pending) {
			if ((this.skillMap(id)?.updatedAt ?? null) !== row.base_map_at) refuse("The course's skill map changed since this revision was made; ask the Planner to revise it again");
			if (ws.phase === "final") refuse("The final exam is out; finish it first, then apply the revision");
			const dropped = new Set(changes.dropped.map((s) => s.id));
			const tested = new Set<string>();
			for (const w of this.listWidgets(id)) {
				if (w.status !== "open" && w.status !== "submitted") continue;
				for (const subs of subskillsByQuestion(w.payload).values()) for (const s of subs) if (dropped.has(s)) tested.add(s);
			}
			if (tested.size) refuse(`A question that is still open or waiting to be graded tests ${[...tested].join(", ")}, which the revision drops; finish it first`);
		}
		if (files.length && this.listReferences(id).length + files.length > MAX_REFERENCES) refuse(`A workspace holds at most ${MAX_REFERENCES} references; remove some first`);

		const references = join(this.dirOf(id), "references");
		mkdirSync(references, { recursive: true });
		const before = new Set(readdirSync(references));
		this.quiet++;
		try {
			this.db.transaction(() => {
				if (pending) {
					this.db.query("UPDATE workspaces SET name = ?, goal = ?, target = ? WHERE id = ?").run(plan.name, plan.goal, plan.target, id);
					const stored = this.storeSkillMap(id, { topic: plan.topic, technical: plan.technical, subskills: plan.subskills });
					const reopened = ws.phase === "complete" && stored.subskills.some((s) => s.level < plan.target);
					if (reopened) this.setPhaseRow(id, "learning", "learner");
					const summary = revisionSummary(plan, changes, reopened);
					if (summary) this.logChange(id, summary);
					this.db.query("UPDATE plans SET applied_revision = revision, base_map_at = NULL WHERE session_id = ?").run(sessionId);
				}
				for (const f of files) this.addFile(id, { name: f.name, data: new Uint8Array(readFileSync(f.path)) });
			})();
		} catch (e) {
			// The rows are rolled back; the files written for them are not.
			for (const name of readdirSync(references)) if (!before.has(name)) rmSync(join(references, name), { force: true });
			throw e;
		} finally {
			this.quiet--;
		}
		rmSync(this.draftDir(sessionId), { recursive: true, force: true });
		this.draftConsumed(sessionId);
		this.emit(id);
		this.emitPlan(sessionId);
		return this.workspace(id) as WorkspaceSummary;
	}

	linkPlanner(sessionId: string, id: string): LinkedCoursePlan {
		if (this.planRow(sessionId)) refuse("This chat already has a plan");
		const ws = this.workspace(id);
		if (!ws) return refuse(`There is no workspace "${id}"`);
		const c = this.courseContent(ws);
		this.db
			.query("INSERT INTO plans (session_id, name, goal, target, topic, technical, subskills, revision, applied_revision, workspace_id, updated_at, owner) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)")
			.run(sessionId, c.name, c.goal, c.target, c.topic, c.technical ? 1 : 0, JSON.stringify(c.subskills), id, this.now(), ws.owner ?? null);
		this.emitPlan(sessionId);
		return this.plan(sessionId) as LinkedCoursePlan;
	}

	plannersOf(id: string): string[] {
		return (this.db.query("SELECT session_id FROM plans WHERE workspace_id = ? ORDER BY updated_at DESC, rowid DESC").all(id) as { session_id: string }[]).map((r) => r.session_id);
	}

	setFocus(id: string, subskillId: string | undefined): void {
		const map = this.skillMap(id);
		if (subskillId !== undefined) {
			if (!map) refuse("There is no skill map yet");
			if (!map?.subskills.some((s) => s.id === subskillId)) refuse(`There is no subskill "${subskillId}" in the skill map`);
		} else if (!map) return;
		this.db.query("UPDATE skill_maps SET focus = ? WHERE workspace_id = ?").run(subskillId ?? null, id);
		this.touch(id);
		this.emit(id);
	}

	evidenceFor(id: string, subskillId: string): LevelEvidenceReport | undefined {
		const sub = this.skillMap(id)?.subskills.find((s) => s.id === subskillId);
		if (!sub) return undefined;
		const e = levelEvidence(sub, this.attempts(id, { subskillId, limit: 100_000 }));
		return { ...e, missing: missingForRaise(sub, e) };
	}

	setLevel(id: string, subskillId: string, level: Level, reason: string): Subskill {
		const phase = this.row(id).phase as Phase;
		const map = this.skillMap(id);
		const sub = map?.subskills.find((s) => s.id === subskillId);
		if (!sub) return refuse(`There is no subskill "${subskillId}" in the skill map`);
		if (!LEVELS.includes(level)) refuse("The level must be an integer from 0 to 5");
		if (!reason.trim()) refuse("A level change needs a reason: what the learner showed");
		if (level === sub.level) refuse(`${subskillId} is already at level ${level}`);
		if (phase === "setup") refuse("Levels cannot be set before the placement phase");
		else if (phase === "placement") {
			if (!this.examWidgets(id, "placement").some((w) => w.status === "graded")) refuse("Grade the placement exam before setting starting levels");
			if (level > 4) refuse("Level 5 is never given at placement; it has to be earned with edge-case and teach-back checks while learning");
		} else if (level > sub.level) {
			const e = levelEvidence(sub, this.attempts(id, { subskillId, limit: 100_000 }));
			if (level !== sub.level + 1) refuse(`A level rises one step at a time: ${subskillId} is at ${sub.level}, so the next level is ${sub.level + 1}, not ${level}`);
			if (missingForRaise(sub, e).length) refuse(raiseRefusal(sub, level, e));
		}
		const at = this.now();
		this.db.query("UPDATE subskills SET level = ?, level_changed_at = ?, level_reason = ? WHERE workspace_id = ? AND id = ?").run(level, at, reason.trim(), id, subskillId);
		this.touch(id, at);
		this.emit(id);
		return subskillOf(this.db.query("SELECT * FROM subskills WHERE workspace_id = ? AND id = ?").get(id, subskillId) as SubRow);
	}

	// --- widgets ---

	/** The refusal reasons for showing `payload` now (empty when fine). Shared by every show_* tool and the store. */
	private payloadProblems(id: string, payload: WidgetPayload): string[] {
		const phase = this.row(id).phase as Phase;
		const map = this.skillMap(id);
		const ids = new Set(map?.subskills.map((s) => s.id));
		const problems: string[] = [];
		const questions: QuestionSpec[] = payload.kind === "exam" ? payload.questions : payload.kind === "question" ? [payload.question] : [];
		const testsOf = (q: { subskillIds: string[] }, label: string) => {
			if (!q.subskillIds?.length) problems.push(`${label} must name at least one subskill it tests`);
			for (const s of q.subskillIds ?? []) if (!ids.has(s)) problems.push(`${label} names the unknown subskill "${s}"`);
		};
		const seen = new Set<string>();
		for (const q of questions) {
			const label = `Question "${q.id}"`;
			if (!q.id?.trim()) problems.push("Every question needs an id");
			else if (seen.has(q.id)) problems.push(`Question id "${q.id}" is used twice`);
			seen.add(q.id);
			if (!q.prompt?.trim()) problems.push(`${label} needs a prompt`);
			if (!ANSWER_FORMATS.includes(q.format)) problems.push(`${label} has an unknown format "${q.format}"`);
			if (CHOICE_FORMATS.includes(q.format)) {
				const what = q.format === "match" ? "non-empty categories (its choices)" : "non-empty choices";
				if (!q.choices || q.choices.length < MIN_CHOICES || q.choices.length > MAX_CHOICES || q.choices.some((c) => !c?.trim())) problems.push(`${label} needs ${MIN_CHOICES} to ${MAX_CHOICES} ${what}`);
			} else if (q.choices?.length) problems.push(`${label} has choices but its format is ${q.format}; only multiple_choice, multi_select and match take choices`);
			if (ITEM_FORMATS.includes(q.format)) {
				if (!q.items || q.items.length < MIN_ITEMS || q.items.length > MAX_ITEMS || q.items.some((c) => !c?.trim())) problems.push(`${label} needs ${MIN_ITEMS} to ${MAX_ITEMS} non-empty items`);
				else if (q.format === "order" && new Set(q.items.map((c) => c.trim())).size !== q.items.length) problems.push(`${label} has two identical items, which the learner could not tell apart when ordering them`);
			} else if (q.items?.length) problems.push(`${label} has items but its format is ${q.format}; only ${ITEM_FORMATS.join(" and ")} take items`);
			if (q.difficulty !== undefined && !(Number.isInteger(q.difficulty) && q.difficulty >= 1 && q.difficulty <= 5)) problems.push(`${label} has a difficulty outside 1 to 5`);
			// An empty list means none (models often send [] for an optional array).
			if (q.suggestions !== undefined && (!Array.isArray(q.suggestions) || q.suggestions.length > 0)) {
				const why = suggestionsProblem(q, payload);
				if (why) problems.push(`${label} ${why}`);
			}
			if (q.parts !== undefined && (!Array.isArray(q.parts) || q.parts.length > 0)) {
				const why = partsProblem(q);
				if (why) problems.push(`${label} ${why}`);
			}
			testsOf(q, label);
		}
		if (payload.kind === "exam") {
			const p: ExamPayload = payload;
			if (!EXAM_PURPOSES.includes(p.purpose)) problems.push(`The exam purpose must be one of ${EXAM_PURPOSES.join(", ")}`);
			if (!p.title?.trim()) problems.push("The exam needs a title");
			const n = p.questions.length;
			const covered = new Set(p.questions.flatMap((q) => q.subskillIds ?? []));
			const uncovered = () => (map?.subskills ?? []).filter((s) => !covered.has(s.id)).map((s) => s.id);
			if (p.purpose === "placement") {
				if (phase !== "placement") problems.push(`A placement exam can only be shown in the placement phase, not in ${phase}`);
				if (!map) problems.push("Save the skill map before the placement exam");
				if (n < 3 || n > 15) problems.push(`A placement exam has 3 to 15 questions, not ${n}`);
				if (map && uncovered().length) problems.push(`Every subskill needs at least one placement question; not covered: ${uncovered().join(", ")}`);
			} else if (p.purpose === "checkpoint") {
				if (phase !== "learning") problems.push(`A checkpoint exam can only be shown in the learning phase, not in ${phase}${phase === "complete" ? REOPEN_HINT : ""}`);
				if (n < 2 || n > 10) problems.push(`A checkpoint exam has 2 to 10 questions, not ${n}`);
			} else if (p.purpose === "final") {
				if (phase !== "learning" && phase !== "final") problems.push(`A final exam can only be shown in the learning or final phase, not in ${phase}${phase === "complete" ? REOPEN_HINT : ""}`);
				const target = this.target(id);
				const below = (map?.subskills ?? []).filter((s) => s.level < target).map((s) => `${s.id} (${s.level})`);
				if (!map) problems.push("There is no skill map to examine");
				else if (below.length) problems.push(`A final exam needs every subskill at the target level ${target}; below it: ${below.join(", ")}`);
				if (n > 20) problems.push(`A final exam has at most 20 questions, not ${n}`);
				if (map && uncovered().length) problems.push(`Every subskill needs at least one final question; not covered: ${uncovered().join(", ")}`);
				if (!p.questions.some((q) => new Set(q.subskillIds).size >= 2)) problems.push("A final exam needs at least one integrative question that tests two or more subskills");
			}
		} else {
			if (phase !== "learning" && phase !== "final") problems.push(`Questions and exercises can only be shown in the learning or final phase, not in ${phase}${phase === "complete" ? REOPEN_HINT : ""}`);
			if (!CHECKS.includes(payload.check)) problems.push(`Unknown check "${payload.check}"`);
			else if (payload.check === "placement" || payload.check === "final") problems.push(`The check "${payload.check}" comes only from exams; use probe, recall, review, edge_case, teach_back or devils_advocate`);
			if (payload.kind === "exercise") {
				if (!payload.title?.trim()) problems.push("The exercise needs a title");
				if (!payload.task?.trim()) problems.push("The exercise needs a task");
				if (!EXERCISE_FORMATS.includes(payload.format)) problems.push(`The exercise format must be one of ${EXERCISE_FORMATS.join(", ")}`);
				else if (payload.format === "terminal") {
					if (!this.workspace(id)?.technical) problems.push("Terminal exercises are for technical preparation only: this workspace is not marked technical (set technical true with skill_map_save if the topic is hands-on with a shell)");
					if (payload.starter?.trim()) problems.push("A terminal exercise takes no starter; prepare any files in the scratch folder instead");
					if (payload.language?.trim()) problems.push("A terminal exercise takes no language");
					if (payload.environment !== undefined && !TERMINAL_ENVIRONMENTS.includes(payload.environment)) problems.push(`The terminal environment must be one of ${TERMINAL_ENVIRONMENTS.join(", ")}`);
					if (terminalEnvironment(payload) !== "vm" && (payload.setup !== undefined || payload.verify !== undefined)) problems.push("setup and verify are for vm terminal exercises only (environment vm)");
					if (payload.vmFeatures !== undefined) {
						if (terminalEnvironment(payload) !== "vm") problems.push("vmFeatures are for vm terminal exercises only (environment vm)");
						if (!Array.isArray(payload.vmFeatures) || payload.vmFeatures.some((f) => !VM_FEATURES.includes(f)) || new Set(payload.vmFeatures).size !== payload.vmFeatures.length) problems.push(`vmFeatures must list each of ${VM_FEATURES.join(", ")} at most once`);
					}
					if (payload.vmNodes !== undefined) {
						if (terminalEnvironment(payload) !== "vm") problems.push("vmNodes are for vm terminal exercises only (environment vm)");
						if (!Array.isArray(payload.vmNodes) || payload.vmNodes.length < VM_MIN_NODES || payload.vmNodes.length > VM_MAX_NODES || payload.vmNodes.some((n) => typeof n !== "string" || !VM_NODE_NAME.test(n)) || new Set(payload.vmNodes).size !== payload.vmNodes.length) problems.push(`vmNodes must list ${VM_MIN_NODES} to ${VM_MAX_NODES} unique node names`);
					}
					for (const [name, script] of [["setup", payload.setup], ["verify", payload.verify]] as const)
						if (script !== undefined && script.length > MAX_VM_SCRIPT_CHARS) problems.push(`The ${name} script is longer than ${MAX_VM_SCRIPT_CHARS} characters`);
				} else if (payload.environment !== undefined || payload.setup !== undefined || payload.verify !== undefined || payload.vmFeatures !== undefined || payload.vmNodes !== undefined) problems.push("environment, setup, verify, vmFeatures and vmNodes are for terminal exercises only");
				testsOf(payload, "The exercise");
			}
		}
		return problems;
	}

	showWidget(id: string, input: { payload: WidgetPayload; answerKey?: Record<string, string>; sessionId?: string; toolUseId?: string }): Widget {
		const problems = this.payloadProblems(id, input.payload);
		if (problems.length) throw new ValidationError(problems);
		const valid = new Set(questionIdsOf(input.payload));
		const key = Object.entries(input.answerKey ?? {}).filter(([k, v]) => valid.has(k) && v.trim());
		const at = this.now();
		let widgetId = 0;
		this.db.transaction(() => {
			this.db.query("UPDATE widgets SET status = 'superseded' WHERE workspace_id = ? AND status = 'open'").run(id);
			const res = this.db
				.query("INSERT INTO widgets (workspace_id, session_id, tool_use_id, payload, answer_key, status, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?)")
				.run(id, input.sessionId ?? null, input.toolUseId ?? null, JSON.stringify(input.payload), key.length ? JSON.stringify(Object.fromEntries(key)) : null, at);
			widgetId = Number(res.lastInsertRowid);
			if (input.payload.kind === "exam" && input.payload.purpose === "final" && this.row(id).phase === "learning") this.setPhaseRow(id, "final", "tutor");
			else this.touch(id, at);
		})();
		this.emit(id);
		return this.widget(id, widgetId) as Widget;
	}

	widget(id: string, widgetId: number): Widget | undefined {
		const r = this.db.query("SELECT * FROM widgets WHERE id = ? AND workspace_id = ?").get(widgetId, id) as WidgetRow | null;
		if (!r) return undefined;
		const w = widgetOf(r);
		if (isTerminalExercise(w.payload)) w.terminal = this.terminalLog(id, widgetId);
		return w;
	}

	answerKey(id: string, widgetId: number): Record<string, string> | undefined {
		const r = this.db.query("SELECT answer_key FROM widgets WHERE id = ? AND workspace_id = ?").get(widgetId, id) as { answer_key: string | null } | null;
		return r?.answer_key ? (JSON.parse(r.answer_key) as Record<string, string>) : undefined;
	}

	listWidgets(id: string, opts?: { status?: WidgetStatus }): Widget[] {
		const rows = opts?.status
			? (this.db.query("SELECT * FROM widgets WHERE workspace_id = ? AND status = ? ORDER BY id").all(id, opts.status) as WidgetRow[])
			: (this.db.query("SELECT * FROM widgets WHERE workspace_id = ? ORDER BY id").all(id) as WidgetRow[]);
		const widgets = rows.map(widgetOf);
		const terminals = widgets.filter((w) => isTerminalExercise(w.payload));
		if (terminals.length) {
			const logs = new Map<number, TerminalEntry[]>(terminals.map((w) => [w.id, []]));
			const entries = this.db.query("SELECT t.* FROM terminal_log t JOIN widgets w ON w.id = t.widget_id WHERE w.workspace_id = ? ORDER BY t.widget_id, t.seq").all(id) as TermRow[];
			for (const e of entries) logs.get(e.widget_id)?.push(termOf(e));
			for (const w of terminals) w.terminal = logs.get(w.id) ?? [];
		}
		return widgets;
	}

	terminalLog(id: string, widgetId: number): TerminalEntry[] {
		const rows = this.db.query("SELECT t.* FROM terminal_log t JOIN widgets w ON w.id = t.widget_id WHERE w.id = ? AND w.workspace_id = ? ORDER BY t.seq").all(widgetId, id) as TermRow[];
		return rows.map(termOf);
	}

	addTerminalEntry(id: string, widgetId: number, entry: Omit<TerminalEntry, "seq" | "ranAt">): TerminalEntry {
		const r = this.db.query("SELECT * FROM widgets WHERE id = ? AND workspace_id = ?").get(widgetId, id) as WidgetRow | null;
		if (!r) return refuse(`There is no widget ${widgetId} in this workspace`);
		const w = widgetOf(r);
		if (!isTerminalExercise(w.payload)) return refuse(`Widget ${widgetId} is not a terminal exercise`);
		if (w.status !== "open") return refuse(`Widget ${widgetId} is ${w.status}, not open, so it takes no more commands`);
		if (!entry.command.trim()) return refuse("The command is empty");
		if (entry.command.length > MAX_COMMAND_CHARS) return refuse(`The command is longer than ${MAX_COMMAND_CHARS} characters`);
		const { n } = this.db.query("SELECT COUNT(*) AS n FROM terminal_log WHERE widget_id = ?").get(widgetId) as { n: number };
		if (n >= MAX_TERMINAL_ENTRIES) return refuse(`This terminal exercise already has ${MAX_TERMINAL_ENTRIES} commands, the most it logs`);
		const cut = entry.output.length > MAX_TERMINAL_OUTPUT;
		const output = cut ? entry.output.slice(0, MAX_TERMINAL_OUTPUT) : entry.output;
		const at = this.now();
		const { m } = this.db.query("SELECT COALESCE(MAX(seq), 0) AS m FROM terminal_log WHERE widget_id = ?").get(widgetId) as { m: number };
		const seq = m + 1;
		this.db
			.query("INSERT INTO terminal_log (widget_id, seq, command, output, exit_code, cwd, timed_out, shell_exited, truncated, vm_restarted, node, duration_ms, ran_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
			.run(widgetId, seq, entry.command, output, entry.exitCode, entry.cwd, entry.timedOut ? 1 : 0, entry.shellExited ? 1 : 0, cut || entry.truncated ? 1 : 0, entry.vmRestarted ? 1 : 0, entry.node ?? null, Math.max(0, Math.round(entry.durationMs)), at);
		this.touch(id, at);
		this.emit(id);
		return termOf(this.db.query("SELECT * FROM terminal_log WHERE widget_id = ? AND seq = ?").get(widgetId, seq) as TermRow);
	}

	private needWidget(id: string, widgetId: number): Widget {
		const w = this.widget(id, widgetId);
		if (!w) return refuse(`There is no widget ${widgetId} in this workspace`);
		return w;
	}

	setVmSetup(id: string, widgetId: number, result: VmScriptResult): boolean {
		const w = this.needWidget(id, widgetId);
		if (!isVmExercise(w.payload)) return refuse(`Widget ${widgetId} is not a vm terminal exercise`);
		if (w.status !== "open") return refuse(`Widget ${widgetId} is ${w.status}, not open`);
		if (w.setupResult) return false;
		this.db.query("UPDATE widgets SET setup_result = ? WHERE id = ?").run(JSON.stringify(clipResult(result)), widgetId);
		this.touch(id, this.now());
		this.emit(id);
		return true;
	}

	submitWidget(id: string, widgetId: number, answers: Answers, verify?: VmScriptResult): Widget {
		const w = this.needWidget(id, widgetId);
		if (w.status !== "open") refuse(`Widget ${widgetId} is ${w.status}, not open, so it cannot take answers`);
		if (verify && !isVmExercise(w.payload)) refuse(`Widget ${widgetId} is not a vm terminal exercise, so it takes no verify result`);
		const specs = new Map<string, QuestionSpec | undefined>();
		if (w.payload.kind === "exam") for (const q of w.payload.questions) specs.set(q.id, q);
		else if (w.payload.kind === "question") specs.set(w.payload.question.id, w.payload.question);
		else specs.set("answer", undefined);
		const problems: string[] = [];
		for (const [k, v] of Object.entries(answers)) {
			if (!specs.has(k)) {
				problems.push(`"${k}" is not a question of this widget (its questions: ${[...specs.keys()].join(", ")})`);
				continue;
			}
			if (typeof v !== "string") {
				problems.push(`The answer to "${k}" must be text`);
				continue;
			}
			if (v.length > MAX_ANSWER_CHARS) problems.push(`The answer to "${k}" is longer than ${MAX_ANSWER_CHARS} characters`);
			const q = specs.get(k);
			const n = q?.choices?.length ?? 0;
			if (q?.parts?.length && v !== "" && v !== DONT_KNOW && !isPartsAnswer(v, q.parts)) {
				const picks = q.parts.some((p) => typeof p !== "string") ? "; for a part with choices, the chosen index, or unique indexes joined with commas where several may apply" : "";
				problems.push(`The answer to "${k}" must be a JSON array of ${q.parts.length} strings, one per part in order (empty for a part left blank${picks}), the don't-know value, or empty`);
			}
			if (q?.format === "multiple_choice" && v !== "" && v !== DONT_KNOW && !(/^\d+$/.test(v) && Number(v) < n)) problems.push(`The answer to "${k}" must be one choice index from 0 to ${n - 1}, the don't-know value, or empty`);
			if (q?.format === "multi_select" && v !== "" && v !== DONT_KNOW) {
				const parts = v.split(",");
				if (!parts.every((p) => /^\d+$/.test(p) && Number(p) < n) || new Set(parts.map(Number)).size !== parts.length) problems.push(`The answer to "${k}" must be unique choice indexes from 0 to ${n - 1} joined with commas, the don't-know value, or empty`);
			}
			if (q?.format === "match" && v !== "" && v !== DONT_KNOW) {
				const parts = v.split(",");
				const items = q.items?.length ?? 0;
				if (parts.length !== items || !parts.every((p) => p === "" || (/^\d+$/.test(p) && Number(p) < n))) problems.push(`The answer to "${k}" must be ${items} comma-separated entries, one per item in order, each a category index from 0 to ${n - 1} or empty for an item not placed, the don't-know value, or empty`);
			}
			if (q?.format === "order" && v !== "" && v !== DONT_KNOW) {
				const parts = v.split(",");
				const items = q.items?.length ?? 0;
				if (parts.length > items || !parts.every((p) => /^\d+$/.test(p) && Number(p) < items) || new Set(parts.map(Number)).size !== parts.length) problems.push(`The answer to "${k}" must be unique item indexes from 0 to ${items - 1} in the learner's sequence joined with commas (at most ${items}), the don't-know value, or empty`);
			}
		}
		if (problems.length) throw new ValidationError(problems);
		const full: Answers = {};
		for (const k of specs.keys()) full[k] = answers[k] ?? "";
		const at = this.now();
		this.db.query("UPDATE widgets SET status = 'submitted', answers = ?, submitted_at = ?, verify_result = ? WHERE id = ?").run(JSON.stringify(full), at, verify ? JSON.stringify(clipResult(verify)) : null, widgetId);
		this.touch(id, at);
		this.emit(id);
		return this.widget(id, widgetId) as Widget;
	}

	/** Why a graded widget's grade can't be revised; undefined when it can. */
	private revisionRefusal(id: string, w: Widget): string | undefined {
		if (w.payload.kind === "exam") return `Widget ${w.id} is an exam, whose grades cannot be revised`;
		if (w.answers) return `Widget ${w.id} was answered on screen, so its grade cannot be revised`;
		const later = this.db.query("SELECT 1 FROM widgets WHERE workspace_id = ? AND session_id IS ? AND graded_at > ?").get(id, w.sessionId ?? null, w.gradedAt ?? "");
		if (later) return `Another widget was graded after widget ${w.id}, so its grade cannot be revised: only the last one graded can`;
		return undefined;
	}

	gradeWidget(id: string, widgetId: number, input: { grades: Grade[]; summary?: string; revise?: boolean }): Widget {
		const w = this.needWidget(id, widgetId);
		if (w.status === "superseded") refuse(`Widget ${widgetId} was superseded before it was answered, so it cannot be graded`);
		if (input.revise) {
			if (w.status !== "graded") refuse(`Widget ${widgetId} is not graded yet, so there is nothing to revise: grade it without revise`);
			const why = this.revisionRefusal(id, w);
			if (why) refuse(why);
		} else if (w.status === "graded") {
			refuse(`Widget ${widgetId} was already graded${this.revisionRefusal(id, w) ? "" : " (if more of their spoken answer came in since, grade it again with revise: true)"}`);
		}
		const wanted = questionIdsOf(w.payload);
		const problems: string[] = [];
		const seen = new Set<string>();
		for (const g of input.grades) {
			if (!wanted.includes(g.questionId)) problems.push(`"${g.questionId}" is not a question of this widget (its questions: ${wanted.join(", ")})`);
			else if (seen.has(g.questionId)) problems.push(`Question "${g.questionId}" is graded twice`);
			seen.add(g.questionId);
			if (!VERDICTS.includes(g.verdict)) problems.push(`The verdict for "${g.questionId}" must be correct, partial or incorrect`);
			if (!g.feedback?.trim()) problems.push(`The grade for "${g.questionId}" needs feedback for the learner`);
		}
		const missing = wanted.filter((q) => !seen.has(q));
		if (missing.length) problems.push(`Every question must be graded exactly once; missing: ${missing.join(", ")}`);
		if (problems.length) throw new ValidationError(problems);
		const check: Check = w.payload.kind === "exam" ? EXAM_CHECK[w.payload.purpose] : w.payload.check;
		const tests = subskillsByQuestion(w.payload);
		const known = new Set(this.skillMap(id)?.subskills.map((s) => s.id));
		const at = this.now();
		this.db.transaction(() => {
			this.db.query("UPDATE widgets SET status = 'graded', grades = ?, summary = ?, graded_at = ? WHERE id = ?").run(JSON.stringify(input.grades.map((g) => ({ questionId: g.questionId, verdict: g.verdict, feedback: g.feedback.trim() }))), input.summary?.trim() || null, at, widgetId);
			for (const g of input.grades) {
				// A revision keeps the attempts it recorded, so the evidence isn't counted twice and stays in its place
				// among the level changes.
				if (input.revise) {
					this.db.query("UPDATE attempts SET verdict = ?, note = NULL WHERE widget_id = ? AND question_id = ?").run(g.verdict, widgetId, g.questionId);
					continue;
				}
				for (const s of tests.get(g.questionId) ?? []) {
					if (!known.has(s)) continue;
					this.db.query("INSERT INTO attempts (workspace_id, subskill_id, check_kind, verdict, widget_id, question_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)").run(id, s, check, g.verdict, widgetId, g.questionId, this.now());
				}
			}
			this.touch(id);
		})();
		this.emit(id);
		return this.widget(id, widgetId) as Widget;
	}

	// --- attempts and misconceptions ---

	recordAttempt(id: string, input: { subskillId: string; check: Check; verdict: Verdict; note?: string }): Attempt {
		const phase = this.row(id).phase;
		const problems: string[] = [];
		if (phase !== "learning" && phase !== "final") problems.push(`Attempts are recorded in the learning and final phases, not in ${phase}`);
		if (!this.skillMap(id)?.subskills.some((s) => s.id === input.subskillId)) problems.push(`There is no subskill "${input.subskillId}" in the skill map`);
		if (!CHECKS.includes(input.check)) problems.push(`Unknown check "${input.check}"`);
		else if (input.check === "placement" || input.check === "final") problems.push(`The check "${input.check}" comes only from graded exams, not from record_attempt`);
		if (!VERDICTS.includes(input.verdict)) problems.push("The verdict must be correct, partial or incorrect");
		if (problems.length) throw new ValidationError(problems);
		const at = this.now();
		const res = this.db.query("INSERT INTO attempts (workspace_id, subskill_id, check_kind, verdict, note, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, input.subskillId, input.check, input.verdict, input.note?.trim() || null, at);
		this.touch(id, at);
		this.emit(id);
		return attemptOf(this.db.query("SELECT * FROM attempts WHERE id = ?").get(Number(res.lastInsertRowid)) as AttemptRow);
	}

	attempts(id: string, opts?: { subskillId?: string; limit?: number }): Attempt[] {
		const limit = opts?.limit ?? 50;
		const rows = opts?.subskillId
			? (this.db.query("SELECT * FROM attempts WHERE workspace_id = ? AND subskill_id = ? ORDER BY id DESC LIMIT ?").all(id, opts.subskillId, limit) as AttemptRow[])
			: (this.db.query("SELECT * FROM attempts WHERE workspace_id = ? ORDER BY id DESC LIMIT ?").all(id, limit) as AttemptRow[]);
		return rows.map(attemptOf);
	}

	private misconceptions(id: string): Misconception[] {
		return (this.db.query("SELECT * FROM misconceptions WHERE workspace_id = ? ORDER BY id").all(id) as MisRow[]).map((r) => ({
			id: r.id,
			...(r.subskill_id ? { subskillId: r.subskill_id } : {}),
			text: r.text,
			resolved: r.resolved === 1,
			createdAt: r.created_at,
		}));
	}

	addMisconception(id: string, input: { subskillId?: string; text: string }): Misconception {
		this.row(id);
		const problems: string[] = [];
		if (!input.text.trim()) problems.push("The misconception needs text");
		if (input.subskillId !== undefined && !this.skillMap(id)?.subskills.some((s) => s.id === input.subskillId)) problems.push(`There is no subskill "${input.subskillId}" in the skill map`);
		if (problems.length) throw new ValidationError(problems);
		const at = this.now();
		const res = this.db.query("INSERT INTO misconceptions (workspace_id, subskill_id, text, created_at) VALUES (?, ?, ?, ?)").run(id, input.subskillId ?? null, input.text.trim(), at);
		this.touch(id, at);
		this.emit(id);
		return this.misconceptions(id).find((m) => m.id === Number(res.lastInsertRowid)) as Misconception;
	}

	resolveMisconception(id: string, misconceptionId: number): void {
		const res = this.db.query("UPDATE misconceptions SET resolved = 1 WHERE id = ? AND workspace_id = ?").run(misconceptionId, id);
		if (!res.changes) refuse(`There is no misconception ${misconceptionId} in this workspace`);
		this.touch(id);
		this.emit(id);
	}
}
