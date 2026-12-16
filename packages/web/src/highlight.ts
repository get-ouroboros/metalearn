// A small, dependency-free syntax highlighter for the YAML and Bash code the tutor shows in the chat and the editor.
// `tokenize` is a pure, line-oriented scanner that covers its input exactly (the token texts concatenate to the code,
// newlines included) and never throws, so it is safe to run on every keystroke over half-typed input. `renderHighlighted`
// turns the tokens into spans carrying the global classes `hl-<kind>`, styled by the widget stylesheet.

export type TokenKind = "comment" | "string" | "number" | "keyword" | "key" | "variable" | "operator" | "punct" | "builtin" | "literal" | "anchor" | "tag" | "meta";
export interface Token { text: string; kind?: TokenKind } // kind absent = plain text
export type HighlightLanguage = "yaml" | "bash";

const LANGUAGES: Record<string, HighlightLanguage> = {
	yaml: "yaml",
	yml: "yaml",
	bash: "bash",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	console: "bash",
	shellscript: "bash",
};

/** Normalises a tutor-given language name: yaml/yml -> "yaml"; bash/sh/shell/zsh/console/shellscript -> "bash" (case-insensitive, trimmed); else undefined. */
export function highlightLanguage(language: string | undefined): HighlightLanguage | undefined {
	if (!language) return undefined;
	const key = language.trim().toLowerCase();
	return Object.hasOwn(LANGUAGES, key) ? LANGUAGES[key] : undefined;
}

/** Collects tokens, merging neighbouring tokens of the same kind and dropping empty ones. */
class Out {
	readonly tokens: Token[] = [];
	push(text: string, kind?: TokenKind): void {
		if (!text) return;
		const last = this.tokens[this.tokens.length - 1];
		if (last && last.kind === kind) last.text += text;
		else this.tokens.push(kind ? { text, kind } : { text });
	}
}

// ---------------------------------------------------------------------------------------------------------------- YAML

const YAML_LITERAL = /^(?:true|false|null|yes|no|on|off|~)$/i;
const YAML_NUMBER = /^[-+]?(?:0x[\da-f]+|0o[0-7]+|(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|\.inf|\.nan)$/i;
const QUOTED_KEY = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?=[ \t]*:(?:[ \t]|$))/;
const PLAIN_KEY = /^[^\s#:[\]{},&*!|>'"%@`-][^:#]*?(?=[ \t]*:(?:[ \t]|$))/;
const FLOW_KEY = /^[^\s#:[\]{},&*!|>'"%@`-][^:#,[\]{}]*?(?=[ \t]*:(?:[ \t]|$))/;
const BLOCK_INDICATOR = /^[|>][-+\d]*(?=[ \t]*(?:#.*)?$)/;

/** The length of the quoted string starting at `start` (an unterminated one runs to the end of the line). */
function quotedLength(line: string, start: number): number {
	const quote = line[start];
	let i = start + 1;
	while (i < line.length) {
		const c = line[i];
		if (quote === '"' && c === "\\") i += 2;
		else if (c === quote) {
			if (quote === "'" && line[i + 1] === "'") i += 2;
			else return i + 1 - start;
		} else i++;
	}
	return line.length - start;
}

function scalarKind(text: string): TokenKind | undefined {
	if (YAML_LITERAL.test(text)) return "literal";
	if (YAML_NUMBER.test(text)) return "number";
	return undefined;
}

/** Scans the part of a YAML line after its indentation. */
function yamlLine(out: Out, line: string, from: number): void {
	let i = from;
	let flow = 0;
	let valueStart = true; // at the start of a value, where `|` and `>` open a block scalar
	let keyPos = true; // where a mapping key may start: the line start, after `- `, and in a flow collection after `{`, `[` or `,`
	while (i < line.length) {
		const rest = line.slice(i);
		const c = line[i];
		if (c === " " || c === "\t") {
			let j = i;
			while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
			out.push(line.slice(i, j));
			i = j;
			continue;
		}
		if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
			out.push(rest, "comment");
			return;
		}
		if (c === "-" && (i + 1 >= line.length || line[i + 1] === " " || line[i + 1] === "\t")) {
			out.push("-", "punct");
			i++;
			valueStart = true;
			keyPos = flow === 0;
			continue;
		}
		if (valueStart && (c === "|" || c === ">")) {
			const block = BLOCK_INDICATOR.exec(rest);
			if (block) {
				out.push(block[0], "punct");
				i += block[0].length;
				continue;
			}
		}
		const key = keyPos ? (QUOTED_KEY.exec(rest) ?? (flow > 0 ? FLOW_KEY : PLAIN_KEY).exec(rest)) : null;
		if (key) {
			out.push(key[0], "key");
			i += key[0].length;
			while (i < line.length && (line[i] === " " || line[i] === "\t")) out.push(line[i++]);
			out.push(":", "punct");
			i++;
			valueStart = true;
			keyPos = false;
			continue;
		}
		if (c === '"' || c === "'") {
			const length = quotedLength(line, i);
			out.push(line.slice(i, i + length), "string");
			i += length;
			valueStart = false;
			keyPos = false;
			continue;
		}
		if (c === "&" || c === "*") {
			const m = /^[&*][^\s,[\]{}]*/.exec(rest)!;
			out.push(m[0], "anchor");
			i += m[0].length;
			continue;
		}
		if (c === "!") {
			const m = /^![^\s,[\]{}]*/.exec(rest)!;
			out.push(m[0], "tag");
			i += m[0].length;
			continue;
		}
		if (c === "[" || c === "{") {
			flow++;
			out.push(c, "punct");
			i++;
			valueStart = true;
			keyPos = true;
			continue;
		}
		if (c === "]" || c === "}") {
			flow = Math.max(0, flow - 1);
			out.push(c, "punct");
			i++;
			valueStart = false;
			keyPos = false;
			continue;
		}
		if (c === "," && flow > 0) {
			out.push(c, "punct");
			i++;
			valueStart = true;
			keyPos = true;
			continue;
		}
		if (c === ":" && (i + 1 >= line.length || line[i + 1] === " " || line[i + 1] === "\t")) {
			out.push(c, "punct");
			i++;
			valueStart = true;
			keyPos = false;
			continue;
		}
		// A plain scalar runs to a comment or the end of the line (and in a flow collection to its next delimiter).
		let j = i + 1;
		while (j < line.length) {
			const d = line[j];
			if ((d === "#" && (line[j - 1] === " " || line[j - 1] === "\t")) || (flow > 0 && (d === "," || d === "]" || d === "}"))) break;
			if (flow > 0 && d === ":" && (j + 1 >= line.length || line[j + 1] === " ")) break;
			j++;
		}
		let end = j;
		while (end > i && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
		const text = line.slice(i, end);
		out.push(text, scalarKind(text));
		out.push(line.slice(end, j));
		i = j;
		valueStart = false;
		keyPos = false;
	}
}

function tokenizeYaml(code: string): Token[] {
	const out = new Out();
	let blockParent = -1; // column of the node that opened the current block scalar, or -1
	for (const raw of code.split(/(?<=\n)/)) {
		const body = raw.endsWith("\n") ? raw.slice(0, raw.endsWith("\r\n") ? -2 : -1) : raw;
		const newline = raw.slice(body.length);
		const indent = body.length - body.trimStart().length;
		if (blockParent >= 0) {
			if (body.trim() === "" || indent > blockParent) {
				out.push(raw);
				continue;
			}
			blockParent = -1;
		}
		const marker = /^(?:---|\.\.\.)(?=\s|$)/.exec(body);
		let from = indent;
		if (marker) {
			out.push(marker[0], "meta");
			from = marker[0].length;
		} else out.push(body.slice(0, indent));
		yamlLine(out, body, from);
		if (/^[^#]*[:-][ \t]+[|>][-+\d]*[ \t]*(?:#.*)?$/.test(body) || /^[ \t]*[|>][-+\d]*[ \t]*$/.test(body)) {
			// In `  - run: |` the scalar belongs to the key `run`, whose column is past the `- `: a sibling key at that column ends it.
			// In `  - |` it is the item itself, so the line's indentation counts.
			const dashes = /^[ \t]*(?:-[ \t]+)+/.exec(body);
			blockParent = dashes && !/^[|>]/.test(body.slice(dashes[0].length)) ? dashes[0].length : indent;
		}
		out.push(newline);
	}
	return out.tokens;
}

// ---------------------------------------------------------------------------------------------------------------- Bash

const BASH_KEYWORDS = new Set("if then else elif fi for while until do done case esac in function select return break continue local export readonly declare".split(" "));
const BASH_BUILTINS = new Set(
	`echo cd printf read test set unset source exit trap shift eval exec alias unalias pwd pushd popd type true false wait kill
	cat grep egrep sed awk ls cp mv rm mkdir rmdir touch chmod chown ln find xargs sort uniq head tail wc cut tr tee curl wget tar gzip
	sleep date env which man ps top df du mount umount ip ping ssh scp sudo su apk apt apt-get yum dnf git kubectl crictl ctr k3s helm
	docker systemctl service journalctl nslookup dig nc netstat ss`.split(/\s+/),
);

/** Whether `code[i]` starts a shell word (the previous character separates words). */
function atWordStart(code: string, i: number): boolean {
	return i === 0 || /[\s|&;<>()]/.test(code[i - 1]);
}

/** The end of the `${...}` or `$(...)` group whose opening bracket is at `open`: nested brackets of the same kind count,
 *  and quoted or backslash-escaped characters don't. */
function groupEnd(code: string, open: number): number {
	const [o, c] = code[open] === "{" ? ["{", "}"] : ["(", ")"];
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (ch === "\\") i++;
		else if (ch === "'") {
			const close = code.indexOf("'", i + 1);
			if (close < 0) return code.length;
			i = close;
		} else if (ch === '"') {
			// A double-quoted string may hold expansions of its own, which may hold quotes.
			let j = i + 1;
			while (j < code.length && code[j] !== '"') {
				if (code[j] === "\\") j += 2;
				else if (code[j] === "$" && (code[j + 1] === "{" || code[j + 1] === "(")) j = groupEnd(code, j + 1);
				else j++;
			}
			if (j >= code.length) return code.length;
			i = j;
		} else if (ch === "$" && (code[i + 1] === "{" || code[i + 1] === "(") && code[i + 1] !== o) i = groupEnd(code, i + 1) - 1;
		else if (ch === o) depth++;
		else if (ch === c && --depth === 0) return i + 1;
	}
	return code.length;
}

/** The end of the expansion that starts with the `$` at `start`. */
function dollarEnd(code: string, start: number): number {
	const next = code[start + 1];
	if (next === "{" || next === "(") return groupEnd(code, start + 1);
	if (next !== undefined && /[A-Za-z_]/.test(next)) {
		let i = start + 2;
		while (i < code.length && /\w/.test(code[i])) i++;
		return i;
	}
	if (next !== undefined && /[\d?@#$!*-]/.test(next)) return start + 2;
	return start + 1;
}

function tokenizeBash(code: string): Token[] {
	const out = new Out();
	let i = 0;
	if (code.startsWith("#!")) {
		const nl = code.indexOf("\n");
		const end = nl < 0 ? code.length : nl;
		out.push(code.slice(0, end), "meta");
		i = end;
	}
	while (i < code.length) {
		const c = code[i];
		if (/\s/.test(c)) {
			let j = i + 1;
			while (j < code.length && /\s/.test(code[j])) j++;
			out.push(code.slice(i, j));
			i = j;
		} else if (c === "#" && atWordStart(code, i)) {
			const nl = code.indexOf("\n", i);
			const end = nl < 0 ? code.length : nl;
			out.push(code.slice(i, end), "comment");
			i = end;
		} else if (c === "'") {
			const close = code.indexOf("'", i + 1);
			const end = close < 0 ? code.length : close + 1;
			out.push(code.slice(i, end), "string");
			i = end;
		} else if (c === '"') {
			out.push('"', "string");
			i++;
			while (i < code.length) {
				const d = code[i];
				if (d === '"') {
					out.push('"', "string");
					i++;
					break;
				}
				if (d === "\\") {
					out.push(code.slice(i, i + 2), "string");
					i += 2;
				} else if (d === "$") {
					const end = dollarEnd(code, i);
					out.push(code.slice(i, end), end - i > 1 ? "variable" : "string");
					i = end;
				} else {
					out.push(d, "string");
					i++;
				}
			}
		} else if (c === "$") {
			const end = dollarEnd(code, i);
			out.push(code.slice(i, end), end - i > 1 ? "variable" : undefined);
			i = end;
		} else if (/[|&;<>]/.test(c) || (/\d/.test(c) && /^\d+[<>]/.test(code.slice(i, i + 12)) && atWordStart(code, i))) {
			let j = i;
			while (j < code.length && /\d/.test(code[j])) j++;
			while (j < code.length && /[|&;<>]/.test(code[j])) j++;
			// `2>&1` and `>&2` carry a descriptor after the ampersand.
			if (code[j - 1] === "&" && /\d|-/.test(code[j] ?? "") && /[<>]&$/.test(code.slice(i, j))) j++;
			out.push(code.slice(i, Math.max(j, i + 1)), "operator");
			i = Math.max(j, i + 1);
		} else if (c === "(" || c === ")") {
			out.push(c, "punct");
			i++;
		} else {
			let j = i;
			while (j < code.length) {
				const d = code[j];
				if (d === "\\") j += 2;
				else if (/[\s|&;<>()'"$]/.test(d)) break;
				else j++;
			}
			j = Math.min(Math.max(j, i + 1), code.length);
			const word = code.slice(i, j);
			const assignment = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.exec(word);
			if (assignment && atWordStart(code, i)) {
				const name = assignment[0].replace(/\+?=$/, "");
				out.push(name, "variable");
				out.push(assignment[0].slice(name.length), "operator");
				i += assignment[0].length;
				continue;
			}
			let kind: TokenKind | undefined;
			if (BASH_KEYWORDS.has(word)) kind = "keyword";
			else if (BASH_BUILTINS.has(word)) kind = "builtin";
			else if (/^\d+$/.test(word)) kind = "number";
			else if (word === "[[" || word === "]]" || word === "!" || word === "{" || word === "}") kind = "punct";
			out.push(word, kind);
			i = j;
		}
	}
	return out.tokens;
}

/** Tokens covering `code` exactly (concatenated texts === code, newlines included), or undefined when the language isn't supported. */
export function tokenize(code: string, language: string | undefined): Token[] | undefined {
	const lang = highlightLanguage(language);
	if (!lang) return undefined;
	try {
		const tokens = lang === "yaml" ? tokenizeYaml(code) : tokenizeBash(code);
		let length = 0;
		for (const t of tokens) length += t.text.length;
		// Belt and braces: a scanner slip must never lose or duplicate the learner's text.
		if (length !== code.length || tokens.map((t) => t.text).join("") !== code) return [{ text: code }];
		return tokens;
	} catch {
		return [{ text: code }];
	}
}

/** Appends the code as spans to `parent` (class `hl-<kind>` on each kinded token, plain text nodes otherwise); unsupported languages append plain text. Returns parent. */
export function renderHighlighted(parent: HTMLElement, code: string, language: string | undefined): HTMLElement {
	const tokens = tokenize(code, language);
	if (!tokens) {
		parent.append(document.createTextNode(code));
		return parent;
	}
	for (const token of tokens) {
		if (!token.kind) {
			parent.append(document.createTextNode(token.text));
			continue;
		}
		const span = document.createElement("span");
		span.className = `hl-${token.kind}`;
		span.textContent = token.text;
		parent.append(span);
	}
	return parent;
}
