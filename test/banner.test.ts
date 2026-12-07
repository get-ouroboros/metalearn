import { describe, expect, test } from "bun:test";
import { banner, fitSize, formatHelp, formatRunning, MIN_SIZE, qrCode } from "../src/banner.ts";

const ESC = "\x1b";
// oxlint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
const width = (text: string) => Math.max(...plain(text).split("\n").map((l) => l.length));

describe("banner", () => {
	test("mono output has no escape codes", () => {
		const out = banner({ env: {}, isTTY: false });
		expect(out).not.toContain(ESC);
		expect(out).toContain("metalearn");
		expect(banner({ env: { NO_COLOR: "1", FORCE_COLOR: "3" }, isTTY: true })).not.toContain(ESC);
	});

	test("color depth follows the environment", () => {
		expect(banner({ env: { FORCE_COLOR: "0" }, isTTY: true })).not.toContain(ESC);
		expect(banner({ env: { TERM: "dumb" }, isTTY: true })).not.toContain(ESC);
		expect(banner({ env: { FORCE_COLOR: "3" }, isTTY: false })).toContain("\x1b[0;38;2;");
		expect(banner({ env: { COLORTERM: "truecolor" }, isTTY: true })).toContain("\x1b[0;38;2;");
		expect(banner({ env: { TERM: "xterm-256color" }, isTTY: true })).toContain("\x1b[0;38;5;");
		// oxlint-disable-next-line no-control-regex
		expect(banner({ env: { FORCE_COLOR: "1" }, isTTY: false })).toMatch(/\x1b\[0;9?[0-9]m/);
	});

	test("truecolor contains the caption", () => {
		const out = banner({ env: { FORCE_COLOR: "3" }, isTTY: false, caption: "hi" });
		// The caption is colored a letter at a time.
		expect(plain(out)).toContain("hi");
	});

	test("size is respected", () => {
		for (const size of [24, 30, 46]) {
			const out = banner({ env: {}, isTTY: false, size });
			// Two leading spaces, then size columns of snake (trailing spaces trimmed).
			expect(width(out)).toBeLessThanOrEqual(size + 2);
			expect(width(out)).toBeGreaterThan(size - 4);
			expect(out.split("\n").length).toBeLessThanOrEqual(size / 2);
		}
	});

	test("fits the terminal", () => {
		expect(fitSize(200)).toBe(46);
		expect(fitSize(40)).toBe(36);
		expect(fitSize(MIN_SIZE + 3)).toBeUndefined();
	});
});

describe("formatRunning", () => {
	const home = process.env.HOME ?? "/home/x";
	const info = { workspacesRoot: `${home}/.metalearn/workspaces`, url: "http://localhost:4317", version: "0.1.0", keys: true };

	test("is plain without color", () => {
		const out = formatRunning(info, false);
		expect(out).not.toContain(ESC);
		expect(out).toContain("● metalearn is running v0.1.0");
		expect(out).toContain("Workspaces    ~/.metalearn/workspaces");
		expect(out).toContain("Open          http://localhost:4317");
	});

	test("shows the key hint only when keys work", () => {
		expect(formatRunning(info, false)).toContain("Press r for remote control, b to open in browser, c to copy the URL, Ctrl+C to quit.");
		const noKeys = formatRunning({ ...info, keys: false }, false);
		expect(noKeys).toContain("Press Ctrl+C to quit.");
		expect(noKeys).not.toContain("Press b");
	});

	test("with remote control on: the Phone URL, the QR code, and no r hint", () => {
		const url = "https://mac.tail1.ts.net:4317/?token=t";
		const tty = { isTTY: true, columns: 200 };
		const out = formatRunning({ ...info, remote: url }, false, tty);
		expect(out).toContain("Phone         https://mac.tail1.ts.net:4317/?token=t");
		expect(out).toContain(qrCode(url, tty, false)!.split("\n").map((l) => `  ${l}`).join("\n"));
		expect(out).toContain("Scan the code, or open the Phone URL on a device in your tailnet.");
		expect(out).toContain("Press b to open in browser, c to copy the URL, Ctrl+C to quit.");
		expect(out).not.toContain("r for remote control");
		expect(formatRunning({ ...info, keys: false, remote: "https://x" }, false, tty)).toContain("Press Ctrl+C to quit.");
	});

	test("without a QR code the hint only mentions the Phone URL", () => {
		const out = formatRunning({ ...info, remote: "https://mac.tail1.ts.net:4317/?token=t" }, false, { isTTY: false });
		expect(out).toContain("Open the Phone URL on a device in your tailnet.");
		expect(out).not.toContain("Scan the code");
	});

	test("qrCode: nothing unless the terminal is wide enough; pinned to white on black with color", () => {
		const url = "https://mac.tail1.ts.net:4317/?token=abc";
		expect(qrCode(url, { isTTY: false, columns: 200 }, false)).toBeUndefined();
		const qr = qrCode(url, { isTTY: true, columns: 200 }, false)!;
		expect(qr.split("\n").length).toBeGreaterThan(5);
		expect(qr).not.toContain(ESC);
		expect(qrCode(url, { isTTY: true, columns: 200 }, true)).toContain("\x1b[97;40m");
		expect(qrCode(url, { isTTY: true, columns: 20 }, false)).toBeUndefined();
	});

	test("is styled with color", () => {
		expect(formatRunning(info, true)).toContain("\x1b[1;4;36mhttp://localhost:4317\x1b[0m");
	});
});

describe("formatHelp", () => {
	const help = "Usage: metalearn\nOptions:\n  --port <n>  the port";
	test("is unchanged without color", () => {
		expect(formatHelp(help, false)).toBe(help);
	});
	test("bolds headings and colors flags cyan", () => {
		const out = formatHelp(help, true);
		expect(out).toContain("\x1b[1mUsage:\x1b[0m");
		expect(out).toContain("\x1b[1mOptions:\x1b[0m");
		expect(out).toContain("  \x1b[36m--port <n>\x1b[0m  the port");
	});
});
