import { defineConfig } from "vitepress";

export default defineConfig({
	base: "/metalearn/",
	title: "metalearn",
	description: "A Socratic learning harness with a local web UI, built on ouroboros and the Claude Agent SDK",
	cleanUrls: true,
	srcExclude: ["README.md", "AGENTS.md"],
	lastUpdated: true,
	appearance: true,
	head: [["link", { rel: "icon", type: "image/svg+xml", href: "/metalearn/favicon.svg" }]],
	themeConfig: {
		nav: [
			{ text: "Guide", link: "/guide/getting-started", activeMatch: "/guide/" },
			{ text: "Releases", link: "https://github.com/get-ouroboros/metalearn/releases" },
		],
		sidebar: {
			"/guide/": [
				{
					text: "Guide",
					items: [
						{ text: "Getting started", link: "/guide/getting-started" },
						{ text: "How it works", link: "/guide/how-it-works" },
						{ text: "Running code & terminal exercises", link: "/guide/running-code" },
						{ text: "CLI options", link: "/guide/cli" },
						{ text: "Remote access", link: "/guide/remote-access" },
						{ text: "Storage & privacy", link: "/guide/storage" },
						{ text: "Embedding in another app", link: "/guide/embedding" },
					],
				},
			],
		},
		search: { provider: "local" },
		socialLinks: [{ icon: "github", link: "https://github.com/get-ouroboros/metalearn" }],
		editLink: {
			pattern: "https://github.com/get-ouroboros/metalearn/edit/main/site/:path",
			text: "Edit this page on GitHub",
		},
		footer: {
			message:
				'The teaching method is adapted from Jane Street\'s <a href="https://github.com/janestreet/agent_skills/tree/master/socratic-tutor">socratic-tutor</a> skill (MIT). Built on <a href="https://get-ouroboros.github.io/">ouroboros</a>.',
			copyright: "Released under the Apache License 2.0.",
		},
	},
});
