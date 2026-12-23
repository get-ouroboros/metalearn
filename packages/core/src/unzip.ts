// A small zip reader for the archives learners attach (stored and deflated entries, zip64). Archives are untrusted:
// every offset is checked, everything the central directory tells is validated before the first file is inflated, and
// the names come out flat and safe.

import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";
import { cleanFileName } from "./file-name.ts";

/** An archive that is refused; the message is a plain sentence. */
export class UnzipError extends Error {
	override name = "UnzipError";
}

export interface UnzipLimits {
	maxFiles: number;
	maxFileBytes: number;
	maxTotalBytes: number;
}

interface Entry {
	/** The path's segments as the archive has them. */
	path: string[];
	encrypted: boolean;
	method: number;
	crc: number;
	compressedSize: number;
	size: number;
	offset: number;
}

const inflate = promisify(inflateRaw);
const collator = new Intl.Collator(undefined, { numeric: true });
const utf8 = new TextDecoder("utf-8", { fatal: true });
const singleByte = new TextDecoder("windows-1252");
/** Below the 120 characters sanitizeFileName keeps and a file system's 255 bytes, leaving room for " (100)". */
const MAX_NAME_CHARS = 114;
const MAX_NAME_BYTES = 240;

const invalid = () => new UnzipError("This is not a valid zip archive, or it is damaged.");
const mb = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;

/** The central directory's entries that are worth keeping (no folders, links, empty, hidden or system files). */
function readDirectory(data: Uint8Array): Entry[] {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const need = (at: number, length: number) => {
		if (at < 0 || length < 0 || at + length > data.length) throw invalid();
	};
	const u16 = (at: number) => (need(at, 2), view.getUint16(at, true));
	const u32 = (at: number) => (need(at, 4), view.getUint32(at, true));
	const u64 = (at: number) => (need(at, 8), Number(view.getBigUint64(at, true)));

	// the end record sits before a comment of at most 65535 bytes
	let end = data.length - 22;
	while (end >= 0 && !(u32(end) === 0x06054b50 && end + 22 + u16(end + 20) <= data.length)) {
		if (data.length - --end > 22 + 0xffff) throw invalid();
	}
	if (end < 0) throw invalid();
	let count = u16(end + 10);
	let at = u32(end + 16);
	if (end >= 20 && u32(end - 20) === 0x07064b50) {
		const record = u64(end - 12);
		if (u32(record) !== 0x06064b50) throw invalid();
		count = u64(record + 32);
		at = u64(record + 48);
	}

	const entries: Entry[] = [];
	for (let i = 0; i < count; i++) {
		if (u32(at) !== 0x02014b50) throw invalid();
		const host = u16(at + 4) >> 8;
		const flags = u16(at + 8);
		const method = u16(at + 10);
		const nameLength = u16(at + 28);
		const extraLength = u16(at + 30);
		const commentLength = u16(at + 32);
		const attributes = u32(at + 38);
		let compressedSize = u32(at + 20);
		let size = u32(at + 24);
		let offset = u32(at + 42);
		need(at + 46, nameLength + extraLength + commentLength);
		const raw = data.subarray(at + 46, at + 46 + nameLength);
		// zip64: the extra field 0x0001 holds, in this order, each value too large for its header field
		for (let x = at + 46 + nameLength, stop = x + extraLength; x + 4 <= stop; x += 4 + u16(x + 2)) {
			if (u16(x) !== 0x0001) continue;
			let field = x + 4;
			const next = () => {
				if (field + 8 > Math.min(stop, x + 4 + u16(x + 2))) throw invalid();
				field += 8;
				return u64(field - 8);
			};
			if (size === 0xffffffff) size = next();
			if (compressedSize === 0xffffffff) compressedSize = next();
			if (offset === 0xffffffff) offset = next();
		}
		const crc = u32(at + 16);
		at += 46 + nameLength + extraLength + commentLength;

		let text: string;
		try {
			text = utf8.decode(raw);
		} catch {
			text = singleByte.decode(raw);
		}
		// the unix file type, when the archive was made on unix or macOS
		const type = host === 3 || host === 19 ? (attributes >>> 16) & 0o170000 : 0;
		if (/[\\/]$/.test(text) || attributes & 0x10 || type === 0o040000 || type === 0o120000 || size === 0) continue;
		const path = text.split(/[\\/]/).filter((s) => s && s !== ".");
		const base = path.at(-1)?.toLowerCase();
		if (!base || base === "thumbs.db" || base === "desktop.ini" || path.some((s) => s === "__MACOSX" || s.startsWith("."))) continue;
		entries.push({ path, encrypted: (flags & 0x41) !== 0 || method === 99, method, crc, compressedSize, size, offset });
	}
	return entries;
}

/** The longest start of `text` within both lengths. */
function truncate(text: string, chars: number, bytes: number): string {
	let out = "";
	for (const c of text) {
		if (out.length + c.length > chars || Buffer.byteLength(out + c) > bytes) break;
		out += c;
	}
	return out.trimEnd();
}

/** "folder - sub - file.pdf", shortened from the folders first, always keeping the extension. */
function flatName(path: string[]): string {
	const file = cleanFileName(path.at(-1) as string) || "file";
	const ext = /\.[^.]{1,16}$/.exec(file)?.[0] ?? "";
	if (file.length > MAX_NAME_CHARS || Buffer.byteLength(file) > MAX_NAME_BYTES) return truncate(file.slice(0, file.length - ext.length), MAX_NAME_CHARS - ext.length, MAX_NAME_BYTES - Buffer.byteLength(ext)) + ext;
	const folders = path.slice(0, -1).map(cleanFileName).filter(Boolean).join(" - ");
	const prefix = truncate(folders, MAX_NAME_CHARS - file.length - 3, MAX_NAME_BYTES - Buffer.byteLength(file) - 3);
	return prefix ? `${prefix} - ${file}` : file;
}

async function content(data: Uint8Array, e: Entry, name: string): Promise<Uint8Array> {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	if (e.offset + 30 > data.length || view.getUint32(e.offset, true) !== 0x04034b50) throw invalid();
	const start = e.offset + 30 + view.getUint16(e.offset + 26, true) + view.getUint16(e.offset + 28, true);
	if (start + e.compressedSize > data.length) throw invalid();
	let bytes = data.subarray(start, start + e.compressedSize);
	if (e.method === 8) {
		try {
			// the declared size is within the limits, so a header that lies cannot exhaust memory
			bytes = await inflate(bytes, { maxOutputLength: e.size });
		} catch {
			throw new UnzipError(`"${name}" in the archive is damaged.`);
		}
	}
	if (bytes.length !== e.size || crc32(bytes) !== e.crc) throw new UnzipError(`"${name}" in the archive is damaged.`);
	return bytes;
}

/** The files of a zip archive under flat names (a root folder they all share is dropped), in natural path order. Throws
 *  UnzipError before the first file for anything the directory shows, and at a file whose data does not match it. Names
 *  may repeat. */
export async function* unzip(data: Uint8Array, limits: UnzipLimits): AsyncGenerator<{ name: string; data: Uint8Array }> {
	const entries = readDirectory(data);
	if (!entries.length) throw new UnzipError("The archive has no files that can be attached.");
	if (entries.some((e) => e.encrypted)) throw new UnzipError("The archive is password-protected.");
	if (entries.some((e) => e.method !== 0 && e.method !== 8)) throw new UnzipError("The archive uses a compression method that is not supported; zip the files again with the standard one.");
	if (entries.length > limits.maxFiles) throw new UnzipError(`The archive holds ${entries.length} files; at most ${limits.maxFiles} more can be attached.`);
	const large = entries.find((e) => e.size > limits.maxFileBytes);
	if (large) throw new UnzipError(`"${flatName(large.path)}" in the archive is ${mb(large.size)}, over the ${mb(limits.maxFileBytes)} limit per file.`);
	const total = entries.reduce((sum, e) => sum + e.size, 0);
	if (total > limits.maxTotalBytes) throw new UnzipError(`The files in the archive add up to ${mb(total)}, over the ${mb(limits.maxTotalBytes)} limit.`);

	const root = entries[0]?.path[0];
	const shared = entries.every((e) => e.path.length > 1 && e.path[0] === root);
	entries.sort((a, b) => {
		for (let i = 0; i < Math.min(a.path.length, b.path.length); i++) {
			const order = collator.compare(a.path[i] as string, b.path[i] as string);
			if (order) return order;
		}
		return a.path.length - b.path.length;
	});
	for (const e of entries) {
		const name = flatName(shared ? e.path.slice(1) : e.path);
		yield { name, data: await content(data, e, name) };
	}
}
