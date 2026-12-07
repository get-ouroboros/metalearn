<script setup lang="ts">
import { ref } from "vue";
import { withBase } from "vitepress";

const installCmd = "curl -fsSL https://get-ouroboros.github.io/metalearn/install.sh | sh";
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;

async function copy() {
	try {
		await navigator.clipboard.writeText(installCmd);
		copied.value = true;
		clearTimeout(timer);
		timer = setTimeout(() => (copied.value = false), 1800);
	} catch {
		/* clipboard unavailable: the command stays selectable */
	}
}

// The skill-map ladder: levels 0 to 5, earned one step at a time.
const levels = [
	{ n: 0, label: "unaware" },
	{ n: 1, label: "" },
	{ n: 2, label: "" },
	{ n: 3, label: "" },
	{ n: 4, label: "independent" },
	{ n: 5, label: "can teach it" },
];

const features = [
	{
		kicker: "Your material",
		title: "A workspace built from your own references.",
		body: "Create a workspace for what you want to learn and why, then upload files, paste notes or add links. The tutor reads them as data and teaches from them.",
		link: "/guide/how-it-works",
		cta: "The flow",
	},
	{
		kicker: "Placement",
		title: "A quiz first, so nothing you know is retaught.",
		body: "The tutor breaks the topic into subskills and sets a placement exam from easy to hard. Blanks and \"I don't know\" are fine. Nothing is taught until it is graded.",
		link: "/guide/how-it-works",
		cta: "How placement works",
	},
	{
		kicker: "Socratic",
		title: "A tutor that asks instead of lecturing.",
		body: "Questions make you predict, explain and apply. A wrong answer gets a narrower question, not the answer. A direct explanation comes only after a few failed attempts.",
		link: "/guide/how-it-works",
		cta: "How it teaches",
	},
	{
		kicker: "Evidence",
		title: "Levels are earned, and the harness enforces it.",
		body: "A level goes up one step at a time, and each step needs two or more correct checks, at least one of them unprompted. The tutor can't skip ahead: the harness refuses.",
		link: "/guide/how-it-works#levels-are-earned-enforced-by-the-harness",
		cta: "The rules",
	},
	{
		kicker: "Widgets",
		title: "Exams, questions, exercises and a real terminal.",
		body: "Every question is an interactive widget in the chat: multiple choice, match, order, short and long answers, code. Technical topics can get terminal exercises in a real shell.",
		link: "/guide/running-code",
		cta: "Running code",
	},
	{
		kicker: "Closed book",
		title: "Tests with the earlier conversation hidden.",
		body: "For unprompted checks and every final exam, the page hides the earlier conversation until you submit, so you can't scroll to the answer and the tutor can't hint.",
		link: "/guide/how-it-works#closed-book-tests",
		cta: "Closed-book tests",
	},
	{
		kicker: "Local",
		title: "It runs on your machine, with your Claude login.",
		body: "A local server on 127.0.0.1 and a local database. Your data lives in ~/.metalearn. Uses your Claude Code login or ANTHROPIC_API_KEY; Claude models only.",
		link: "/guide/storage",
		cta: "Storage & privacy",
	},
];
</script>

<template>
	<div class="ml">
		<section class="hero">
			<p class="eyebrow">metalearn</p>
			<h1>
				A tutor that <em>asks</em>,<br />
				and a harness that checks.
			</h1>
			<p class="lede">
				A Socratic learning harness with a local web UI: bring your own references, take a placement quiz,
				and learn from a tutor that makes you predict, explain and apply, raising a level only on evidence.
			</p>

			<div class="install">
				<code><span class="prompt" aria-hidden="true">$</span>{{ installCmd }}</code>
				<button type="button" class="copy" :class="{ done: copied }" @click="copy">
					{{ copied ? "Copied" : "Copy" }}
				</button>
				<span class="sr" role="status" aria-live="polite">{{ copied ? "Copied to clipboard" : "" }}</span>
			</div>
			<p class="platform">macOS (Apple Silicon) · Linux (x86_64) · needs a Claude Code login or ANTHROPIC_API_KEY</p>

			<div class="actions">
				<a class="btn primary" :href="withBase('/guide/getting-started')">Get started</a>
				<a class="btn" href="https://github.com/get-ouroboros/metalearn">GitHub</a>
			</div>

			<ol class="ladder" aria-label="Skill levels, 0 to 5, earned one step at a time">
				<li v-for="l in levels" :key="l.n" :style="{ '--h': 18 + l.n * 14 + 'px' }">
					<span class="bar"></span>
					<span class="num">{{ l.n }}</span>
					<span class="lbl">{{ l.label || "\u00a0" }}</span>
				</li>
			</ol>
		</section>

		<section class="features">
			<article v-for="f in features" :key="f.kicker" class="feature">
				<p class="kicker">{{ f.kicker }}</p>
				<h2>{{ f.title }}</h2>
				<p>{{ f.body }}</p>
				<a :href="withBase(f.link)">{{ f.cta }} <span aria-hidden="true">→</span></a>
			</article>
		</section>

		<section class="cta">
			<h2>Install it, then open the page.</h2>
			<pre><code><span class="p">$</span> {{ installCmd }}
<span class="p">$</span> metalearn --open</code></pre>
			<p class="note">
				It opens a local page where you create a workspace. Prefer to build it yourself? See
				<a :href="withBase('/guide/getting-started#build-from-source')">build from source</a>.
			</p>
		</section>
	</div>
</template>

<style scoped>
.ml {
	--accent: var(--vp-c-brand-1);
	--ink: var(--vp-c-text-1);
	--muted: var(--vp-c-text-2);
	--line: var(--vp-c-divider);
	--serif: var(--vp-font-serif);
	max-width: 1040px;
	margin: 0 auto;
	padding: 0 24px 96px;
	color: var(--ink);
}
.sr {
	position: absolute;
	width: 1px;
	height: 1px;
	overflow: hidden;
	clip: rect(0 0 0 0);
}
.hero {
	padding: 84px 0 64px;
}
.eyebrow {
	margin: 0 0 18px;
	font-size: 13px;
	font-weight: 600;
	letter-spacing: 0.14em;
	text-transform: uppercase;
	color: var(--accent);
}
h1 {
	margin: 0;
	font-family: var(--serif);
	font-weight: 500;
	font-size: clamp(36px, 6vw, 64px);
	line-height: 1.04;
	letter-spacing: -0.025em;
	border: 0;
}
h1 em {
	font-style: italic;
	color: var(--accent);
}
.lede {
	margin: 24px 0 0;
	max-width: 36em;
	font-size: 18px;
	line-height: 1.55;
	color: var(--muted);
}
.install {
	display: flex;
	align-items: stretch;
	margin-top: 32px;
	max-width: 720px;
	border: 1px solid var(--line);
	border-radius: 10px;
	background: var(--vp-c-bg-alt);
	overflow: hidden;
}
.install code {
	flex: 1;
	min-width: 0;
	padding: 14px 16px;
	font-size: 13px;
	white-space: nowrap;
	overflow-x: auto;
	background: none;
	color: var(--ink);
}
.prompt {
	margin-right: 10px;
	color: var(--accent);
	user-select: none;
}
.copy {
	flex: none;
	min-width: 76px;
	padding: 0 16px;
	border: 0;
	border-left: 1px solid var(--line);
	background: transparent;
	color: var(--muted);
	font: inherit;
	font-size: 13px;
	font-weight: 600;
	cursor: pointer;
	transition: color 0.15s, background 0.15s;
}
.copy:hover,
.copy:focus-visible,
.copy.done {
	color: var(--accent);
	background: var(--vp-c-brand-soft);
}
.platform {
	margin: 10px 0 0;
	font-size: 13px;
	color: var(--muted);
}
.actions {
	display: flex;
	flex-wrap: wrap;
	gap: 12px;
	margin-top: 28px;
}
.btn {
	display: inline-block;
	padding: 10px 22px;
	border: 1px solid var(--line);
	border-radius: 999px;
	font-size: 15px;
	font-weight: 600;
	color: var(--ink);
	text-decoration: none;
	transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.btn:hover {
	border-color: var(--accent);
	color: var(--accent);
}
.btn.primary {
	background: var(--accent);
	border-color: var(--accent);
	color: var(--vp-c-bg);
}
.btn.primary:hover {
	background: var(--vp-c-brand-2);
	border-color: var(--vp-c-brand-2);
	color: var(--vp-c-bg);
}

/* level ladder */
.ladder {
	display: flex;
	align-items: flex-end;
	gap: 14px;
	margin: 56px 0 0;
	padding: 0;
	list-style: none;
	max-width: 520px;
}
.ladder li {
	flex: 1;
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 6px;
	font-size: 12px;
	color: var(--muted);
}
.bar {
	display: block;
	width: 100%;
	height: var(--h);
	border-radius: 6px 6px 2px 2px;
	background: var(--accent);
	opacity: 0.25;
}
.ladder li:nth-child(n + 4) .bar {
	opacity: 0.55;
}
.ladder li:last-child .bar {
	opacity: 1;
}
.num {
	font-family: var(--serif);
	font-size: 18px;
	color: var(--ink);
}
.lbl {
	height: 16px;
	line-height: 16px;
	text-align: center;
	white-space: nowrap;
}

/* features */
.features {
	border-top: 1px solid var(--line);
}
.feature {
	display: grid;
	grid-template-columns: 170px minmax(0, 1fr);
	column-gap: 48px;
	padding: 34px 0;
	border-bottom: 1px solid var(--line);
}
.kicker {
	grid-row: span 3;
	margin: 6px 0 0;
	font-size: 13px;
	font-weight: 600;
	letter-spacing: 0.1em;
	text-transform: uppercase;
	color: var(--accent);
}
.feature h2 {
	margin: 0;
	padding: 0;
	border: 0;
	font-family: var(--serif);
	font-weight: 500;
	font-size: 26px;
	line-height: 1.2;
	letter-spacing: -0.015em;
}
.feature p:not(.kicker) {
	margin: 10px 0 0;
	max-width: 40em;
	line-height: 1.6;
	color: var(--muted);
}
.feature a {
	margin-top: 12px;
	font-size: 14px;
	font-weight: 600;
	color: var(--accent);
	text-decoration: none;
}
.feature a:hover {
	text-decoration: underline;
}

/* closing */
.cta {
	margin-top: 72px;
	text-align: center;
}
.cta h2 {
	margin: 0;
	padding: 0;
	border: 0;
	font-family: var(--serif);
	font-weight: 500;
	font-size: 30px;
	letter-spacing: -0.015em;
}
.cta pre {
	display: inline-block;
	max-width: 100%;
	margin: 24px 0 0;
	padding: 18px 24px;
	border-radius: 12px;
	background: var(--vp-c-bg-alt);
	border: 1px solid var(--line);
	overflow-x: auto;
	font-size: 14px;
	line-height: 1.9;
	text-align: left;
}
.cta pre code {
	background: none;
	padding: 0;
	color: var(--ink);
}
.p {
	color: var(--accent);
	margin-right: 8px;
	user-select: none;
}
.note {
	margin: 14px auto 0;
	max-width: 36em;
	font-size: 14px;
	color: var(--muted);
}
.note a {
	color: var(--accent);
}

@media (max-width: 760px) {
	.hero {
		padding-top: 44px;
	}
	.feature {
		grid-template-columns: minmax(0, 1fr);
	}
	.kicker {
		grid-row: auto;
		margin: 0 0 10px;
	}
}
@media (max-width: 480px) {
	.ml {
		padding: 0 16px 64px;
	}
	.lede {
		font-size: 16px;
	}
	.install code {
		font-size: 11.5px;
	}
}
</style>
