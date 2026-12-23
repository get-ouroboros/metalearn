import { expect, test } from "bun:test";
import { pageRange, PDF_MAX_CHARS, readPdf } from "../src/pdf.ts";
import { makePdf } from "./make-pdf.ts";

test("pdf: page count, outline and the first 20 pages by default, then what to ask for next", async () => {
	const pdf = makePdf(Array.from({ length: 25 }, (_, i) => [`Slide ${i + 1}`, "second line"]), { outline: [["Intro", 1], ["Backprop", 12]] });
	const text = await readPdf(pdf);
	expect(text).toStartWith("25 pages.\nOutline:\n- Intro (p. 1)\n- Backprop (p. 12)\n\n--- Page 1 ---\nSlide 1\nsecond line");
	expect(text).toContain("--- Page 20 ---");
	expect(text).not.toContain("--- Page 21 ---");
	expect(text).toEndWith('Next: pages "21-25".');
});

test("pdf: an outline entry that names its page by index, the first one included", async () => {
	const pdf = new TextDecoder().decode(makePdf([["one"], ["two"]], { outline: [["Intro", 1]] }));
	// same length, so the xref offsets still hold
	const byIndex = pdf.replace(/\/Dest \[\d+ 0 R/, (m) => "/Dest [0".padEnd(m.length));
	expect(byIndex).not.toBe(pdf);
	expect(await readPdf(new TextEncoder().encode(byIndex))).toContain("- Intro (p. 1)");
});

test("pdf: a page range, clamped to the end; a page without text says so", async () => {
	const text = await readPdf(makePdf([["one"], [], ["three"]]), "2-9");
	expect(text).toContain("3 pages.\nNo outline.");
	expect(text).not.toContain("--- Page 1 ---");
	expect(text).toContain('--- Page 2 ---\n(no text on this page, probably a figure or a scan: view it with Read and pages: "2")');
	expect(text).toEndWith("--- Page 3 ---\nthree");
});

test("pdf: bad ranges are refused", () => {
	for (const p of ["0", "a", "3-1", "1,2", "-2"]) expect(() => pageRange(p, 100)).toThrow("Bad pages");
	expect(() => pageRange("101", 100)).toThrow("has 100 pages");
	expect(() => pageRange("1-41", 100)).toThrow('At most 40 pages per call: ask for "1-40" first.');
	expect(pageRange("61-100", 100)).toEqual([61, 100]);
	expect(pageRange(undefined, 3)).toEqual([1, 3]);
});

test("pdf: the output is cut at a page boundary; a page too long alone is truncated", async () => {
	const long = Array.from({ length: 150 }, () => "x".repeat(100));
	const text = await readPdf(makePdf(Array.from({ length: 6 }, () => long)), "1-5");
	expect(text.length).toBeLessThanOrEqual(PDF_MAX_CHARS);
	expect(text).toContain("--- Page 2 ---");
	expect(text).not.toContain("--- Page 3 ---");
	expect(text).toEndWith('Output limit reached before page 3. Next: pages "3-5".');
	const huge = await readPdf(makePdf([Array.from({ length: 500 }, () => "y".repeat(100)), ["b"]]));
	expect(huge.length).toBeLessThanOrEqual(PDF_MAX_CHARS);
	expect(huge).toEndWith('Page 1 is truncated: it is too long to show whole. Next: pages "2".');
});

test("pdf: not a PDF and password-protected are clear errors", async () => {
	await expect(readPdf(new TextEncoder().encode("hello, not a PDF"))).rejects.toThrow("not a PDF");
	await expect(readPdf(makePdf([["secret"]], { encrypted: true }))).rejects.toThrow("password-protected");
});
