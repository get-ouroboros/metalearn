// Where on the page the text being read aloud is, so the page can follow the voice (metalearn-web's call-scroll.ts).
// Speech is not the page's text: it adds words ("Part a", "Put these in order", formulas in words) and leaves some out,
// so it is found by runs of a few words. DOM-free.

/** A word and where it is in its text. */
export interface Word {
	word: string;
	start: number;
	end: number;
}

/** The words of a text; the page's and the speech's are told apart the same way, so they can be compared. */
export const textWords = (text: string): Word[] => Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+/gu), (m) => ({ word: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length }));

/** How many words the page may have between a chunk's ends beyond the chunk's own: card labels, hints. */
const SLACK = 20;

/** How many words before the cursor are remembered, to find it again when the page changes. */
const TAIL = 3;

/** Fewer words in a row than this say nothing about the place ("on the"), unless the chunk is not much longer. */
const MIN_RUN = 3;

/** The first position from `from`, and at most `to`, where `page` has `words[at .. at+size]`. */
function find(page: readonly string[], words: readonly string[], at: number, size: number, from: number, to = page.length): number | undefined {
	for (let p = Math.max(0, from); p <= to && p + size <= page.length; p++) {
		let i = 0;
		while (i < size && page[p + i] === words[at + i]) i++;
		if (i === size) return p;
	}
}

/**
 * The first and last of the page's words that `chunk` covers, looking from the word `from` on, so that repeated text is
 * found in order; undefined when none of it is there. The place is where the most words in a row agree (the first such
 * one): feedback often shares a phrase with the question above it. The ends are looked for near that only, so a stray
 * match far away doesn't stretch the range.
 */
export function matchSpeech(page: readonly string[], chunk: string, from = 0): { first: number; last: number } | undefined {
	const words = textWords(chunk).map((w) => w.word);
	const n = words.length;
	const start = Math.max(0, from);
	/** The longest run: where it is on the page (`p`) and in the chunk (`i`). */
	let run = { p: 0, i: 0, size: 0 };
	for (let p = start; p < page.length; p++) {
		for (let i = 0; i < n; i++) {
			let size = 0;
			while (i + size < n && p + size < page.length && page[p + size] === words[i + size]) size++;
			if (size > run.size) run = { p, i, size };
		}
	}
	const min = n <= MIN_RUN + 1 ? Math.min(n, 2) : MIN_RUN;
	if (!run.size || run.size < min) return;
	let first = run.p;
	for (let i = 0; i + min <= run.i; i++) {
		const at = find(page, words, i, min, Math.max(start, run.p - (run.i - i) - SLACK), run.p - 1);
		if (at === undefined) continue;
		first = at;
		break;
	}
	let last = run.p + run.size - 1;
	for (let i = n - min; i >= run.i + run.size; i--) {
		const at = find(page, words, i, min, last + 1, run.p + (i - run.i) + SLACK);
		if (at === undefined) continue;
		last = at + min - 1;
		break;
	}
	return { first, last };
}

/**
 * The cursor in the page's words as they are now, which may have changed since it was set (text streamed in, a card was
 * rendered again): right after the `tail`, the words that came before it, where those are nearest to where it was.
 */
function resumeCursor(page: readonly string[], tail: readonly string[], cursor: number): number {
	let best: number | undefined;
	if (tail.length) {
		for (let p = find(page, tail, 0, tail.length, 0); p !== undefined; p = find(page, tail, 0, tail.length, p + 1)) {
			const at = p + tail.length;
			if (best === undefined || Math.abs(at - cursor) < Math.abs(best - cursor)) best = at;
		}
	}
	return best ?? Math.min(cursor, page.length);
}

/** Follows one text through the page's words as its chunks are read, so that each is looked for after the one before. */
export function speechTracker() {
	let cursor = 0;
	let tail: string[] = [];
	return {
		/** Where `chunk` is in the page's words as they are now (see `matchSpeech`). */
		next(page: readonly string[], chunk: string): { first: number; last: number } | undefined {
			cursor = resumeCursor(page, tail, cursor);
			const match = matchSpeech(page, chunk, cursor);
			if (match) {
				cursor = match.last + 1;
				tail = page.slice(Math.max(0, cursor - TAIL), cursor);
			}
			return match;
		},
		/** Another text is read: it is looked for from the top. */
		reset() {
			cursor = 0;
			tail = [];
		},
	};
}
