// Small PDFs written as strings, so the tests need no binary fixtures.

/** A PDF with one page per entry, showing its lines (in tiny type: PDF.js drops text off the page). `outline`: titles with the page each points to. */
export function makePdf(pages: string[][], opts: { outline?: [string, number][]; encrypted?: boolean } = {}): Uint8Array {
	const { outline = [], encrypted = false } = opts;
	const objects: string[] = [];
	const add = (body: string) => objects.push(body);
	const catalog = 1;
	const tree = 2;
	const font = 3;
	add("");
	add("");
	add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
	const kids = pages.map((lines) => {
		const stream = `BT /F1 1 Tf 1.2 TL 20 780 Td ${lines.map((l) => `(${l}) Tj T*`).join(" ")} ET`;
		const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
		return add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 612 800] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`);
	});
	let outlines = "";
	if (outline.length) {
		const root = objects.length + 1;
		const first = root + 1;
		add(`<< /Type /Outlines /First ${first} 0 R /Last ${first + outline.length - 1} 0 R /Count ${outline.length} >>`);
		outline.forEach(([title, page], i) => add(`<< /Title (${title}) /Parent ${root} 0 R /Dest [${kids[page - 1]} 0 R /Fit]${i ? ` /Prev ${first + i - 1} 0 R` : ""}${i < outline.length - 1 ? ` /Next ${first + i + 1} 0 R` : ""} >>`));
		outlines = ` /Outlines ${root} 0 R`;
	}
	// A standard security handler whose check values no password matches.
	const encrypt = encrypted ? add(`<< /Filter /Standard /V 1 /R 2 /O <${"11".repeat(32)}> /U <${"22".repeat(32)}> /P -4 >>`) : 0;
	objects[catalog - 1] = `<< /Type /Catalog /Pages ${tree} 0 R${outlines} >>`;
	objects[tree - 1] = `<< /Type /Pages /Count ${pages.length} /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] >>`;
	let out = "%PDF-1.4\n";
	const offsets = objects.map((body, i) => {
		const at = out.length;
		out += `${i + 1} 0 obj\n${body}\nendobj\n`;
		return at;
	});
	const xref = out.length;
	out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
	out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${encrypt ? ` /Encrypt ${encrypt} 0 R /ID [<${"ab".repeat(16)}> <${"ab".repeat(16)}>]` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}
