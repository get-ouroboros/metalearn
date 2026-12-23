// Builds small zip archives for the tests, with the faults they ask for.

import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
	name: string | Uint8Array;
	data?: string | Uint8Array;
	deflate?: boolean;
	flags?: number;
	method?: number;
	/** A unix mode: the entry is marked as made on unix. */
	mode?: number;
	crc?: number;
	/** The declared uncompressed size. */
	size?: number;
}

const record = (...fields: [2 | 4 | 8, number][]) => {
	const out = Buffer.alloc(fields.reduce((n, [w]) => n + w, 0));
	let at = 0;
	for (const [width, v] of fields) {
		if (width === 8) out.writeBigUInt64LE(BigInt(v), at);
		else out.writeUIntLE(v, at, width);
		at += width;
	}
	return out;
};

/** `zip64`: every size and offset goes to the 0x0001 extra field, with the zip64 end record and locator. */
export function makeZip(entries: ZipEntry[], { zip64 = false, comment = "" } = {}): Uint8Array {
	const local: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		const name = Buffer.from(e.name as string);
		const data = Buffer.from((e.data ?? "") as string);
		const body = e.deflate ? deflateRawSync(data) : data;
		const method = e.method ?? (e.deflate ? 8 : 0);
		const crc = e.crc ?? crc32(data);
		const size = e.size ?? data.length;
		const big = 0xffffffff;
		const head = Buffer.concat([record([4, 0x04034b50], [2, 20], [2, e.flags ?? 0], [2, method], [4, 0], [4, crc], [4, body.length], [4, size], [2, name.length], [2, 0]), name, body]);
		const extra = zip64 ? record([2, 1], [2, 24], [8, size], [8, body.length], [8, offset]) : Buffer.alloc(0);
		central.push(Buffer.concat([record([4, 0x02014b50], [2, e.mode === undefined ? 20 : 0x0314], [2, 20], [2, e.flags ?? 0], [2, method], [4, 0], [4, crc], [4, zip64 ? big : body.length], [4, zip64 ? big : size], [2, name.length], [2, extra.length], [2, 0], [2, 0], [2, 0], [4, ((e.mode ?? 0) << 16) >>> 0], [4, zip64 ? big : offset]), name, extra]));
		local.push(head);
		offset += head.length;
	}
	const directory = Buffer.concat(central);
	const n = entries.length;
	const tail = zip64
		? [record([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, n], [8, n], [8, directory.length], [8, offset]), record([4, 0x07064b50], [4, 0], [8, offset + directory.length], [4, 1])]
		: [];
	const end = record([4, 0x06054b50], [2, 0], [2, 0], [2, zip64 ? 0xffff : n], [2, zip64 ? 0xffff : n], [4, zip64 ? 0xffffffff : directory.length], [4, zip64 ? 0xffffffff : offset], [2, comment.length]);
	return new Uint8Array(Buffer.concat([...local, directory, ...tail, end, Buffer.from(comment)]));
}
