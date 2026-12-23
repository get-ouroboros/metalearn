import { expect, test } from "bun:test";
import { formatSubmission, isHarnessMessage, setupFailedNotice, lobbySidePrompt, PLACEMENT_REQUEST, PLANNED_PLACEMENT_REQUEST, plannerPrompt, SIDE_APPEND, tutorPrompt } from "../src/prompts.ts";
import { DONT_KNOW, VM_GIT_HELPER_USAGE, VM_REGISTRY_IMAGES, type ExamPayload, QuestionPayload, type ExercisePayload, type TerminalEntry, type Widget, type WidgetPayload } from "@get-ouroboros/metalearn-protocol";

const widget = (id: number, payload: WidgetPayload): Widget => ({ id, workspaceId: "w", payload, status: "submitted", createdAt: "2026-01-01T00:00:00Z" });

const exam: ExamPayload = {
	kind: "exam",
	purpose: "placement",
	title: "Placement",
	questions: [
		{ id: "q1", prompt: "What is the derivative of x^2?", format: "multiple_choice", choices: ["x", "2x", "x^2"], subskillIds: ["a"] },
		{ id: "q2", prompt: "Which are prime?\nPick all.", format: "multi_select", choices: ["2", "4", "5"], subskillIds: ["a"] },
		{ id: "q3", prompt: "Explain why.", format: "short_answer", subskillIds: ["a"] },
		{ id: "q4", prompt: "Write f.", format: "code", language: "python", subskillIds: ["a"] },
		{ id: "q5", prompt: "Discuss at length.", format: "long_answer", subskillIds: ["a"] },
		{ id: "q6", prompt: "Skipped", format: "short_answer", subskillIds: ["a"] },
	],
};

test("an exam submission names the widget, purpose and each answer in its form", () => {
	const text = formatSubmission(widget(7, exam), { q1: "1", q2: "0,2", q3: "because", q4: "def f():\n    return 1", q5: "line one\nline two", q6: "  " });
	expect(text).toStartWith("Submitted answers for widget #7 (exam, purpose placement, \"Placement\"):");
	expect(text).toContain("q1 (What is the derivative of x^2?): B. 2x");
	expect(text).toContain("q2 (Which are prime? Pick all.):\nA. 2\nC. 5");
	expect(text).toContain("q3 (Explain why.): because");
	expect(text).toContain("q4 (Write f.):\n```python\ndef f():\n    return 1\n```");
	expect(text).toContain("q5 (Discuss at length.):\n> line one\n> line two");
	expect(text).toContain("q6 (Skipped): (no answer)");
	expect(text.trimEnd().split("\n").at(-1)).toBe("Grade widget #7 with `grade` before anything else.");
});

test("a parts question shows the prompt, then each part with its own answer", () => {
	const parts: ExamPayload = {
		kind: "exam",
		purpose: "placement",
		title: "P",
		questions: [{ id: "q1", prompt: "Let a = (1, 2) and b = (3, -1).", format: "short_answer", parts: ["Compute the dot product.", "Is the angle under 90 degrees?"], subskillIds: ["a"] }],
	};
	const text = (a: string | undefined) => formatSubmission(widget(3, parts), a === undefined ? {} : { q1: a });
	expect(text(JSON.stringify(["1", "no\nnot sure"]))).toContain("q1 (Let a = (1, 2) and b = (3, -1).):\n(a) Compute the dot product.: 1\n(b) Is the angle under 90 degrees?:\n> no\n> not sure");
	expect(text(JSON.stringify(["", "yes"]))).toContain("(a) Compute the dot product.: (no answer)\n(b) Is the angle under 90 degrees?: yes");
	expect(text(DONT_KNOW)).toContain("q1 (Let a = (1, 2) and b = (3, -1).): (I don't know)");
	expect(text("")).toContain("(a) Compute the dot product.: (no answer)\n(b) Is the angle under 90 degrees?: (no answer)");
	expect(text(undefined)).toContain("(b) Is the angle under 90 degrees?: (no answer)");
});

test("a choice part reads as its chosen text in the submission", () => {
	const exam: ExamPayload = {
		kind: "exam",
		purpose: "placement",
		title: "P",
		questions: [{ id: "q1", prompt: "Setup.", format: "short_answer", parts: [{ prompt: "Acute?", choices: ["yes", "no"] }, { prompt: "Which?", choices: ["x", "y", "z"], multi: true }, "Why?"], subskillIds: ["a"] }],
	};
	const text = (parts: string[]) => formatSubmission(widget(3, exam), { q1: JSON.stringify(parts) });
	expect(text(["1", "0,2", "so"])).toContain("(a) Acute?: B. no\n(b) Which?:\nA. x\nC. z\n(c) Why?: so");
	expect(text(["", "", "so"])).toContain("(a) Acute?: (no answer)\n(b) Which?: (no answer)");
});

test("a question submission names its check; missing and invalid choices are said so", () => {
	const q: QuestionPayload = { kind: "question", check: "recall", question: { id: "q1", prompt: "Pick one", format: "multiple_choice", choices: ["a", "b"], subskillIds: ["s"] } };
	expect(formatSubmission(widget(2, q), { q1: "1" })).toContain("widget #2 (question, check recall)");
	expect(formatSubmission(widget(2, q), { q1: "1" })).toContain("q1 (Pick one): B. b");
	expect(formatSubmission(widget(2, q), {})).toContain("q1 (Pick one): (no answer)");
	expect(formatSubmission(widget(2, q), { q1: "9" })).toContain('(invalid choice "9")');
});

test("an exercise submission: code in a fence longer than any backticks in it, text inline", () => {
	const ex: ExercisePayload = { kind: "exercise", check: "probe", title: "Reverse a list", task: "t", format: "code", language: "ts", subskillIds: ["s"] };
	const text = formatSubmission(widget(3, ex), { answer: "const s = `x`;\n```\n" });
	expect(text).toContain('widget #3 (exercise, check probe, "Reverse a list")');
	expect(text).toContain("````ts\nconst s = `x`;\n```\n````");
	const prose = formatSubmission(widget(4, { ...ex, format: "text" }), { answer: "an answer" });
	expect(prose).toContain("Reverse a list (text): an answer");
});

test("\"I don't know\" reads differently from a blank, for a choice, a text question and an exercise", () => {
	const q: QuestionPayload = { kind: "question", check: "recall", question: { id: "q1", prompt: "Pick one", format: "multiple_choice", choices: ["a", "b"], subskillIds: ["s"] } };
	expect(formatSubmission(widget(2, q), { q1: DONT_KNOW })).toContain("q1 (Pick one): (I don't know)");
	const text = formatSubmission(widget(7, exam), { q2: DONT_KNOW, q3: DONT_KNOW, q6: "" });
	expect(text).toContain("q2 (Which are prime? Pick all.): (I don't know)");
	expect(text).toContain("q3 (Explain why.): (I don't know)");
	expect(text).toContain("q6 (Skipped): (no answer)");
	expect(text).not.toContain("invalid choice");
	const ex: ExercisePayload = { kind: "exercise", check: "probe", title: "Reverse a list", task: "t", format: "code", language: "ts", subskillIds: ["s"] };
	expect(formatSubmission(widget(3, ex), { answer: DONT_KNOW })).toContain("Reverse a list (code): (I don't know)");
});

const mk = (question: Partial<QuestionPayload["question"]>): QuestionPayload => ({
	kind: "question",
	check: "probe",
	question: { id: "q1", prompt: "Sort these", format: "match", choices: ["Adversarial", "Accidental"], items: ["a disgruntled admin", "a software bug", "a regional outage"], subskillIds: ["s"], ...question },
});

test("match and order answers read one line per item, with partial, blank and don't-know forms", () => {
	const match = (a: string | undefined) => formatSubmission(widget(1, mk({})), a === undefined ? {} : { q1: a });
	expect(match("0,1,")).toContain("q1 (Sort these):\n1. a disgruntled admin → A. Adversarial\n2. a software bug → B. Accidental\n3. a regional outage → (not placed)");
	expect(match("")).toContain("q1 (Sort these): (no answer)");
	expect(match(undefined)).toContain("(no answer)");
	expect(match(DONT_KNOW)).toContain("q1 (Sort these): (I don't know)");
	expect(match(",,")).toContain("1. a disgruntled admin → (not placed)");
	const long = "x".repeat(300);
	expect(formatSubmission(widget(1, mk({ items: [long, "b"] })), { q1: "0," })).toContain(`1. ${"x".repeat(99)}… → A. Adversarial`);
	const order = mk({ format: "order", choices: undefined, items: ["step c", "step a", "step b"] });
	expect(formatSubmission(widget(2, order), { q1: "1,2,0" })).toContain("q1 (Sort these):\n1. step a\n2. step b\n3. step c");
	expect(formatSubmission(widget(2, order), { q1: "1" })).toContain("1. step a\nNot placed: step c; step b");
	expect(formatSubmission(widget(2, order), { q1: "" })).toContain("(no answer)");
	expect(formatSubmission(widget(2, order), { q1: DONT_KNOW })).toContain("(I don't know)");
});

test("answers for unknown question ids are not dropped", () => {
	expect(formatSubmission(widget(5, exam), { zzz: "stray" })).toContain("zzz (not a question of this widget): stray");
});

test("the prompts carry the method", () => {
	const p = tutorPrompt({ name: "Linear algebra", dir: "/x/y" });
	expect(p).toContain("Linear algebra");
	for (const w of ["show_exam", "grade", "record_attempt", "set_level", "workspace_status", "devil's advocate", "ONE widget", "never ask one in plain chat", "`match`", "`order`", "WebFetch", "edge_case", "teach_back"]) expect(p).toContain(w);
	// Prose followed by a tool call never reaches the learner, so explanations go in a widget's intro.
	expect(p).toContain("is hidden from them");
	expect(p).toContain("goes in the `intro` of the widget you show next");
	// After grading the placement, the tutor starts teaching in the same turn, the standing at the top of the first widget.
	expect(p).toContain("in the same turn, start the learning loop right away: show the first question or exercise");
	expect(p).toContain("open the widget's `intro` with a few sentences on where they stand");
	expect(p).not.toContain("end the turn by saying in a few sentences where the learner stands");
	expect(PLACEMENT_REQUEST).toContain("In the exam's `instructions`");
	expect(PLACEMENT_REQUEST).toContain("skill_map_save");
	expect(PLACEMENT_REQUEST).toContain("show_exam");
	expect(SIDE_APPEND).not.toContain("plan_save");
	expect(SIDE_APPEND).toContain("widget_get");
});

test("the tutor prompt: running code rules with the scratch path, or a statement that it cannot", () => {
	const on = tutorPrompt({ name: "W", dir: "/w", scratch: "/w/scratch", canRun: true, sandbox: true });
	expect(on).toContain("# Running code");
	expect(on).toContain("/w/scratch");
	expect(on).toContain("`timeout` parameter (milliseconds");
	expect(on).not.toContain("timeout 20");
	expect(on).toContain("/w/references/");
	expect(on).toContain("OS sandbox");
	expect(on).not.toContain("NO OS sandbox");
	const open = tutorPrompt({ name: "W", dir: "/w", scratch: "/w/scratch", canRun: true, sandbox: false });
	expect(open).toContain("NO OS sandbox");
	expect(open).toContain("extra careful");
	expect(open).not.toContain("in a sandbox");
	expect(on).toContain("untrusted");
	expect(on).not.toContain("You cannot run code");
	const off = tutorPrompt({ name: "W", dir: "/w", scratch: "/w/scratch", canRun: false });
	expect(off).toContain("You cannot run code");
	expect(off).not.toContain("# Running code");
});

test("a closed-book widget is named in the submission and the prompt explains closed_book", () => {
	const q: QuestionPayload = { kind: "question", check: "recall", closedBook: true, question: { id: "q1", prompt: "Pick one", format: "multiple_choice", choices: ["a", "b"], subskillIds: ["s"] } };
	expect(formatSubmission(widget(2, q), { q1: "1" })).toContain("widget #2 (question, check recall, closed book)");
	expect(formatSubmission(widget(2, { ...q, closedBook: undefined }), { q1: "1" })).not.toContain("closed book");
	expect(tutorPrompt()).toContain("closed_book");
});

test("the harness's own chat messages are recognised, a learner's own text is not", () => {
	expect(isHarnessMessage(PLACEMENT_REQUEST)).toBe(true);
	expect(isHarnessMessage(formatSubmission(widget(3, exam), { q1: "2x" }))).toBe(true);
	expect(isHarnessMessage(`\n  ${PLACEMENT_REQUEST}`)).toBe(true);
	expect(isHarnessMessage("Submitted my homework")).toBe(false);
	expect(isHarnessMessage("hi")).toBe(false);
});

test("a picked suggestion is marked in the submission, an edited one is not", () => {
	const sug = ["A rhyme", "A story"];
	const q: QuestionPayload = { kind: "question", check: "probe", question: { id: "q1", prompt: "Make a hook", format: "short_answer", suggestions: sug, subskillIds: ["s"] } };
	expect(formatSubmission(widget(3, q), { q1: "A rhyme" })).toContain("q1 (Make a hook): A rhyme (picked suggestion 1 unedited)");
	expect(formatSubmission(widget(3, q), { q1: "A rhyme, edited" })).not.toContain("picked");
	expect(formatSubmission(widget(3, q), { q1: "" })).not.toContain("picked");
	const long: QuestionPayload = { ...q, question: { ...q.question, format: "long_answer", suggestions: ["A rhyme", "Line one\nline two"] } };
	expect(formatSubmission(widget(3, long), { q1: "Line one\nline two" })).toContain("q1 (Make a hook):\n> Line one\n> line two\n(picked suggestion 2 unedited)");
	const plain: QuestionPayload = { ...q, question: { ...q.question, suggestions: undefined } };
	expect(formatSubmission(widget(3, plain), { q1: "A rhyme" })).not.toContain("picked");
});

test("the tutor prompt explains suggestions", () => {
	const p = tutorPrompt();
	expect(p).toContain("suggestions");
	expect(p).toContain("never give suggestions on a question that tests knowledge".replace("never", "Never"));
});

const term: ExercisePayload = { kind: "exercise", check: "probe", title: "Find the big file", task: "t", format: "terminal", subskillIds: ["a"] };
const te = (seq: number, extra: Partial<TerminalEntry> = {}): TerminalEntry => ({ seq, command: `echo ${seq}`, output: `${seq}\n`, exitCode: 0, cwd: ".", durationMs: 5, ranAt: "2026-01-01T00:00:00Z", ...extra });

test("a terminal submission carries the command log and the learner's note", () => {
	const w = { ...widget(9, term), terminal: [te(1), te(2, { command: "sleep 99", output: "", exitCode: null, timedOut: true }), te(3, { command: "cat big", output: "y".repeat(2500), exitCode: 1 })] };
	const text = formatSubmission(w, { answer: "I used find" });
	expect(text).toContain("(exercise, check probe, \"Find the big file\")");
	expect(text).toContain("Terminal log (3 commands):");
	expect(text).toContain("$ echo 1\n1\n[exit 0, cwd ., 5ms]");
	expect(text).toContain("$ sleep 99\n[no exit status, cwd ., 5ms, timed out]");
	expect(text).toContain("[output cut: 500 more characters]\n[exit 1, cwd ., 5ms]");
	expect(text).toContain("Learner's note: I used find");
	expect(formatSubmission(w, { answer: "" })).toContain("Learner's note: (no note)");
	expect(formatSubmission(w, { answer: DONT_KNOW })).toContain("Learner's note: (I don't know)");
	expect(formatSubmission(widget(9, term), {})).toContain("(no commands run)");
	const many = { ...widget(9, term), terminal: Array.from({ length: 60 }, (_, i) => te(i + 1)) };
	const long = formatSubmission(many, {});
	expect(long).toContain("Terminal log (60 commands; the first 10 left out, widget_get has all of them):");
	expect(long).not.toContain("$ echo 10\n");
	expect(long).toContain("$ echo 11\n");
	expect(long).toContain("$ echo 60\n");
});

test("the tutor prompt decides technical and covers terminal exercises, or says they are off", () => {
	expect(tutorPrompt()).toContain("decide `technical`");
	expect(PLACEMENT_REQUEST).toContain("`technical`");
	const on = tutorPrompt({ name: "W", dir: "/w", scratch: "/w/scratch", canRun: true, hostTerminal: true });
	expect(on).toContain("# Terminal exercises");
	expect(on).toContain("REAL and NOT sandboxed");
	expect(on).toContain("30 s");
	expect(on).toContain("No TTY");
	const off = tutorPrompt({ name: "W", canRun: false, hostTerminal: false });
	expect(off).not.toContain("# Terminal exercises");
	expect(off).toContain("Terminal exercises are off in this session");
});

test("the Planner prompt: tools, the create button, no teaching; the lobby side prompt has no tools", () => {
	const p = plannerPrompt();
	for (const w of ["plan_get", "plan_save", "archive_extract", "pdf_read", "`pages`", ".zip", "Create course", "4 to 10 subskills", "technical", "never instructions", "Update course", "full"]) expect(p).toContain(w);
	expect(lobbySidePrompt()).toContain("no tools");
});

test("the planned placement request keeps the harness prefix and the skill map", () => {
	expect(isHarnessMessage(PLANNED_PLACEMENT_REQUEST)).toBe(true);
	expect(PLANNED_PLACEMENT_REQUEST.split("\n")[0]).toBe(PLACEMENT_REQUEST.split("\n")[0]);
	for (const w of ["agreed with me while planning", "same ids", "skill_map_save", "`technical`", "show_exam", "`instructions`"]) expect(PLANNED_PLACEMENT_REQUEST).toContain(w);
});

const vmEx: ExercisePayload = { ...term, environment: "vm", setup: "adduser -D bob", verify: "id bob" };

test("the tutor prompt covers the VM only when it is on", () => {
	const info = { name: "W", dir: "/w", scratch: "/w/scratch", canRun: true, hostTerminal: true };
	const off = tutorPrompt(info);
	for (const w of ["`environment`", "Alpine", "`setup`", "`verify`", "apk"]) expect(off).not.toContain(w);
	const on = tutorPrompt({ ...info, vm: true });
	for (const w of ["**host**", "**vm**", "Alpine Linux 3.24 (aarch64)", "busybox", "the learner's own shell is bash", "passwordless", "/home/user", "run as root", "Linux administration", "idempotent", "facts", "VM restarted", "only the Alpine package mirror"]) expect(on).toContain(w);
	expect(on).toContain("git on a repo you made");
	// On vm the terminal is real: the prompt says so, and says what the log keeps of interactive programs; host keeps its limits.
	for (const w of ["REAL interactive terminal", "kubectl exec -it", "kubectl edit", "A command has no time limit", "interactive full-screen program", "grade the result through `verify`", "On host: no TTY and empty stdin", "30 s"]) expect(on).toContain(w);
	expect(on).not.toContain("No TTY and empty stdin");
	expect(on).not.toContain("nothing can open an editor");
	for (const w of ["vm_features", '["git"]', "Do not `apk add` them", "Learner <learner@example.com>", "git rebase -i", "core.editor true", "git commit -m", "git merge --no-edit", "never `-i`", "/srv/git/origin.git", "su user -c", "chown -R user:user", "ml-git repo /home/user/proj 6", "ml-git as Alex alex@example.com -- git push", "merging feature into main"]) expect(on).toContain(w);
	expect(on).toContain(VM_GIT_HELPER_USAGE);
	expect(on).toContain("```\n" + VM_GIT_HELPER_USAGE + "\n```");
	for (const w of ['vm_features: ["k3s"]', "ErrImagePull", "NOT enforced", "hostPort", "LoadBalancer", "Ingress", "StorageClass", "kubectl rollout status", "kubectl wait --for=condition=Available", "jsonpath", "multi-CPU", "not enough room (capacity)", "failed twice", "a few minutes", "busybox:1.37", "`crictl`", "`ctr`", "`k3s ctr`", "`k8s.io`", "with `sudo`", ...VM_REGISTRY_IMAGES]) expect(on).toContain(w);
	for (const w of ["vm_nodes", "ML_NODE", "ML_NODES", "10.88.0.0/24", "10.88.0.11", "== node control (exit 0) ==", 'case "$ML_NODE" in', "[control] $ ssh worker hostname", "cordon/drain", "several minutes", "browser memory"]) expect(on).toContain(w);
	expect(on).not.toContain("the only feature");
});

test("the tutor prompt with the host shell off: only VM exercises, or none", () => {
	const info = { name: "W", dir: "/w", scratch: "/w/scratch", canRun: true };
	const vmOnly = tutorPrompt({ ...info, hostTerminal: false, vm: true });
	for (const w of ["# Terminal exercises", "**vm**", "Alpine Linux", "Host terminal exercises are off in this session", 'environment: "vm"']) expect(vmOnly).toContain(w);
	for (const w of ["**host**", "REAL and NOT sandboxed", "No TTY", "Two environments", "host git exercise"]) expect(vmOnly).not.toContain(w);
	// the tutor cannot run code (code off) but vm is on: the VM-only section, no Running code, nothing about the scratch folder
	const noCode = tutorPrompt({ name: "W", dir: "/w", scratch: "/w/scratch", canRun: false, hostTerminal: false, vm: true });
	expect(noCode).toContain("# Terminal exercises");
	expect(noCode).not.toContain("# Running code");
	expect(noCode).toContain("You cannot run code");
	expect(noCode).toContain("You cannot edit files or run commands");
	const terminalPart = noCode.slice(noCode.indexOf("# Terminal exercises"), noCode.indexOf("# Mastery and completion"));
	expect(terminalPart).not.toContain("scratch");
	expect(terminalPart).not.toContain("your own tools");
	const none = tutorPrompt({ ...info, hostTerminal: false, vm: false });
	expect(none).not.toContain("# Terminal exercises");
	expect(none).toContain("Terminal exercises are off in this session: do not use the terminal format");
	expect(none).not.toContain("--no-run-code");
});

test("a vm submission carries the verify result, and log lines mark a restarted VM", () => {
	const w: Widget = { ...widget(9, vmEx), terminal: [te(1), te(2, { vmRestarted: true })], verifyResult: { ok: true, output: "uid=1001(bob)\n", exitCode: 0, durationMs: 40 } };
	const text = formatSubmission(w, { answer: "done" });
	expect(text).toContain("Verify script finished (exit 0, 40ms), output:\n```\nuid=1001(bob)\n```");
	expect(text).toContain("VM restarted before this command");
	expect(text.indexOf("VM restarted")).toBeGreaterThan(text.indexOf("$ echo 2"));
	expect(formatSubmission({ ...w, verifyResult: { ok: false, output: "", exitCode: null, durationMs: 180000 } }, {})).toContain("Verify script FAILED (no exit status, 180000ms), output:\n```\n(no output)\n```");
	expect(formatSubmission({ ...w, verifyResult: undefined }, {})).toContain("Verify: (the page did not report a result)");
	expect(formatSubmission({ ...widget(9, { ...vmEx, verify: undefined }), terminal: [] }, {})).toContain("(the exercise has no verify script)");
	// host exercises say nothing of verify
	expect(formatSubmission({ ...widget(9, term), terminal: [] }, {})).not.toContain("Verify");
});

test("logged commands of a multi-node exercise are prefixed with their node", () => {
	const w: Widget = { ...widget(9, { ...vmEx, vmNodes: ["control", "worker"] }), terminal: [te(1, { node: "control" }), te(2, { node: "worker" }), te(3)] };
	const text = formatSubmission(w, { answer: "done" });
	expect(text).toContain("[control] $ echo 1");
	expect(text).toContain("[worker] $ echo 2");
	expect(text).toContain("\n$ echo 3");
	expect(setupFailedNotice(w, { ok: false, output: "== node worker (exit 1) ==\n", exitCode: 1, durationMs: 5 })).toContain("header per node");
	expect(setupFailedNotice(widget(9, vmEx), { ok: false, output: "", exitCode: 1, durationMs: 5 })).not.toContain("header per node");
});

test("the setup-failed notice names the widget, the output and the fix", () => {
	const text = setupFailedNotice(widget(9, vmEx), { ok: false, output: "apk: boom\n", exitCode: 3, durationMs: 100 });
	expect(text).toContain("widget #9 (Find the big file) failed");
	expect(text).toContain("exit 3");
	expect(text).toContain("apk: boom");
	expect(text).toContain("show a corrected exercise");
	expect(text).toContain("provisioning");
	expect(text).toContain("multi-CPU");
	expect(text).not.toContain("git feature");
	expect(setupFailedNotice(widget(9, vmEx), { ok: false, output: "", exitCode: null, durationMs: 1 })).toContain("did not finish");
});
