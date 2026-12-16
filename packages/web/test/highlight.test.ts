import { describe, expect, test } from "bun:test";
import { highlightLanguage, type Token, tokenize } from "../src/highlight.ts";

const tokens = (code: string, language: string): Token[] => tokenize(code, language)!;
const kinds = (code: string, language: string, kind: string): string[] => tokens(code, language).filter((t) => t.kind === kind).map((t) => t.text);
const joined = (code: string, language: string): string => tokens(code, language).map((t) => t.text).join("");

const SAMPLES: Record<string, string[]> = {
	yaml: [
		"",
		"---\napiVersion: v1\nkind: Pod # a pod\nmetadata:\n  name: \"web\"\n  labels: {app: web, tier: 'x'}\nspec:\n  containers:\n    - name: a\n      image: nginx:1.25\n      args: [\"-c\", 3]\n      command: |\n        echo hi\n        # not a comment\n  anchor: &a !!str yes\n  ref: *a\n...\n",
		'key: "unterminated',
		"'a': 'it''s",
		"- - - x:\n\t: ::\n[[{{",
		"a: b\r\nc: d\r\n",
		"\u0000\ud800 \u{1f600}: \"\\\n|>-\n  x\n&*!%@`",
		"? complex\n: value\n%YAML 1.2\n--- !!map\nt: 2001-12-14t21:59:43.10-05:00\n",
	],
	bash: [
		"",
		"#!/bin/sh\nset -e\nFOO=bar kubectl get pods -n \"$NS\" | grep -v \"${X:-y}\" > /tmp/out 2>&1 &\nif [ $# -gt 0 ]; then echo $? $@ $1; fi # done\n",
		'echo "unterminated $(date',
		"echo 'unterminated",
		"cat <<EOF\nhello $USER\nEOF\n",
		"echo \\\n  a \\# b ${",
		"$ $( \"$",
		"a=\"$(echo \"a)b\")\"\necho next\n",
		"\u0000\ud800 \u{1f600} \t\r\n\\\n'\"`${{(((",
	],
};

describe("highlightLanguage", () => {
	test("normalises aliases", () => {
		for (const name of ["yaml", "yml", " YAML ", "Yml"]) expect(highlightLanguage(name)).toBe("yaml");
		for (const name of ["bash", "sh", "shell", "zsh", "console", "shellscript", " Bash\n"]) expect(highlightLanguage(name)).toBe("bash");
	});
	test("rejects unsupported languages", () => {
		for (const name of ["python", "", "toString", "__proto__", undefined]) expect(highlightLanguage(name)).toBeUndefined();
		expect(tokenize("x = 1", "python")).toBeUndefined();
		expect(tokenize("x", undefined)).toBeUndefined();
	});
});

describe("round trip", () => {
	for (const [language, samples] of Object.entries(SAMPLES)) {
		test(language, () => {
			for (const sample of samples) expect(joined(sample, language)).toBe(sample);
		});
	}
	test("empty input has no tokens", () => {
		expect(tokenize("", "yaml")).toEqual([]);
		expect(tokenize("", "bash")).toEqual([]);
	});
	test("is fast on a large input", () => {
		const big = "a: b # c\n- x: \"y\"\n".repeat(250);
		const start = performance.now();
		expect(joined(big, "yaml")).toBe(big);
		expect(joined(big.replaceAll("a: b", "echo $a"), "bash")).toBe(big.replaceAll("a: b", "echo $a"));
		expect(performance.now() - start).toBeLessThan(500);
	});
	test("merges neighbouring tokens of the same kind and has no empty tokens", () => {
		for (const language of ["yaml", "bash"]) {
			for (const sample of SAMPLES[language]) {
				const t = tokens(sample, language);
				expect(t.every((x) => x.text.length > 0)).toBe(true);
				for (let i = 1; i < t.length; i++) expect(t[i].kind === t[i - 1].kind).toBe(false);
			}
		}
	});
});

describe("yaml", () => {
	test("classifies keys, including quoted keys and keys after a dash", () => {
		expect(kinds("name: x\n\"quoted key\": 1\n- item: 2\n  'other': 3\n", "yaml", "key")).toEqual(["name", '"quoted key"', "item", "'other'"]);
	});
	test("does not treat values as keys", () => {
		expect(kinds("url: http://example.com:8080/x\n", "yaml", "key")).toEqual(["url"]);
	});
	test("a plain value containing \": \" only has its first key classified on the line start", () => {
		// Prism also marks `error` and `Pod crashed` as keys, which is not valid YAML anyway; the leading keys are right.
		expect(kinds("message: error: file not found\n", "yaml", "key")[0]).toBe("message");
		expect(kinds("a: b\nmessage: ok\n- summary: x\n", "yaml", "key")).toEqual(["a", "message", "summary"]);
	});
	test("classifies scalars", () => {
		const t = tokens("a: true\nb: 12\nc: 1.5e3\nd: ~\ne: \"s\\\"q\"\nf: &x v\ng: *x\nh: !!str 1\ni: 2001-12-14\n", "yaml");
		expect(t.filter((x) => x.kind === "literal").map((x) => x.text)).toEqual(["true", "~"]);
		expect(t.filter((x) => x.kind === "number").map((x) => x.text)).toEqual(["12", "1.5e3", "1", "2001-12-14"]);
		expect(t.filter((x) => x.kind === "string").map((x) => x.text)).toEqual(['"s\\"q"']);
		expect(t.filter((x) => x.kind === "anchor").map((x) => x.text)).toEqual(["&x", "*x"]);
		expect(t.filter((x) => x.kind === "tag").map((x) => x.text)).toEqual(["!!str"]);
	});
	test("comments", () => {
		expect(kinds("# top\na: b # real\nd: \"x # y\"\n", "yaml", "comment")).toEqual(["# top", "# real"]);
	});
	test("document markers are meta", () => {
		expect(kinds("---\na: 1\n...\n", "yaml", "meta")).toEqual(["---", "..."]);
	});
	test("block scalar bodies are not keys or comments", () => {
		const t = tokens("run: |\n  a: b # c\n  true\nnext: 1\n", "yaml");
		expect(t.filter((x) => x.kind === "key").map((x) => x.text)).toEqual(["run", "next"]);
		expect(t.filter((x) => x.kind === "comment")).toEqual([]);
		expect(kinds("- |\n  key: in the scalar\n- x\n", "yaml", "key")).toEqual([]);
	});
	test("a block scalar in a sequence item ends at a sibling key", () => {
		const code = "steps:\n  - run: |\n      echo hi\n      # comment\n    name: next\n  - other: x\n";
		expect(kinds(code, "yaml", "key")).toEqual(["steps", "run", "name", "other"]);
		expect(kinds(code, "yaml", "comment")).toEqual([]);
	});
	test("flow collections", () => {
		expect(kinds("m: {a: 1, b: [x, y]}\n", "yaml", "key")).toEqual(["m", "a", "b"]);
	});
});

describe("bash", () => {
	test("comments versus $#", () => {
		expect(kinds("echo $# # trailing\n# full\n", "bash", "comment")).toEqual(["# trailing", "# full"]);
		expect(kinds("echo $#\n", "bash", "variable")).toEqual(["$#"]);
	});
	test("hash inside strings is not a comment", () => {
		expect(kinds("echo '# no' \"# no\"\n", "bash", "comment")).toEqual([]);
	});
	test("variables inside double quotes split the string", () => {
		expect(tokens('echo "a $X b ${Y} $(date) c"', "bash")).toEqual([
			{ text: "echo", kind: "builtin" },
			{ text: " " },
			{ text: '"a ', kind: "string" },
			{ text: "$X", kind: "variable" },
			{ text: " b ", kind: "string" },
			{ text: "${Y}", kind: "variable" },
			{ text: " ", kind: "string" },
			{ text: "$(", kind: "variable" },
			{ text: "date", kind: "builtin" },
			{ text: ")", kind: "variable" },
			{ text: ' c"', kind: "string" },
		]);
	});
	test("nested expansions do not swallow the following lines", () => {
		const nested = tokens('echo "${A:-${B:-default}}"\necho next\n', "bash");
		// Prism ends the expansion at the first `}`, so the last one stays string; the point is the next line.
		expect(nested.filter((x) => x.kind === "variable").map((x) => x.text).join("")).toBe("${A:-${B:-default}");
		expect(nested.filter((x) => x.kind === "builtin").map((x) => x.text)).toEqual(["echo", "echo"]);
		const quoted = tokens('echo "$(echo "a)b")"\necho next\n', "bash");
		expect(quoted.filter((x) => x.kind === "builtin").map((x) => x.text)).toEqual(["echo", "echo", "echo"]);
		expect(quoted.at(-2)).toEqual({ text: "echo", kind: "builtin" });
		expect(quoted.at(-1)).toEqual({ text: " next\n" });
	});
	test("single quotes keep dollars literal", () => {
		expect(tokens("echo '$X'", "bash").at(-1)).toEqual({ text: "'$X'", kind: "string" });
	});
	test("variables outside strings", () => {
		expect(kinds("echo $VAR ${VAR} $1 $? $@\n", "bash", "variable")).toEqual(["$VAR", "${VAR}", "$1", "$?", "$@"]);
	});
	test("keywords, builtins, numbers, operators", () => {
		const t = tokens("if true; then kubectl get pods 2>&1 | grep x && exit 1; fi\n", "bash");
		expect(t.filter((x) => x.kind === "keyword").map((x) => x.text)).toEqual(["if", "then", "fi"]);
		expect(t.filter((x) => x.kind === "builtin").map((x) => x.text)).toContain("grep");
		expect(kinds('sudo apk add curl; echo "$(kubectl get pods)"; k3s crictl ps\n', "bash", "builtin")).toEqual(expect.arrayContaining(["sudo", "apk", "kubectl", "k3s", "crictl"]));
		expect(t.filter((x) => x.kind === "operator").map((x) => x.text)).toContain("|");
	});
	test("shebang is meta and assignments name a variable", () => {
		const t = tokens("#!/bin/bash\nFOO=bar\n", "bash");
		expect(t[0]).toEqual({ text: "#!/bin/bash", kind: "meta" });
		expect(kinds("FOO=bar\n", "bash", "variable")).toEqual(["FOO"]);
	});
});
