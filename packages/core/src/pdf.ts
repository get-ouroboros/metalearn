// Text of a PDF for the Planner's pdf_read: the page count, the outline and a range of pages. Claude's Read refuses PDFs
// over 100 MB and needs poppler for page ranges; this needs neither. It shows no figures: Read still does that.

import type { getDocumentProxy } from "unpdf";

type Pdf = Awaited<ReturnType<typeof getDocumentProxy>>;
type Outline = NonNullable<Awaited<ReturnType<Pdf["getOutline"]>>>;

export const PDF_DEFAULT_PAGES = 20;
export const PDF_MAX_PAGES = 40;
/** Claude Code puts a larger MCP result in a file the Planner can't read. */
export const PDF_MAX_CHARS = 40_000;
const MAX_OUTLINE_ENTRIES = 80;
const MAX_OUTLINE_CHARS = 4000;
const MAX_TITLE_CHARS = 150;
/** Claude's Read refuses larger PDFs. */
const READ_MAX_BYTES = 100 * 1024 * 1024;

/** `pages` ("3" or "1-20", 1-based) as a range within a document of `total` pages; the first 20 without it. */
export function pageRange(pages: string | undefined, total: number): [number, number] {
	if (pages === undefined || !pages.trim()) return [1, Math.min(PDF_DEFAULT_PAGES, total)];
	const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(pages);
	const from = Number(m?.[1]);
	const to = Number(m?.[2] ?? m?.[1]);
	if (!m || from < 1 || to < from) throw new Error(`Bad pages "${pages}": give one page ("3") or a range ("1-20"), counting from 1.`);
	if (from > total) throw new Error(`Page ${from} is past the end: the PDF has ${total} pages.`);
	const end = Math.min(to, total);
	if (end - from + 1 > PDF_MAX_PAGES) throw new Error(`At most ${PDF_MAX_PAGES} pages per call: ask for "${from}-${from + PDF_MAX_PAGES - 1}" first.`);
	return [from, end];
}

/** The outline, indented, with the page each entry starts on where the PDF says; bounded. */
async function outlineLines(pdf: Pdf): Promise<string[]> {
	const lines: string[] = [];
	let chars = 0;
	let cut = false;
	const walk = async (items: Outline, depth: number) => {
		for (const item of items) {
			if (cut) return;
			if (lines.length >= MAX_OUTLINE_ENTRIES || chars >= MAX_OUTLINE_CHARS) {
				cut = true;
				return;
			}
			let page = "";
			try {
				const dest = typeof item.dest === "string" ? await pdf.getDestination(item.dest) : item.dest;
				if (dest?.[0] != null) page = ` (p. ${(typeof dest[0] === "number" ? dest[0] : await pdf.getPageIndex(dest[0])) + 1})`;
			} catch {
				// a broken link: the title alone
			}
			const line = `${"  ".repeat(depth)}- ${item.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS)}${page}`;
			lines.push(line);
			chars += line.length + 1;
			await walk(item.items as Outline, depth + 1);
		}
	};
	try {
		await walk((await pdf.getOutline()) ?? [], 0);
	} catch {
		// an unreadable outline: the pages still are
	}
	if (cut) lines.push("- (more entries not shown)");
	return lines;
}

async function pageText(pdf: Pdf, n: number): Promise<string> {
	const page = await pdf.getPage(n);
	const { items } = await page.getTextContent();
	const text = items.map((i) => ("str" in i ? `${i.str}${i.hasEOL ? "\n" : ""}` : "")).join("");
	page.cleanup();
	return text.replaceAll("\0", "").trim();
}

async function render(pdf: Pdf, pages: string | undefined, bytes: number): Promise<string> {
	const total = pdf.numPages;
	const [from, to] = pageRange(pages, total);
	const outline = await outlineLines(pdf);
	const head = [`${total} page${total === 1 ? "" : "s"}.`, ...(outline.length ? ["Outline:", ...outline] : ["No outline."])].join("\n");
	const see = (n: number) => (bytes > READ_MAX_BYTES ? "Read can't open a PDF over 100 MB to show it" : `view it with Read and pages: "${n}"`);
	const blocks: string[] = [];
	// Room is left for the note at the end.
	const room = PDF_MAX_CHARS - 300;
	let used = head.length;
	let note = "";
	let next = to + 1;
	for (let n = from; n <= to; n++) {
		let text: string;
		try {
			text = (await pageText(pdf, n)) || `(no text on this page, probably a figure or a scan: ${see(n)})`;
		} catch {
			text = `(this page could not be read: ${see(n)})`;
		}
		let block = `\n\n--- Page ${n} ---\n${text}`;
		if (used + block.length > room) {
			next = n;
			// Pages are cut whole; only one that alone is too long is cut inside.
			if (blocks.length) {
				note = `Output limit reached before page ${n}. `;
				break;
			}
			block = block.slice(0, room - used);
			note = `Page ${n} is truncated: it is too long to show whole. `;
			next = n + 1;
			blocks.push(block);
			break;
		}
		blocks.push(block);
		used += block.length;
	}
	if (next <= total) {
		// What is left of the range asked for, or the pages after it.
		const end = next <= to ? to : Math.min(next + PDF_DEFAULT_PAGES - 1, total);
		note += `Next: pages "${next === end ? next : `${next}-${end}`}".`;
	}
	return `${head}${blocks.join("")}${note ? `\n\n${note.trim()}` : ""}`;
}

/** The page count, outline and text of `pages` of the PDF in `data` (which PDF.js may take over). */
export async function readPdf(data: Uint8Array, pages?: string): Promise<string> {
	const bytes = data.byteLength;
	const { getDocumentProxy } = await import("unpdf");
	let pdf: Pdf;
	try {
		// The files are untrusted: this PDF.js build has no eval to turn off.
		pdf = await getDocumentProxy(data, { verbosity: 0 });
	} catch (e) {
		const name = (e as Error)?.name;
		if (name === "PasswordException") throw new Error("The PDF is password-protected. Ask the learner for a copy without a password.", { cause: e });
		if (name === "InvalidPDFException") throw new Error("This is not a PDF, or it is damaged.", { cause: e });
		throw e;
	}
	try {
		return await render(pdf, pages, bytes);
	} finally {
		await pdf.loadingTask.destroy();
	}
}
