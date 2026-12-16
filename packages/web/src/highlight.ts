// A syntax highlighter for the YAML and Bash code the tutor shows in the chat and the editor, built on Prism's tokenizer
// (core plus the yaml and bash grammars only; Prism is MIT licensed). `tokenize` covers its input exactly (the token texts
// concatenate to the code, newlines included) and never throws, so it is safe to run on every keystroke over half-typed
// input. `renderHighlighted` turns the tokens into spans carrying the global classes `hl-<kind>`, styled by the widget stylesheet.

import "./prism-manual.ts"; // must stay the first import: it keeps Prism from auto-highlighting the page
import type * as PrismTypes from "prismjs";
// Prism's core alone (the package's main file also bundles markup, CSS, clike and JavaScript). It puts itself on the
// global object, where the grammars below register too.
import "prismjs/components/prism-core";
import "prismjs/components/prism-yaml";
import "prismjs/components/prism-bash";

const Prism = (globalThis as unknown as { Prism: typeof PrismTypes }).Prism;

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

// Prism's bash grammar has no Kubernetes or Alpine commands, which the VM exercises use most: add them as functions.
// The grammar of $(...) (the second variable pattern) holds a copy of bash's tokens, so it gets them too.
const ML_COMMANDS: PrismTypes.Grammar = { "ml-command": { pattern: /(^|[\s;|&]|[<>]\()(?:apk|crictl|ctr|helm|k3s|kubectl|kubeadm)(?=$|[)\s;|&])/, lookbehind: true, alias: "function" } };
const commandSubstitution = (Prism.languages.bash as unknown as { variable: PrismTypes.LanguageMap[] }).variable[1]!;
Prism.languages.insertBefore("inside", "function", ML_COMMANDS, commandSubstitution);
Prism.languages.insertBefore("bash", "function", ML_COMMANDS);

/** Prism token types and aliases of the yaml and bash grammars to our kinds (assign-left, parameter, for-or-select and
 *  datetime come through their aliases); unlisted ones inherit the enclosing token's kind. */
const KINDS: Record<string, TokenKind> = {
	comment: "comment",
	string: "string",
	number: "number",
	boolean: "literal",
	null: "literal",
	keyword: "keyword",
	key: "key",
	variable: "variable",
	environment: "variable",
	function: "builtin",
	builtin: "builtin",
	operator: "operator",
	"file-descriptor": "operator",
	punctuation: "punct",
	important: "anchor",
	tag: "tag",
	shebang: "meta",
	directive: "meta",
};

/** The type comes first, then its aliases (`shebang` and `boolean` both also carry the alias `important`). */
function kindOf(token: PrismTypes.Token): TokenKind | undefined {
	for (const name of [token.type, ...[token.alias ?? []].flat()]) if (Object.hasOwn(KINDS, name)) return KINDS[name];
	return undefined;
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

/** Flattens Prism's nested tokens: pieces take the kind of their innermost mapped token, else the enclosing one. */
function flatten(out: Out, pieces: PrismTypes.TokenStream, kind: TokenKind | undefined, language: HighlightLanguage): void {
	if (typeof pieces === "string") {
		out.push(pieces, kind);
	} else if (Array.isArray(pieces)) {
		for (const piece of pieces) flatten(out, piece, kind, language);
	} else {
		let own = kindOf(pieces);
		// The `$(`, `${x:-y}` and `)` pieces of an expansion read as one variable, not as operators and punctuation.
		if (kind === "variable" && (own === "operator" || own === "punct")) own = "variable";
		if (language === "yaml" && own === "punct" && (pieces.content === "---" || pieces.content === "...")) own = "meta";
		flatten(out, pieces.content, own ?? kind, language);
	}
}

/** Tokens covering `code` exactly (concatenated texts === code, newlines included), or undefined when the language isn't supported. */
export function tokenize(code: string, language: string | undefined): Token[] | undefined {
	const lang = highlightLanguage(language);
	if (!lang) return undefined;
	try {
		const out = new Out();
		flatten(out, Prism.tokenize(code, Prism.languages[lang]), undefined, lang);
		const tokens = out.tokens;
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
