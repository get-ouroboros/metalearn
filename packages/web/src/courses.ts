// The sidebar's course groups: replaces upstream's one group of chats with a "Planning" (or "Welcome") group for the
// lobby chats and one group per course, each with its planner chats pinned above its open chats, a "New chat" button
// and, for an author, "Revise with the Planner" (which opens the course's planner chat). Host groups replace
// upstream's folder headings and their "+", so the lobby group carries its own "New chat" (upstream's newSession,
// which starts a chat in the lobby and switches to it): it is the way to plan a course, or to reach the lobby's course
// list. While an author has no lobby chats, a "Create a new course" button above the groups, which does the same,
// stands in for the group: a host group can only have icon buttons in its heading. Chats that belong to neither (not
// yet known to the server's learn.chats, or in other folders) fall into upstream's last group, whose heading main.ts
// sets.

import { send } from "@get-ouroboros/ouroboros-client";
import { refreshSessionGrouping, setSessionGrouping, type HostSessionGroup } from "@get-ouroboros/ouroboros-web/extend";
import { courseGroups, excerpt, leaveCourse, learn, newChat, subscribe } from "@get-ouroboros/metalearn-client";
import { confirmDialog, el, ui } from "@get-ouroboros/ouroboros-web/ui";
import { failure, isRevising, reviseCourse } from "./parts.ts";

/** Courses whose new chat is being started, so a second click does not start two. */
const starting = new Set<string>();

/** Courses being left, so a second click does not send a second request. */
const leaving = new Set<string>();

/** What the grouping reads, as one string: the sidebar is rendered again only when it changes. */
function signature(): string {
	const ws = learn.workspaces.map((w) => `${w.id}\u0001${w.name}\u0001${w.goal}`).join("\u0002");
	const chats = Array.from(learn.chats, ([s, w]) => `${s}=${w}`).join(",");
	const planners = Array.from(learn.planners, ([s, w]) => `${s}=${w}`).join(",");
	return [ws, chats, planners, learn.maxChatsPerWorkspace ?? "", learn.canAuthor, learn.canLeave, learn.root ?? ""].join("\u0003");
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

/** Asks for confirmation, then leaves course `id` (its chats and progress are deleted); the server switches the page elsewhere. */
async function leave(id: string, name: string) {
	if (leaving.has(id)) return;
	leaving.add(id);
	refreshSessionGrouping();
	try {
		const ok = await confirmDialog({
			title: "Leave this course?",
			body: `Leave "${name}"? Your chats and progress in this course will be deleted.`,
			confirmLabel: "Leave course",
		});
		if (ok) await leaveCourse(id);
	} catch (e) {
		failure(e);
	} finally {
		leaving.delete(id);
		refreshSessionGrouping();
	}
}

/** Starts a chat in the lobby and switches to it. */
const startLobbyChat = () => void send({ type: "newSession" });

/** Registers the course grouping on the sidebar and keeps it current as the store changes. Call once, after initMetalearn. */
export function initCourseSidebar(): void {
	const create = el("button", ui.primary, "Create a new course");
	create.type = "button";
	create.hidden = true;
	create.addEventListener("click", startLobbyChat);
	// Right above the groups, where the lobby group would be: below a host's top links.
	const sidebar = document.getElementById("sessions");
	const list = sidebar?.querySelector(":scope > ul");
	if (list) list.before(create);
	else sidebar?.prepend(create);
	setSessionGrouping((sessions) => {
		const { lobby, courses } = courseGroups({ sessions, workspaces: learn.workspaces, chats: learn.chats, planners: learn.planners, root: learn.root, max: learn.maxChatsPerWorkspace });
		// Until the root is known no chat counts as a lobby chat, so the group stays.
		const showCreate = learn.canAuthor && learn.root !== undefined && !lobby.length;
		create.hidden = !showCreate;
		const groups: HostSessionGroup[] = [];
		if (!showCreate) {
			groups.push({
				key: "lobby",
				label: learn.canAuthor ? "Planning" : "Welcome",
				sessions: lobby,
				empty: learn.canAuthor ? "Start a chat to plan a new course" : "Start a chat to see your courses",
				actions: [{ id: "new-lobby-chat", label: learn.canAuthor ? "New planning chat" : "New chat", onClick: startLobbyChat }],
			});
		}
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
					...(learn.canAuthor ? [{ id: "revise-course", label: "Revise with the Planner", icon: "edit" as const, disabled: isRevising(w.id), onClick: () => void reviseCourse(w.id, refreshSessionGrouping) }] : []),
					...(learn.canLeave ? [{ id: "leave-course", label: "Leave course", icon: "cross" as const, disabled: leaving.has(w.id), onClick: () => void leave(w.id, w.name) }] : []),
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
