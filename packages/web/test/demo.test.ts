// learn.config reaches both the store and the /demo command when the whole page is set up.
import { expect, mock, test } from "bun:test";

// Like upstream's bus for a type its page does not know: a later registration replaces an earlier one.
const handlers = new Map<string, (m: any) => void>();
const commands = new Set<string>();
mock.module("@get-ouroboros/ouroboros-client", () => ({
	isOnline: () => true,
	onConnection: () => () => {},
	onServerMessage: (type: string, fn: (m: any) => void) => void handlers.set(type, fn),
	onState: () => {},
	request: async () => ({ type: "learn.ok" }),
	sessionId: undefined,
	switchSession: () => {},
}));
mock.module("@get-ouroboros/ouroboros-web/extend", () => ({
	addCommand: ({ name }: { name: string }) => {
		commands.add(name);
		return () => void commands.delete(name);
	},
}));

const config = (m: object) => handlers.get("learn.config")!({ type: "learn.config", ...m });

test("learn.config sets the file limit and the /demo command together", async () => {
	const { initState, learn } = await import("@get-ouroboros/metalearn-client");
	// A path tsc can't follow: this folder is checked by the root tsconfig, which lacks the web package's CSS module types.
	const demoModule = "../src/demo.ts";
	const { initDemo } = (await import(demoModule)) as { initDemo: () => void };
	initState();
	initDemo();
	config({ demos: true, unlimitedUploads: true });
	expect(learn.maxFileBytes).toBe(Infinity);
	expect([...commands]).toEqual(["/demo"]);
	config({ demos: false });
	expect(learn.maxFileBytes).toBeLessThan(Infinity);
	expect(commands.size).toBe(0);
});
