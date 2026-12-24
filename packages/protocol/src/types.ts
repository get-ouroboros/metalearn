// The contract shared by the server (src/) and the page (web/): the learning data model, the widgets the tutor shows
// in the chat, the messages the page and server exchange beside upstream's own, and the store API the tutor's tools and
// the page bridge use. Type declarations and constants only (no Bun, node or DOM imports), so web/ can import it.

/** The tutor's working folder inside a workspace folder, where it writes and runs code and the learner's terminal
 *  exercises run. */
export const SCRATCH_DIR = "scratch";

/** The executable's name: page title, storage keys, ~/.metalearn. */
export const APP_NAME = "metalearn";

/** The id of metalearn's only role, shown as "Tutor". */
export const TUTOR = "tutor";

// --- levels and phases ---

/** Skill levels, from the socratic-tutor method. */
export const LEVELS = [0, 1, 2, 3, 4, 5] as const;
export type Level = (typeof LEVELS)[number];
export const LEVEL_LABELS: Record<Level, string> = {
	0: "unaware",
	1: "heard of it",
	2: "can follow along",
	3: "can do with help",
	4: "can do independently",
	5: "can teach it / handle edge cases",
};
/** The target levels a workspace can have: independent (4) or full mastery (5). */
export type TargetLevel = 4 | 5;
/** Default target level (5 when the learner asks for full mastery). */
export const DEFAULT_TARGET: Level = 4;

/**
 * Where a workspace is in the course:
 * - setup: created; the learner adds references and starts the placement quiz when ready.
 * - placement: the tutor builds the skill map from the references and runs the placement exam; no teaching yet.
 * - learning: the Socratic teaching loop over the subskills, with spaced review.
 * - final: every subskill reached the target; the final mixed exam is out.
 * - complete: the final exam was passed.
 */
export const PHASES = ["setup", "placement", "learning", "final", "complete"] as const;
export type Phase = (typeof PHASES)[number];

// --- workspaces and references ---

/** A learning workspace. Its folder is <home>/workspaces/<id>/ (the sessions' cwd), references in references/. */
export interface WorkspaceSummary {
	/** The folder name: a slug of the name, unique across all owners ("linear-algebra", "linear-algebra-2"). */
	id: string;
	/** Who owns it (an opaque user id) when metalearn serves several users; absent in single-user use. */
	owner?: string;
	name: string;
	/** What the learner wants to learn and why, in their words (may be empty). */
	goal: string;
	target: Level;
	phase: Phase;
	/** Technical preparation: the tutor decided (with skill_map_save) that the topic is hands-on with a shell (Linux, git,
	 *  Docker, cloud CLIs, toolchains...). Only then may it show terminal exercises. false until the tutor decides. */
	technical: boolean;
	/** Overall progress 0..1: mean of min(level, target) / target over the subskills; 0 without a skill map. */
	progress: number;
	referenceCount: number;
	createdAt: string;
	updatedAt: string;
}

export const REFERENCE_KINDS = ["file", "note", "link"] as const;
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

export interface Reference {
	id: number;
	kind: ReferenceKind;
	/** Display name: the file name, the note's title, or the link's title (else its URL). */
	name: string;
	/** file and note: path relative to the workspace folder ("references/notes-1.md"); link: undefined. */
	path?: string;
	/** link only. */
	url?: string;
	size?: number;
	mimeType?: string;
	addedAt: string;
}

/** One reference of a WorkspaceContent. */
export type WorkspaceContentReference =
	| { kind: "file"; name: string; /** The file type, when known. */ mimeType?: string; data: Uint8Array }
	| { kind: "note"; title: string; /** The note's text exactly as stored (not trimmed). */ text: string }
	| { kind: "link"; url: string; title?: string };

/** A workspace's content without its learning state: what LearnStore.exportWorkspace returns and importWorkspace takes. */
export interface WorkspaceContent {
	name: string;
	goal: string;
	target: Level;
	/** Absent for a workspace that has no skill map yet. Subskills carry no levels or progress. */
	skillMap?: { topic: string; technical: boolean; subskills: PlannedSubskill[] };
	/** In the order they were added. */
	references: WorkspaceContentReference[];
}

/** Largest course file (draft or reference, decoded) the page may upload when the host has no settings (a hosted
 *  server). Where there are settings, their "Max upload size" (maxUploadMB) is the limit instead. */
export const DEFAULT_REFERENCE_BYTES = 25 * 1024 * 1024;
/** Largest reference file the store accepts: the most any maxUploadMB setting allows (upstream's MAX_UPLOAD_MB).
 *  A source checkout lifts it (LearnStore's `maxReferenceBytes`). */
export const MAX_REFERENCE_BYTES = 100 * 1024 * 1024;
/** Most references per workspace. */
export const MAX_REFERENCES = 100;
/** Largest pasted note. */
export const MAX_NOTE_CHARS = 200_000;

// --- skill map ---

export interface Subskill {
	/** A short slug, unique in the map ("eigenvalues"). Kept across map revisions so levels survive. */
	id: string;
	name: string;
	description: string;
	/** For a two-level tree on a broad topic: the branch it belongs to (display only). */
	branch?: string;
	level: Level;
	/** When the level last changed, and why (the tutor's reason). */
	levelChangedAt?: string;
	levelReason?: string;
}

export interface SkillMap {
	topic: string;
	subskills: Subskill[];
	/** The subskill being worked on, if any. */
	focus?: string;
	updatedAt: string;
}

/** Subskills per map. */
export const MIN_SUBSKILLS = 2;
export const MAX_SUBSKILLS = 12;

// --- evidence ---

/**
 * What kind of check an attempt was, which decides what it can prove:
 * - placement: a placement-exam answer (sets the starting level only).
 * - probe: a prompted question right after teaching or a hint.
 * - recall: unprompted recall, not right after the learner was told the answer.
 * - review: an unannounced spaced-review re-test of an earlier subskill (also unprompted).
 * - edge_case: an edge case or adversarial question.
 * - teach_back: the learner explains the idea well enough to teach it.
 * - devils_advocate: defending a correct answer under pushback.
 * - final: a final-exam answer (unprompted).
 */
export const CHECKS = ["placement", "probe", "recall", "review", "edge_case", "teach_back", "devils_advocate", "final"] as const;
export type Check = (typeof CHECKS)[number];
/** Checks that count as unprompted recall when raising a level. */
export const UNPROMPTED_CHECKS: readonly Check[] = ["recall", "review", "final"];

export const VERDICTS = ["correct", "partial", "incorrect"] as const;
/** partial counts as not correct for levels. */
export type Verdict = (typeof VERDICTS)[number];

export interface Attempt {
	id: number;
	subskillId: string;
	check: Check;
	verdict: Verdict;
	/** The widget (and exam question) it came from; absent for a check made in plain chat (record_attempt). */
	widgetId?: number;
	questionId?: string;
	/** The tutor's note: what the learner showed or missed. */
	note?: string;
	createdAt: string;
}

export interface Misconception {
	id: number;
	subskillId?: string;
	text: string;
	resolved: boolean;
	createdAt: string;
}

// --- widgets: what the tutor shows in the chat ---

export const WIDGET_KINDS = ["exam", "question", "exercise"] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];

/**
 * How the learner answers a question:
 * - multiple_choice / multi_select: pick one / several of `choices`.
 * - match: put each of `items` into one of `choices` (the categories), e.g. classify four threat sources.
 * - order: arrange `items` into a sequence, e.g. the steps of a process.
 * - short_answer / long_answer / code: free text.
 */
export const ANSWER_FORMATS = ["multiple_choice", "multi_select", "match", "order", "short_answer", "long_answer", "code"] as const;
export type AnswerFormat = (typeof ANSWER_FORMATS)[number];

/** Formats that take `choices`. */
export const CHOICE_FORMATS: readonly AnswerFormat[] = ["multiple_choice", "multi_select", "match"];
/** Formats that take `items`. */
export const ITEM_FORMATS: readonly AnswerFormat[] = ["match", "order"];
/** Choices per choice question (and categories per match question). */
export const MIN_CHOICES = 2;
export const MAX_CHOICES = 8;
/** Items per match or order question. */
export const MIN_ITEMS = 2;
export const MAX_ITEMS = 10;
/** Formats that may take `suggestions`, and how many. */
export const SUGGESTION_FORMATS: readonly AnswerFormat[] = ["short_answer", "long_answer"];
export const MIN_SUGGESTIONS = 2;
export const MAX_SUGGESTIONS = 5;
/** Formats that may take `parts` (exam and question widgets), and how many. */
export const PART_FORMATS: readonly AnswerFormat[] = ["short_answer", "long_answer"];
export const MIN_PARTS = 2;
export const MAX_PARTS = 6;

/** A part of a question that is answered by selecting from `choices` (MIN_CHOICES..MAX_CHOICES, markdown): one of
 *  them, or several when `multi`. */
export interface ChoicePart {
	prompt: string;
	choices: string[];
	multi?: boolean;
}

/** One sub-question of a question with `parts`: a string is its prompt, answered in a text box. */
export type PartSpec = string | ChoicePart;

/** One question, as the page shows it (the answer key never reaches the page). Markdown in prompt, choices and items. */
export interface QuestionSpec {
	/** Unique within its widget ("q1"). */
	id: string;
	prompt: string;
	format: AnswerFormat;
	/** multiple_choice / multi_select: 2..8 choices. match: the 2..8 categories every item is put into. */
	choices?: string[];
	/** match: the 2..10 things to classify. order: the 2..10 things to arrange, in the (scrambled) order shown. */
	items?: string[];
	/** code: the language, for the editor label and highlighting. */
	language?: string;
	/** code / long_answer: text the answer box starts with. */
	starter?: string;
	/** short_answer / long_answer in a probe question widget that asks the learner to make something of their own (a
	 *  memory hook, a mnemonic, an analogy, an example): 2..5 ready-made answers the page offers behind a "Suggest
	 *  options" button, for a learner who cannot come up with one. Picking one fills the answer box, still editable. */
	suggestions?: string[];
	/** short_answer / long_answer (exam or question widget), for a question that needs several separate answers ("compute the dot
	 *  product; is the angle under 90°?"): the 2..6 sub-questions, markdown, each with its own answer box or, for a
	 *  ChoicePart, its own choices. `prompt` is then the shared statement (the setup), and the page labels the parts
	 *  (a), (b), ... The answer is encodeParts' JSON array, one string per part (see Answers). */
	parts?: PartSpec[];
	/** The subskills it tests (exam questions may test several; an integrative question at least two). */
	subskillIds: string[];
	/** 1 easy .. 5 hard. */
	difficulty?: number;
}

export const EXAM_PURPOSES = ["placement", "checkpoint", "final"] as const;
export type ExamPurpose = (typeof EXAM_PURPOSES)[number];

export interface ExamPayload {
	kind: "exam";
	purpose: ExamPurpose;
	title: string;
	instructions?: string;
	questions: QuestionSpec[];
	/** Closed book: see `isClosedBook`. A final exam is closed book whatever this says. */
	closedBook?: boolean;
}

export interface QuestionPayload {
	kind: "question";
	check: Check;
	question: QuestionSpec;
	/** Markdown shown above the question/task: what the tutor wants the learner to read first (an explanation, worked example, table or memory hook). */
	intro?: string;
	/** Closed book: see `isClosedBook`. */
	closedBook?: boolean;
}

/** What an exercise's submission is: code (editor), text, math (text with LaTeX-ish notation), or terminal (the learner
 *  runs shell commands in the workspace's scratch folder; every command is logged and goes to the tutor). terminal is
 *  for technical-preparation workspaces only (WorkspaceSummary.technical). */
export const EXERCISE_FORMATS = ["code", "text", "math", "terminal"] as const;
export type ExerciseFormat = (typeof EXERCISE_FORMATS)[number];

export interface ExercisePayload {
	kind: "exercise";
	check: Check;
	title: string;
	/** Markdown shown above the question/task: what the tutor wants the learner to read first (an explanation, worked example, table or memory hook). */
	intro?: string;
	/** The task, markdown. */
	task: string;
	/** What the submission is: see EXERCISE_FORMATS. For terminal, the answer ("answer") is the learner's optional note
	 *  to the tutor; the work itself is the widget's terminal log. */
	format: ExerciseFormat;
	language?: string;
	starter?: string;
	/** Shown as a collapsed hint, only if the tutor gave one. */
	hint?: string;
	subskillIds: string[];
	/** Closed book: see `isClosedBook`. */
	closedBook?: boolean;
	/** Terminal exercises only: where the learner's commands run (see TERMINAL_ENVIRONMENTS). Absent: "host". */
	environment?: TerminalEnvironment;
	/** "vm" terminal exercises only: a POSIX sh script (busybox ash on Alpine) the page runs as root in a fresh VM before
	 *  the learner's terminal opens, to prepare the task (files, users, packages through `apk add`). At most
	 *  MAX_VM_SCRIPT_CHARS. It runs again whenever the VM boots afresh (a page reload). */
	setup?: string;
	/** "vm" terminal exercises only: a POSIX sh script the page runs as root in the VM when the learner submits; its
	 *  output and exit code go to the tutor with the submission, so it can grade the end state. At most MAX_VM_SCRIPT_CHARS. */
	verify?: string;
	/** "vm" terminal exercises only: extra software the page provisions in the VM before `setup` runs (see VM_FEATURES).
	 *  Each is opt-in: a plain VM has only Alpine's base system. */
	vmFeatures?: VmFeature[];
	/** "vm" terminal exercises only: a multi-node arrangement, VM_MIN_NODES to VM_MAX_NODES node names (VM_NODE_NAME, unique),
	 *  each its own VM on the page's lab network (VM_LAB_SUBNET; node i, from 0, is vmNodeAddress(i) and answers to its name).
	 *  The learner gets a terminal tab per node. `setup` and `verify` run on every node, as root, with ML_NODE set to the
	 *  node's name and ML_NODES to all names (space-separated). The features are provisioned on every node; with "k3s" the
	 *  first node runs the k3s server and the others join it as agents. Absent: a single VM. */
	vmNodes?: string[];
}

/** Where a terminal exercise's commands run: "host", a real, unsandboxed bash in the workspace's scratch folder on the
 *  server's machine; or "vm", an Alpine Linux VM (unkernel, Linux on WebAssembly) in the learner's browser, prepared
 *  by the tutor's `setup` script, as the user `user` (passwordless sudo) in /home/user. */
export const TERMINAL_ENVIRONMENTS = ["host", "vm"] as const;
export type TerminalEnvironment = (typeof TERMINAL_ENVIRONMENTS)[number];

/** Where a terminal exercise's commands run (absent environment: "host"). */
export const terminalEnvironment = (payload: ExercisePayload): TerminalEnvironment => payload.environment ?? "host";

/** Opt-in software for a "vm" terminal exercise, provisioned by the page before the tutor's `setup`:
 *  - "git": git for offline work (the VM's network reaches only the Alpine mirror): `apk add git`, an identity and
 *    settings for `user` and root (init.defaultBranch main, advice off; root, which has no terminal, also gets core.pager cat and core.editor true), /srv/git
 *    owned by `user` for local bare "remote" repositories, and the `ml-git` helper for setup scripts (see
 *    VM_GIT_HELPER_USAGE).
 *  - "k3s": a single-node Kubernetes cluster (k3s from Alpine's community repository, after `apk add iptables`, so
 *    iptables uses nf_tables). The VM boots unkernel's SMP kernel with VM_K3S_CPUS CPUs and VM_K3S_MEMORY_MIB of
 *    memory, which a browser runs only on a cross-origin isolated page; elsewhere provisioning fails and says so. Pods
 *    pull images through the server's allowlisted registry route (VM_REGISTRY_PATH, VM_REGISTRY_IMAGES). `kubectl` works
 *    for root and for `user`. */
export const VM_FEATURES = ["git", "k3s"] as const;

/** The example exercises `/demo` shows (learn.demoExercise). */
export const DEMOS = ["git", "k3s", "cluster"] as const;
export type Demo = (typeof DEMOS)[number];
export const isDemo = (v: unknown): v is Demo => typeof v === "string" && (DEMOS as readonly string[]).includes(v);
export type VmFeature = (typeof VM_FEATURES)[number];
/** The fewest and most nodes of a multi-node "vm" exercise (ExercisePayload.vmNodes). Each node is a VM in the learner's
 *  browser, so more cost memory and CPU there. */
export const VM_MIN_NODES = 2;
export const VM_MAX_NODES = 3;
/** A node's name: a host name label, lower case. */
export const VM_NODE_NAME = /^[a-z][a-z0-9-]{0,14}$/;
/** The lab network the page puts a multi-node exercise's VMs on (routed between them by the page, nothing else). */
export const VM_LAB_SUBNET = "10.88.0.0/24";
/** Node `i`'s (from 0) address on the lab network: 10.88.0.11, 10.88.0.12, ... */
export const vmNodeAddress = (i: number) => `10.88.0.${11 + i}`;
/** Guest memory of a k3s agent node of a multi-node exercise (the first node, the server, has VM_K3S_MEMORY_MIB). */
export const VM_K3S_AGENT_MEMORY_MIB = 2048;
/** Guest memory of the VM (without the "k3s" feature). */
export const VM_MEMORY_MIB = 512;
/** Guest memory of a VM with the "k3s" feature (smaller sizes are tried when the browser can't allocate it). */
export const VM_K3S_MEMORY_MIB = 3072;
/** CPUs of a VM with the "k3s" feature: more than one selects unkernel's SMP kernel, the one with cpusets, memory
 *  cgroups, keys and br_netfilter that the kubelet and containerd need. */
export const VM_K3S_CPUS = 2;
/** Provisioning the features of a VM running longer is stopped (k3s downloads about 110 MB of packages, then starts). */
export const VM_PROVISION_TIMEOUT_MS = 10 * 60_000;
/** Same-origin URL path of the container registry route the "k3s" feature's containerd pulls images through: the page
 *  routes the guest's plain-HTTP registry requests here with the registry path (`/v2/...`) appended, like
 *  VM_APK_PATH (apkRouteBase), and the server proxies them to Docker Hub for VM_REGISTRY_IMAGES only (packages/vm/src/server.ts). */
export const VM_REGISTRY_PATH = "/ext/learn/vm/registry";
/** The Docker Hub repositories the registry route serves (any tag or digest), and so the only images pods in the "k3s"
 *  VM can run: k3s's own (pause, CoreDNS) and a few small ones for exercises. Official images are `library/<name>`
 *  (`nginx` in a pod spec). The tutor prompt quotes the list. */
export const VM_REGISTRY_IMAGES = [
	"rancher/mirrored-pause",
	"rancher/mirrored-coredns-coredns",
	"library/busybox",
	"library/alpine",
	"library/nginx",
	"library/httpd",
	"library/redis",
] as const;
/** What the "git" feature's `ml-git` helper does (installed at /usr/local/bin/ml-git; run as root in setup, it acts as
 *  `user`, so what it makes belongs to the learner). The tutor prompt quotes it. */
export const VM_GIT_HELPER_USAGE = `ml-git repo DIR [COMMITS]      make a repository at DIR with COMMITS (default 3) small commits on main
ml-git remote NAME [DIR]       make a bare repository /srv/git/NAME.git; with DIR, push DIR's branches to it and set it as DIR's origin
ml-git commit DIR MESSAGE [FILE [TEXT]]  write TEXT (default: a line naming the commit) to FILE (default notes.txt) in DIR and commit it, as the learner
ml-git as NAME EMAIL -- CMD... run CMD (a git command, in the current directory) with another author, e.g. a "colleague" pushing to a remote`;

/** Longest `setup` or `verify` script of a "vm" terminal exercise. */
/** A terminal exercise whose commands run in the browser's VM. */
export const isVmExercise = (payload: WidgetPayload): payload is ExercisePayload => payload.kind === "exercise" && payload.format === "terminal" && payload.environment === "vm";

export const MAX_VM_SCRIPT_CHARS = 20_000;
/** A VM `setup` or `verify` script running longer is stopped (setup may install packages). */
export const VM_SCRIPT_TIMEOUT_MS = 180_000;
/** Same-origin URL path the page boots the VM's Alpine image from (read with range requests); served by metalearn's
 *  server (packages/vm/src/server.ts). */
export const VM_DISTRO_PATH = "/ext/learn/vm/alpine.erofs";
/** Same-origin URL path of the Alpine package mirror the VM's `apk` reaches: the page routes the guest's plain-HTTP
 *  requests to dl-cdn.alpinelinux.org here with the package path appended (`/t/<token>` may precede this path, see
 *  apkRouteBase), and the server proxies them (packages/vm/src/server.ts). */
export const VM_APK_PATH = "/ext/learn/vm/apk";

/** What a "vm" terminal exercise's `setup` or `verify` script did, as the page reported it. */
export interface VmScriptResult {
	ok: boolean;
	/** stdout and stderr interleaved, cut to MAX_TERMINAL_OUTPUT characters. */
	output: string;
	/** null when it did not finish (timed out, or the VM could not boot: then `output` says why). */
	exitCode: number | null;
	durationMs: number;
}

export type WidgetPayload = ExamPayload | QuestionPayload | ExercisePayload;

/** Whether a widget is the placement exam. */
export const isPlacementExam = (w: Pick<Widget, "payload">) => w.payload.kind === "exam" && w.payload.purpose === "placement";

/**
 * Whether a widget is a closed-book test: while it is open, the learner cannot look back. The page hides the earlier
 * conversation (in every chat of the workspace) and the Workspace panel's activity and level-change reasons, and /btw
 * side questions are refused, until the learner submits it. The tutor asks for it with `closed_book`; a final exam
 * always is one.
 */
/** Whether a widget is a terminal exercise (the learner runs commands; the server logs them). */
export const isTerminalExercise = (payload: WidgetPayload) => payload.kind === "exercise" && payload.format === "terminal";

export const isClosedBook = (payload: WidgetPayload) => payload.closedBook === true || (payload.kind === "exam" && payload.purpose === "final");

/** The open closed-book widget among a workspace's widgets, if any (a workspace has at most one open widget). */
export const openClosedBook = <W extends Pick<Widget, "status" | "payload">>(widgets: readonly W[]): W | undefined =>
	widgets.find((w) => w.status === "open" && isClosedBook(w.payload));

/** open: answerable. submitted: answered, waiting for the tutor. graded: the tutor recorded its verdicts.
 *  superseded: a newer widget replaced it before it was answered (no longer answerable). */
export const WIDGET_STATUSES = ["open", "submitted", "graded", "superseded"] as const;
export type WidgetStatus = (typeof WIDGET_STATUSES)[number];

/** The learner's answers: per question id (a question or exercise widget uses its question id, "answer" for an exercise).
 *  multiple_choice: the choice index as a string; multi_select: indexes joined with ",";
 *  match: one entry per item, in item order, joined with ",": the item's choice index, or "" for an item left unplaced
 *  ("2,0,,3"); no item placed at all is "";
 *  order: the item indexes in the learner's sequence, joined with ",", each at most once ("2,0,3,1"); a prefix when not
 *  every item is placed yet ("2,0"); none placed is "";
 *  a question with `parts`: a JSON array of strings, one per part in order ("" for a part left blank), as encodeParts
 *  makes it; nothing written at all is "". A ChoicePart's entry is the choice index as a string, or indexes joined with
 *  "," when it is `multi`, and "" if blank;
 *  others: the text. Any format may also be DONT_KNOW (for a question with parts: the whole question). */
export type Answers = Record<string, string>;

/** The answer a learner submits with the widget's "I don't know" option, for any question format. */
export const DONT_KNOW = "__dont_know__";

export interface Grade {
	/** The question id (an exam's), or the question's / "answer" for a single-question widget. */
	questionId: string;
	verdict: Verdict;
	/** Shown to the learner under their answer. On a wrong answer, a nudge or a narrower question, not the answer. */
	feedback: string;
}

export interface Widget {
	id: number;
	workspaceId: string;
	/** The ouroboros session it was shown in, and the tool call that showed it (the page places it there). */
	sessionId?: string;
	toolUseId?: string;
	payload: WidgetPayload;
	status: WidgetStatus;
	answers?: Answers;
	submittedAt?: string;
	grades?: Grade[];
	/** The tutor's overall comment on an exam. */
	summary?: string;
	gradedAt?: string;
	createdAt: string;
	/** A terminal exercise's command log, oldest first (absent for other widgets). */
	terminal?: TerminalEntry[];
	/** A "vm" terminal exercise's first reported setup run (absent until the page reports one). */
	setupResult?: VmScriptResult;
	/** A submitted "vm" terminal exercise's verify run, as the page reported it with the submission. */
	verifyResult?: VmScriptResult;
}

// --- terminal exercises ---

/** One command the learner ran in a terminal exercise, as the server logged it. */
export interface TerminalEntry {
	/** 1, 2, ... within the widget. */
	seq: number;
	command: string;
	/** stdout and stderr interleaved, cut to MAX_TERMINAL_OUTPUT characters. */
	output: string;
	/** The exit status; null when the command did not finish (timed out, or the shell exited). */
	exitCode: number | null;
	/** The shell's working directory after the command, relative to the scratch folder ("." for scratch itself); an
	 *  absolute path when it left the scratch folder. */
	cwd: string;
	/** Host only: the command hit TERMINAL_TIMEOUT_MS and the shell was killed; the next command starts a fresh shell in scratch. (A vm terminal has no time limit.) */
	timedOut?: boolean;
	/** The shell exited (an `exit`, or killed); the next command starts a fresh shell in scratch. */
	shellExited?: boolean;
	/** The output was longer than MAX_TERMINAL_OUTPUT and was cut. */
	truncated?: boolean;
	/** "vm" only: the VM had booted afresh (a page reload) before this command, so the setup ran again and the learner's
	 *  earlier changes in the VM were gone. */
	vmRestarted?: boolean;
	/** "vm" multi-node exercises only (ExercisePayload.vmNodes): the node whose terminal tab ran the command. */
	node?: string;
	durationMs: number;
	ranAt: string;
}

/** Longest command the page may send. */
export const MAX_COMMAND_CHARS = 4000;
/** Most output kept per command. */
export const MAX_TERMINAL_OUTPUT = 20_000;
/** Most commands per terminal exercise. */
export const MAX_TERMINAL_ENTRIES = 200;
/** A host command running longer is killed, with its shell. (The vm's terminal is interactive and has no limit.) */
export const TERMINAL_TIMEOUT_MS = 30_000;

/** The marker every widget tool's result text contains, so the page can find a widget from the tool row's output when
 *  the tool call carried no tool_use id. */
export const widgetMarker = (id: number) => `[metalearn-widget:${id}]`;
export const WIDGET_MARKER_RE = /\[metalearn-widget:(\d+)\]/;

// --- course plans: the lobby's plan mode ---

/**
 * A course is planned in a lobby chat before it exists. The Planner (the lobby session's agent) drafts the plan with
 * `plan_save` and revises it as the learner asks; the page shows the latest revision as a card in that chat. The learner
 * creates the course from it (learn.createFromPlan): the workspace gets the plan's name, goal and target, the subskills
 * become its skill map, and the chat's draft files become its references. One plan per lobby session.
 *
 * The chat then stays the course's planner: a later plan_save is a proposed revision (revision > appliedRevision), and
 * files attached to it wait as drafts, until the learner applies both to the course (learn.updateFromPlan). With nothing
 * proposed the plan mirrors the course as it is now. A course without a planner chat gets one with learn.openPlanner.
 */
export interface PlannedSubskill {
	/** A short slug, unique in the plan ("eigenvalues"); kept as the skill map's subskill id. */
	id: string;
	name: string;
	description: string;
	/** For a broad topic: the branch it belongs to (display only). */
	branch?: string;
}

interface CoursePlanContent {
	/** The lobby session it is drafted in. */
	sessionId: string;
	/** Who drafts it (an opaque user id); the workspace made from it gets the same owner. Absent in single-user use. */
	owner?: string;
	/** The workspace name it will get. */
	name: string;
	/** What the learner wants to learn and why, in their words as far as possible. */
	goal: string;
	/** A saved plan's is a TargetLevel; one that mirrors its course has the course's, which may be lower. */
	target: Level;
	/** The skill map's topic. */
	topic: string;
	/** Technical preparation (see WorkspaceSummary.technical). */
	technical: boolean;
	/** In teaching order. MIN_SUBSKILLS..MAX_SUBSKILLS ([] only when it mirrors a course that has no skill map yet). */
	subskills: PlannedSubskill[];
	/** Markdown: the Planner's short note on approach, scope, order or what is left out. */
	notes?: string;
	/** 1 for the first save, one more for each later save. */
	revision: number;
	updatedAt: string;
}

/** A plan whose course does not exist yet. */
export interface DraftCoursePlan extends CoursePlanContent {
	workspaceId?: undefined;
	appliedRevision?: undefined;
}

/** The plan of a course's planner chat. */
export interface LinkedCoursePlan extends CoursePlanContent {
	/** The workspace this plan made, or whose planner chat this is. */
	workspaceId: string;
	/** The last revision the course took over. A higher `revision` is a proposed update (hasProposal). */
	appliedRevision: number;
}

export type CoursePlan = DraftCoursePlan | LinkedCoursePlan;

/** Most characters in a plan's notes. */
export const MAX_PLAN_NOTES_CHARS = 4000;

/** A file attached to a lobby chat while planning: <home>/drafts/<sessionId>/<name>. It becomes a reference of the
 *  course created from the chat's plan. At most MAX_REFERENCES per chat, each at most MAX_REFERENCE_BYTES (the page's
 *  uploads are limited further: see DEFAULT_REFERENCE_BYTES). */
export interface DraftFile {
	name: string;
	/** Absolute path (the Planner reads it with Read). */
	path: string;
	size: number;
	addedAt: string;
}

/** A file sent with a message in a planning chat: kept where the message saved it, and copied into the draft files. */
export type ChatFile = {
	/** Absolute path, as the message lists it. */
	path: string;
} & (
	/** `name`: the draft file it became. */
	| { status: "attached"; name: string }
	/** That draft file was extracted or moved into the course. */
	| { status: "consumed" }
	/** `error`: why it could not be added. */
	| { status: "failed"; error: string }
);

/** What the page shows of a lobby chat's planning: the plan (once saved) and the attached files. */
export type PlanSnapshot = {
	sessionId: string;
	/** The attached files; once the course exists, those not yet added to its references. */
	files: DraftFile[];
} & (
	| { plan?: DraftCoursePlan; course?: undefined }
	/** Once the course exists: with the course as it is now, to compare a proposed revision with. */
	| { plan: LinkedCoursePlan; course: PlanCourse }
);

/** The course a planner chat belongs to, as it is now. */
export interface PlanCourse {
	id: string;
	name: string;
	goal: string;
	target: Level;
	phase: Phase;
	technical: boolean;
	/** The skill map's topic; absent without a skill map. */
	topic?: string;
	subskills: (PlannedSubskill & { level: Level })[];
	referenceCount: number;
}

/** A change to a course in progress made outside the tutor's chat (a reference added or removed, an applied plan
 *  revision), which the tutor is told about before its next turn. Ids grow. */
export interface CourseChange {
	id: number;
	/** One plain sentence or a few, for the tutor. */
	text: string;
}

/** The marker plan_save's result text contains (with the revision saved). The page no longer reads it (the plan card is placed by its tool renderer); it stays so the text the Planner sees does not change. */
export const planMarker = (revision: number) => `[metalearn-plan:${revision}]`;
export const PLAN_MARKER_RE = /\[metalearn-plan:(\d+)\]/;

// --- the snapshot the page renders ---

export interface WorkspaceSnapshot {
	workspace: WorkspaceSummary;
	/** Absolute path of the workspace folder: the page matches it against the session's cwd. */
	dir: string;
	references: Reference[];
	skillMap?: SkillMap;
	/** Every widget of the workspace, oldest first (answer keys left out). */
	widgets: Widget[];
	/** The latest 50 attempts, newest first. */
	attempts: Attempt[];
	misconceptions: Misconception[];
}

// --- page <-> server messages (beside upstream's; each client request carries upstream's string `id`) ---

/** Client -> server. */
export type LearnClientMessage =
	| { type: "learn.list"; id?: string }
	| { type: "learn.get"; id?: string; workspaceId: string }
	/** The plan snapshot of lobby session `sessionId`; replies learn.plan. */
	| { type: "learn.getPlan"; id?: string; sessionId: string }
	/** Attaches a file to lobby session `sessionId` for its Planner (data: base64 without a data: prefix). */
	| { type: "learn.addDraftFile"; id?: string; sessionId: string; name: string; data: string }
	| { type: "learn.removeDraftFile"; id?: string; sessionId: string; name: string }
	/** Creates the course from lobby session `sessionId`'s plan (workspace, skill map, references from the draft files)
	 *  and opens its session; replies learn.opened. The page then starts the placement (learn.startPlacement). */
	| { type: "learn.createFromPlan"; id?: string; sessionId: string }
	/** Applies the planner chat's proposed revision and attached files to its course (LearnStoreApi.updateFromPlan);
	 *  replies learn.ok. A revision is refused while a chat of the course is running a turn. */
	| { type: "learn.updateFromPlan"; id?: string; sessionId: string }
	/** Opens the course's planner chat (its live one, else the saved one, else a new one); replies learn.opened. */
	| { type: "learn.openPlanner"; id?: string; workspaceId: string }
	| { type: "learn.update"; id?: string; workspaceId: string; name?: string; goal?: string; target?: Level }
	/** Opens the workspace's session (its live one, else the latest saved one, else a new one); replies learn.opened. */
	| { type: "learn.open"; id?: string; workspaceId: string }
	/** Opens a fresh session in the workspace (the same tutor context; progress is per workspace, so it is shared with
	 *  the workspace's other chats); replies learn.opened. Refused with a sentence when the host's cap on open chats per
	 *  workspace (`maxPerWorkspace` of learn.chats) is reached. */
	| { type: "learn.newChat"; id?: string; workspaceId: string }
	/** Deletes the principal's workspace (its folder, progress, references and widgets) and closes its chats; a fresh chat
	 *  opens if those were their only ones. Replies learn.ok, and the page gets learn.workspaces and learn.chats without
	 *  the course. Refused with a sentence when the host's `canLeave` says no, or when the page has no `deleteWorkspace`. */
	| { type: "learn.deleteWorkspace"; id?: string; workspaceId: string }
	/** data: base64 without a data: prefix. */
	| { type: "learn.addFile"; id?: string; workspaceId: string; name: string; mimeType?: string; data: string }
	| { type: "learn.addNote"; id?: string; workspaceId: string; title: string; text: string }
	| { type: "learn.addLink"; id?: string; workspaceId: string; url: string; title?: string }
	| { type: "learn.removeReference"; id?: string; workspaceId: string; referenceId: number }
	/** Sets the phase to placement and sends the tutor the placement request (setup phase only). Also resends the request as a retry while the workspace is in placement with no placement exam shown yet and the session is idle. */
	| { type: "learn.startPlacement"; id?: string; workspaceId: string; sessionId: string }
	/** The learner's answers to an open widget: stored, then sent to the tutor as their message. */
	| { type: "learn.submit"; id?: string; workspaceId: string; widgetId: number; sessionId: string; answers: Answers; verify?: VmScriptResult }
	/** Runs one command in an open terminal exercise's shell; replies learn.ran (or upstream's `rejected`). */
	| { type: "learn.run"; id?: string; workspaceId: string; widgetId: number; command: string }
	/** Starts an open host terminal exercise's shell afresh (the scratch folder's files stay): the next learn.run runs in a new shell, back in the scratch folder with no variables. The logged commands stay. Replies learn.ok. */
	| { type: "learn.resetTerminal"; id?: string; workspaceId: string; widgetId: number }
	/** A command the learner ran in an open "vm" terminal exercise's VM (in the page): logged like learn.run's; replies learn.ran. */
	| { type: "learn.log"; id?: string; workspaceId: string; widgetId: number; entry: Omit<TerminalEntry, "seq" | "ranAt"> }
	/** How an open "vm" terminal exercise's setup went in the page. The first report is kept (Widget.setupResult); a
	 *  failed first run is sent to the tutor so it can show a fixed exercise. Replies learn.ok. */
	| { type: "learn.vmSetup"; id?: string; workspaceId: string; widgetId: number; result: VmScriptResult; /** Required when `result.ok` is false: the session the tutor is told in. */ sessionId?: string }
	/** The composer's `/demo`: shows an example "vm" terminal exercise (git, k3s or cluster) in the workspace, as if the tutor had shown it, to try the VM. Refused when the VM is off; replies learn.ok. */
	| { type: "learn.demoExercise"; id?: string; workspaceId: string; sessionId: string; demo: Demo }
	/** Whether an ElevenLabs API key is there for voice calls; replies learn.voiceStatus. Asked only when the learner opens
	 *  the call controls, since reading the key may make the OS ask for access to its secure storage. */
	| { type: "learn.voiceStatus"; id?: string }
	/** Checks the learner's ElevenLabs API key with ElevenLabs and keeps it in the OS's secure storage; replies
	 *  learn.voiceStatus. Refused when the host provides the key. The key is never sent back. */
	| { type: "learn.setVoiceKey"; id?: string; key: string }
	/** Forgets the saved key; replies learn.voiceStatus. */
	| { type: "learn.removeVoiceKey"; id?: string }
	/** The voices the account offers; replies learn.voices. */
	| { type: "learn.listVoices"; id?: string }
	/** Starts a voice call with the tutor of a workspace's chat (or renews its transcription token, when the page
	 *  reconnects to ElevenLabs during one); replies learn.call. */
	| { type: "learn.startCall"; id?: string; workspaceId: string; sessionId: string }
	/** The call is still on: sent every CALL_RENEW_MS, as a call not renewed for CALL_EXPIRES_MS counts as ended (a closed
	 *  page). Replies learn.ok. */
	| { type: "learn.renewCall"; id?: string; workspaceId: string; sessionId: string }
	| { type: "learn.endCall"; id?: string; workspaceId: string; sessionId: string }
	/** What the learner said in a call (the transcript): sent to the tutor as their message, wrapped by spokenMessage and
	 *  hidden (no chat bubble: the page lists it in the voice call transcript). `replaces`: the learner went on talking and
	 *  this is their whole answer, in place of what they said last (learn.resumeSay). `widgetId`: the widget they had last
	 *  heard when they began to say it, which may no longer be the open one. Replies learn.ok, after a turn being stopped
	 *  has ended. */
	| { type: "learn.say"; id?: string; workspaceId: string; sessionId: string; text: string; replaces?: true; widgetId?: number }
	/** The learner went on talking before the tutor answered: stop the turn answering what they last said, and only that
	 *  one (not when the tutor is busy with anything else, or has more waiting). Replies learn.resumed. */
	| { type: "learn.resumeSay"; id?: string; workspaceId: string; sessionId: string };

/** A voice the tutor can speak with (ElevenLabs). */
export interface VoiceInfo {
	id: string;
	name: string;
}

/** Where the page gets the tutor's speech in a call: POST with a SpeechRequest as JSON, answered with MP3 audio. */
export const SPEECH_PATH = "/ext/learn/voice/speech";
export interface SpeechRequest {
	text: string;
	/** Default: the server's default voice. */
	voiceId?: string;
}
/** The most characters one speech request may have. */
export const MAX_SPEECH_CHARS = 2000;
/** The most characters one learn.say may have. */
export const MAX_SAY_CHARS = 20_000;
/** A call's transcript as the message the tutor gets: the tags tell speech from what was typed. `replaces`: it is the
 *  learner's whole answer, in place of the spoken message before it. `widgetId`: the widget they had last heard when they
 *  began to say it. */
export const spokenMessage = (text: string, { replaces = false, widgetId }: { replaces?: boolean; widgetId?: number } = {}) =>
	`<spoken${replaces ? ' replaces="previous"' : ""}${widgetId === undefined ? "" : ` widget="${widgetId}"`}>\n${text}\n</spoken>`;
const SPOKEN = /^<spoken( replaces="previous")?(?: widget="(\d+)")?>\n([\s\S]*)\n<\/spoken>$/;
/** What was said in a message made by spokenMessage; undefined unless the whole message is so wrapped. */
export const spokenText = (message: string): string | undefined => SPOKEN.exec(message)?.[3];
/** Whether a message made by spokenMessage replaces the spoken one before it. */
export const spokenReplaces = (message: string): boolean => !!SPOKEN.exec(message)?.[1];
/** The widget a message made by spokenMessage was said about: the last one heard when the learner began to speak. */
export const spokenWidget = (message: string): number | undefined => {
	const id = SPOKEN.exec(message)?.[2];
	return id === undefined ? undefined : Number(id);
};
/** How often the page renews a call, and how long the server keeps one that is not renewed. */
export const CALL_RENEW_MS = 45_000;
export const CALL_EXPIRES_MS = 150_000;

/** Server -> client. */
export type LearnServerMessage =
	/** What the page may offer; sent first on connect. `demos`: the composer's /demo command is enabled (dev mode).
	 *  `voice`: voice calls are offered (whether or not a key is saved yet). Absent: false. */
	| { type: "learn.config"; id?: string; demos: boolean; voice?: boolean }
	/** Every workspace, most recently updated first; sent on connect and after any change. */
	| { type: "learn.workspaces"; id?: string; workspaces: WorkspaceSummary[]; root: string; /** False when the host does not let this user author courses (LearnPageOptions.canAuthor): the page hides the plan card's attachments and create button. Absent: true. */ canAuthor?: boolean; /** False when the host does not let this user leave courses (LearnPageOptions.canLeave): the page hides the "Leave course" action. Absent: true. */ canLeave?: boolean }
	/** One workspace in full; sent on learn.get (as the reply) and to every client after a change to it. */
	| { type: "learn.workspace"; id?: string; snapshot: WorkspaceSnapshot }
	/** Reply to learn.createFromPlan / learn.open / learn.newChat / learn.openPlanner: the session to switch to. */
	| { type: "learn.opened"; id?: string; workspaceId: string; sessionId: string }
	/** The principal's live sessions that are in a workspace (lobby sessions are not listed), and the cap on them per
	 *  workspace; sent on connect and to the owner whenever a session is added or removed or a planner chat gets or
	 *  loses its course. */
	| { type: "learn.chats"; id?: string; chats: { sessionId: string; workspaceId: string }[]; /** The live planner chats of courses: lobby sessions, so not in `chats` and not counted by the cap. */ planners?: { sessionId: string; workspaceId: string }[]; /** Most open chats one workspace may have (the host's `maxChatsPerWorkspace`). Absent: no cap. */ maxPerWorkspace?: number }
	/** A lobby chat's planning; sent on connect to a lobby session's client, as the reply to learn.getPlan, and to every
	 *  client after any change to that chat's plan or files (the page keeps the one for the session it shows). */
	| { type: "learn.plan"; id?: string; snapshot: PlanSnapshot }
	/** Reply to learn.run: the logged entry (the workspace snapshot that follows carries it too). */
	| { type: "learn.ran"; id?: string; widgetId: number; entry: TerminalEntry }
	/** Reply to learn.resumeSay: whether the turn answering what the learner last said is being stopped. */
	| { type: "learn.resumed"; id?: string; stopped: boolean }
	/** Reply to learn.voiceStatus, learn.setVoiceKey and learn.removeVoiceKey. `configured`: there is a key. `managed`: the
	 *  host provides it, so the page can't change it. `persisted`: false when the OS has no secure storage, so the key is
	 *  only kept until the server stops. */
	| { type: "learn.voiceStatus"; id?: string; configured: boolean; managed: true; persisted?: never }
	| { type: "learn.voiceStatus"; id?: string; configured: false; managed?: never; persisted?: never }
	| { type: "learn.voiceStatus"; id?: string; configured: true; managed?: never; persisted?: false }
	| { type: "learn.voices"; id?: string; voices: VoiceInfo[]; defaultVoiceId: string }
	/** Reply to learn.startCall: the single-use token the page opens ElevenLabs' realtime transcription socket with. */
	| { type: "learn.call"; id?: string; token: string }
	/** Reply to the other requests. */
	| { type: "learn.ok"; id?: string };

// --- the store API (packages/core/src/db.ts implements it; the tools, the page bridge and the sessions use it) ---

/** Thrown for a refused write; the message lists every problem in plain sentences (tools return it to the model,
 *  the page bridge to the page as upstream's `rejected`). */
export interface ValidationErrorLike extends Error {
	problems: string[];
}

/** What a subskill has shown toward its next level (see db.ts), and what a raise still lacks. */
export interface LevelEvidenceReport {
	/** Correct, non-placement attempts since the level last changed. */
	correct: number;
	/** Of those, unprompted (recall, review, final). */
	unprompted: number;
	edgeCase: number;
	teachBack: number;
	/** What is missing before the level may be raised by one step, as sentence fragments; [] when it suffices. */
	missing: string[];
}

/** How the tutor runs code: in the OS sandbox, without it, or not at all. */
export type CodeMode = "sandbox" | "open" | "off";

/** What the tutor's prompt says about running code and terminal exercises: how it runs code, whether terminal
 *  exercises may run in the learner's browser VM, and on the learner's own computer (never without code running). */
export type ExerciseSettings = { code: "off"; vm: boolean; hostTerminal: false } | { code: "sandbox" | "open"; vm: boolean; hostTerminal: boolean };

export interface LearnStoreApi {
	readonly home: string;
	/** <home>/workspaces: the SessionManager root. */
	readonly workspacesRoot: string;
	close(): void;

	/** The folder holding an owner's workspaces (and serving as their lobby); created on demand. No owner: `workspacesRoot`. */
	rootOf(owner?: string): string;
	/** `{}` when `dir` is `workspacesRoot`, `{ owner }` when it is an owner's root, undefined for any other folder. */
	lobbyOwner(dir: string): { owner?: string } | undefined;
	/** One owner's workspaces; without an owner, all of them. */
	listWorkspaces(owner?: string): WorkspaceSummary[];
	workspace(id: string): WorkspaceSummary | undefined;
	/** The workspace whose folder is `dir` (a session's cwd), if any. */
	workspaceByDir(dir: string): WorkspaceSummary | undefined;
	dirOf(id: string): string;
	/** <dirOf(id)>/scratch: where the tutor runs code and terminal exercises run. */
	scratchDir(id: string): string;
	createWorkspace(input: { name: string; goal?: string; target?: Level; owner?: string }): WorkspaceSummary;
	updateWorkspace(id: string, patch: { name?: string; goal?: string; target?: Level }): WorkspaceSummary;
	/** Change the target level (4 or 5) in the placement or learning phase; refused otherwise. */
	setTarget(id: string, target: TargetLevel): WorkspaceSummary;
	snapshot(id: string): WorkspaceSnapshot;
	/** The ouroboros session last used for the workspace, to resume. */
	lastSession(id: string): string | undefined;
	setLastSession(id: string, sessionId: string): void;
	/** One owner's open lobby chats, oldest first; `viewed`: the chat their page showed last. Without an owner, only the
	 *  chats of no owner (not everyone's). None of the lobby chat methods calls subscribe's listeners. */
	lobbyChats(owner?: string): { sessionId: string; viewed: boolean }[];
	/** Records an open lobby chat. A chat already recorded is left as it is, since reopening it adds it again. */
	addLobbyChat(sessionId: string, owner?: string): void;
	removeLobbyChat(sessionId: string): void;
	/** `owner`'s page shows session `sessionId`: their lobby chat of that id is the viewed one and no other of theirs is
	 *  (a session that is not a lobby chat leaves none viewed). */
	setViewedSession(sessionId: string, owner?: string): void;
	/** The exercise settings the tutor's recorded system prompt (or its latest settings note) in that Claude conversation
	 *  reflects; undefined when none was recorded (a chat from before this, a fork). */
	promptSettings(claudeSessionId: string): ExerciseSettings | undefined;
	setPromptSettings(claudeSessionId: string, settings: ExerciseSettings): void;

	listReferences(id: string): Reference[];
	addFile(id: string, input: { name: string; mimeType?: string; data: Uint8Array }): Reference;
	addNote(id: string, input: { title: string; text: string }): Reference;
	addLink(id: string, input: { url: string; title?: string }): Reference;
	removeReference(id: string, referenceId: number): void;

	/** A workspace's content (settings, skill map without progress, references in order) to copy it; see LearnStore. */
	exportWorkspace(id: string): WorkspaceContent;
	/** Builds a new workspace for `owner` from exported content, all or nothing (phase setup, no plan). */
	importWorkspace(content: WorkspaceContent, owner?: string): WorkspaceSummary;
	/** Deletes a workspace with its folder, progress, references, widgets and terminal log; a plan that made it
	 *  stays, no longer linked to it. Throws when there is no such workspace, or (with `owner`) it is not theirs. */
	deleteWorkspace(id: string, owner?: string): void;

	setPhase(id: string, phase: Phase, by: "learner" | "tutor"): void;

	skillMap(id: string): SkillMap | undefined;
	/** Replaces the map; subskills whose id is kept keep their level and history. */
	/** `technical`, when given, sets WorkspaceSummary.technical. */
	saveSkillMap(id: string, input: { topic: string; technical?: boolean; subskills: { id: string; name: string; description: string; branch?: string }[] }): SkillMap;
	setFocus(id: string, subskillId: string | undefined): void;
	/** The evidence the subskill has toward its next level; undefined when it is not in the map. */
	evidenceFor(id: string, subskillId: string): LevelEvidenceReport | undefined;
	/** Enforces the evidence rules (see db.ts); throws a ValidationErrorLike naming what is missing. */
	setLevel(id: string, subskillId: string, level: Level, reason: string): Subskill;

	/** Supersedes the workspace's open widgets, then stores this one as open. answerKey is kept from the page. */
	showWidget(id: string, input: { payload: WidgetPayload; answerKey?: Record<string, string>; sessionId?: string; toolUseId?: string }): Widget;
	widget(id: string, widgetId: number): Widget | undefined;
	/** The answer key the tutor gave, for its own grading. */
	answerKey(id: string, widgetId: number): Record<string, string> | undefined;
	listWidgets(id: string, opts?: { status?: WidgetStatus }): Widget[];
	/** `verify`: a "vm" terminal exercise's verify run, as the page reported it with the submission (kept as Widget.verifyResult). */
	submitWidget(id: string, widgetId: number, answers: Answers, verify?: VmScriptResult): Widget;
	/** Stores how an open "vm" terminal exercise's setup went in the page: only the first report is kept. Returns whether
	 *  this one was the first (and is now Widget.setupResult). Refused for any other widget or one not open. */
	setVmSetup(id: string, widgetId: number, result: VmScriptResult): boolean;
	/** Records the grades (and one attempt per graded question per subskill it tests), marks the widget graded. `revise`:
	 *  replaces the grades of a graded one and the verdicts of its attempts, in place (the rest of a spoken answer came in
	 *  after grading). Only for the question or exercise graded last in its chat, answered without the on-screen form. */
	gradeWidget(id: string, widgetId: number, input: { grades: Grade[]; summary?: string; revise?: boolean }): Widget;

	/** Logs a command of an open terminal exercise (refused for any other widget, or past MAX_TERMINAL_ENTRIES);
	 *  assigns seq and ranAt. */
	addTerminalEntry(id: string, widgetId: number, entry: Omit<TerminalEntry, "seq" | "ranAt">): TerminalEntry;
	/** A widget's command log, oldest first ([] for none). */
	terminalLog(id: string, widgetId: number): TerminalEntry[];

	recordAttempt(id: string, input: { subskillId: string; check: Check; verdict: Verdict; note?: string }): Attempt;
	attempts(id: string, opts?: { subskillId?: string; limit?: number }): Attempt[];
	addMisconception(id: string, input: { subskillId?: string; text: string }): Misconception;
	resolveMisconception(id: string, misconceptionId: number): void;

	/** Called after every write, with the workspace id (undefined for a change to the workspace list only). */
	subscribe(fn: (workspaceId: string | undefined, owner?: string) => void): () => void;

	// course plans (lobby sessions; a session id must match /^[A-Za-z0-9_-]{1,100}$/, else these throw)
	plan(sessionId: string): CoursePlan | undefined;
	/** Saves a revision (validated like a skill map: MIN..MAX_SUBSKILLS, unique slug ids; target 4 or 5). Once the course
	 *  exists it is a proposal: the course changes only with updateFromPlan. */
	savePlan(sessionId: string, input: { name: string; goal: string; target: TargetLevel; topic: string; technical: boolean; subskills: PlannedSubskill[]; notes?: string }, owner?: string): CoursePlan;
	/** <home>/drafts/<sessionId>. */
	draftDir(sessionId: string): string;
	listDraftFiles(sessionId: string): DraftFile[];
	/** Refused past MAX_REFERENCES files (with the course's references, once it exists), or over MAX_REFERENCE_BYTES. A name already taken
	 *  gets a numbered one ("notes-2.md"). */
	addDraftFile(sessionId: string, input: { name: string; data: Uint8Array }, owner?: string): DraftFile;
	/** Also forgets the sent files that became it (see addChatFile), so sending one again adds it again. */
	removeDraftFile(sessionId: string, name: string, owner?: string): void;
	/** Adds a file sent with a chat message (`path`: where the message saved it) to the draft files, once per path. A file
	 *  that can't be read or is refused is recorded with the reason instead of throwing, and tried again on the next call. */
	addChatFile(sessionId: string, input: { name: string; path: string }, owner?: string): void;
	chatFiles(sessionId: string): ChatFile[];
	/** Replaces an attached .zip with the files in it (folders flattened into the names) and returns them. All or none:
	 *  refused when the files do not fit the limits, and then the archive stays. */
	extractDraftArchive(sessionId: string, name: string, owner?: string): Promise<DraftFile[]>;
	/** Extracts a .zip among the file references of the plan's course into the draft files and returns those, all or none.
	 *  The reference stays: a course changes only with updateFromPlan. */
	extractReferenceArchive(sessionId: string, referenceId: number, owner?: string): Promise<DraftFile[]>;
	planSnapshot(sessionId: string): PlanSnapshot;
	/** Creates the workspace from the plan (name, goal, target; the subskills as its skill map with `technical`; the
	 *  draft files as file references, then the draft folder is removed) and records its id on the plan. Phase stays
	 *  setup. Refused without a plan or when it was already created. */
	createFromPlan(sessionId: string): WorkspaceSummary;
	/** Applies the proposed revision (if any) and the draft files to the plan's course, all or nothing: name, goal, target,
	 *  technical and the skill map (kept subskill ids keep level and history, the others are dropped), and the files as
	 *  references. A complete course with a subskill below the target goes back to learning. Refused without a course or
	 *  anything to apply; a revision also when the skill map changed since it was saved, in the final phase, or when an
	 *  open or submitted widget tests a subskill it drops. */
	updateFromPlan(sessionId: string): WorkspaceSummary;
	/** Makes lobby session `sessionId` (without a plan) the planner chat of workspace `id`, its plan mirroring the course. */
	linkPlanner(sessionId: string, id: string): LinkedCoursePlan;
	/** The planner chats of a workspace (session ids, live or not), the most recently used first. */
	plannersOf(id: string): string[];

	// what changed in a course in progress, for its tutor
	/** The changes logged after change `after` (0: all), oldest first. Nothing is logged in the setup phase. */
	courseChanges(id: string, after: number): CourseChange[];
	/** The id of the latest change a Claude conversation's tutor was told about; undefined when none was recorded. */
	seenCourseChange(claudeSessionId: string): number | undefined;
	setSeenCourseChange(claudeSessionId: string, changeId: number): void;
	/** Called after every change to a lobby session's plan or draft files, with its session id. */
	subscribePlans(fn: (sessionId: string, owner?: string) => void): () => void;
}
