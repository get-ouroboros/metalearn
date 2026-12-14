// The sidebar's course groups: replaces upstream's one group of chats with a "Planning" (or "Welcome") group for the
// lobby chats and one group per course, each with its open chats and a "New chat" button. Host groups replace
// upstream's folder headings and their "+", so the lobby group carries its own "New chat" (upstream's newSession,
// which starts a chat in the lobby and switches to it): it is the way to plan a course, or to reach the lobby's course
// list. Chats that belong to neither (not yet known to the server's learn.chats, or in other folders) fall into
// upstream's last group, whose heading main.ts sets.

import { send } from "@get-ouroboros/ouroboros-client";
import { refreshSessionGrouping, setSessionGrouping, type HostSessionGroup } from "@get-ouroboros/ouroboros-web/extend";
import { courseGroups, excerpt, learn, newChat, subscribe } from "@get-ouroboros/metalearn-client";
import { failure } from "./parts.ts";

/** Courses whose new chat is being started, so a second click does not start two. */
const starting = new Set<string>();

/** What the grouping reads, as one string: the sidebar is rendered again only when it changes. */
function signature(): string {
	const ws = learn.workspaces.map((w) => `${w.id}\u0001${w.name}\u0001${w.goal}`).join("\u0002");
	const chats = Array.from(learn.chats, ([s, w]) => `${s}=${w}`).join(",");
	return [ws, chats, learn.maxChatsPerWorkspace ?? "", learn.canAuthor, learn.root ?? ""].join("\u0003");
}

/** Starts a chat in course `id` and switches to it; the button is disabled meanwhile. */
function startChat(id: string) {
	if (starting.has(id)) return;
	starting.add(id);
	refreshSessionGrouping();
	newChat(id)
		.catch(failure)
		.finally(() => {
			starting.delete(id);
			refreshSessionGrouping();
		});
}

/** Registers the course grouping on the sidebar and keeps it current as the store changes. Call once, after initMetalearn. */
export function initCourseSidebar(): void {
	setSessionGrouping((sessions) => {
		const { lobby, courses } = courseGroups({ sessions, workspaces: learn.workspaces, chats: learn.chats, root: learn.root, max: learn.maxChatsPerWorkspace });
		const groups: HostSessionGroup[] = [
			{
				key: "lobby",
				label: learn.canAuthor ? "Planning" : "Welcome",
				sessions: lobby,
				empty: learn.canAuthor ? "Start a chat to plan a new course" : "Start a chat to see your courses",
				actions: [{ id: "new-lobby-chat", label: learn.canAuthor ? "New planning chat" : "New chat", onClick: () => void send({ type: "newSession" }) }],
			},
		];
		for (const { workspace: w, sessions: own, atCap } of courses) {
			groups.push({
				key: `course:${w.id}`,
				label: w.name,
				title: excerpt(w.goal),
				sessions: own,
				empty: "No open chats",
				actions: [
					{
						id: "new-chat",
						label: "New chat",
						disabled: atCap || starting.has(w.id),
						hint: atCap ? "Close a chat to start another" : undefined,
						onClick: () => {
							if (!atCap) startChat(w.id);
						},
					},
				],
			});
		}
		return groups;
	});
	let last = signature();
	subscribe(() => {
		const now = signature();
		if (now === last) return;
		last = now;
		refreshSessionGrouping();
	});
}
