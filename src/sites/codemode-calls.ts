/**
 * Whether a `codemode` script does nothing but call tools that are checked on their own.
 *
 * pi fires `tool_call` for every nested call, so judging such a script as well only doubles the work.
 * The script is parsed, and every part of it must be on a short list: calls to tools pi-guru stops, with
 * arguments written out in full; `await`, `Promise.all`, `return`, declarations; and printing results.
 * Anything else — a loop, a condition, a computed argument, a result passed on, a model call, code that
 * doesn't parse — and the script is judged as before.
 */

import { parseJavaScript, type SgNode } from "../assess/content.ts";
import { isGated } from "./codemode.ts";

const MAX_CODE = 20_000;
/** Names the script must not redefine, since what follows relies on them. */
const RESERVED = /^(?:tools|text|console|JSON|Promise|undefined)$/;

export function onlyGatedCalls(code: string, readOnlyTools: readonly string[]): boolean {
	if (code.length > MAX_CODE) return false;
	const root = parseJavaScript(code);
	if (!root || root.kind() !== "program") return false;
	const checker = new Checker(readOnlyTools);
	return named(root).every((n) => checker.statement(n)) && checker.calls > 0;
}

const named = (n: SgNode) => n.children().filter((c) => c.isNamed() && c.kind() !== "comment");
/** The operators and brackets of a node, which tell `a?.b` from `a.b` and `-1` from `!1`. */
const marks = (n: SgNode) =>
	n
		.children()
		.filter((c) => !c.isNamed())
		.map((c) => c.text())
		.join(" ");

class Checker {
	calls = 0;
	private readonly constants = new Set<string>();

	private readonly readOnlyTools: readonly string[];

	constructor(readOnlyTools: readonly string[]) {
		this.readOnlyTools = readOnlyTools;
	}

	statement(n: SgNode): boolean {
		const kids = named(n);
		switch (n.kind()) {
			case "empty_statement":
				return true;
			case "expression_statement":
				return kids.length === 1 && this.work(kids[0]);
			case "return_statement":
				return kids.length === 0 || (kids.length === 1 && (this.work(kids[0]) || this.shown(kids[0])));
			case "lexical_declaration":
				return kids.every((d) => this.declaration(d, n.text().startsWith("const")));
			default:
				return false;
		}
	}

	private declaration(n: SgNode, constant: boolean): boolean {
		const [target, value, ...more] = named(n);
		if (n.kind() !== "variable_declarator" || !value || more.length > 0) return false;
		if (target.kind() === "identifier") {
			if (RESERVED.test(target.text())) return false;
			if (this.literal(value)) {
				if (constant) this.constants.add(target.text());
				return true;
			}
			return this.work(value);
		}
		const plain =
			target.kind() === "array_pattern"
				? named(target).every((c) => c.kind() === "identifier")
				: target.kind() === "object_pattern" &&
					named(target).every((c) => c.kind() === "shorthand_property_identifier_pattern");
		return plain && !named(target).some((c) => RESERVED.test(c.text())) && this.work(value);
	}

	/** A nested tool call, several at once, or printing. */
	private work(n: SgNode): boolean {
		const kids = named(n);
		if (n.kind() === "await_expression" || n.kind() === "parenthesized_expression")
			return kids.length === 1 && this.work(kids[0]);
		if (n.kind() !== "call_expression" || kids.length !== 2 || kids[1].kind() !== "arguments") return false;
		if (marks(n) !== "") return false; // `tools.x?.()`
		const args = named(kids[1]);
		const callee = path(kids[0]);
		if (!callee) return false;
		if (callee[0] === "tools" && callee.length > 1) {
			if (!isGated(callee.slice(1).join("__"), this.readOnlyTools)) return false;
			this.calls++;
			return args.every((a) => this.literal(a));
		}
		const name = callee.join(".");
		if (name === "Promise.all")
			return args.length === 1 && args[0].kind() === "array" && named(args[0]).every((a) => this.work(a));
		if (name === "text" || /^console\.(?:log|info|warn|error|debug)$/.test(name))
			return args.every((a) => this.shown(a));
		return false;
	}

	/** A value written out in full, or a constant that is. */
	private literal(n: SgNode): boolean {
		const kids = named(n);
		switch (n.kind()) {
			case "string":
			case "number":
			case "true":
			case "false":
			case "null":
			case "undefined":
				return true;
			case "template_string":
				return kids.every((k) => k.kind() !== "template_substitution");
			case "unary_expression":
				return marks(n) === "-" && kids.length === 1 && kids[0].kind() === "number";
			case "identifier":
			case "shorthand_property_identifier":
				return this.constants.has(n.text());
			case "array":
				return kids.every((k) => this.literal(k));
			case "object":
				return kids.every((k) => {
					if (k.kind() === "shorthand_property_identifier") return this.literal(k);
					const [key, value] = named(k);
					return (
						k.kind() === "pair" && /^(?:property_identifier|string)$/.test(key.kind()) && this.literal(value)
					);
				});
			default:
				return false;
		}
	}

	/** Something printed: results, parts of them, and text around them. It goes to the agent only. */
	private shown(n: SgNode): boolean {
		if (this.literal(n) || n.kind() === "identifier") return true;
		const kids = named(n);
		switch (n.kind()) {
			case "member_expression":
				return this.shown(kids[0]);
			case "subscript_expression":
				return kids.length === 2 && this.shown(kids[0]) && this.literal(kids[1]);
			case "template_string":
			case "template_substitution":
			case "array":
			case "parenthesized_expression":
				return kids.every((k) => /^(?:string_fragment|escape_sequence)$/.test(k.kind()) || this.shown(k));
			case "object":
				return kids.every((k) =>
					k.kind() === "pair" ? this.shown(named(k)[1]) : k.kind() === "shorthand_property_identifier",
				);
			case "call_expression":
				return (
					path(kids[0])?.join(".") === "JSON.stringify" &&
					marks(n) === "" &&
					named(kids[1]).every((a) => this.shown(a))
				);
			default:
				return false;
		}
	}
}

/** `a.b.c` as its parts; undefined for anything computed or optional. */
function path(n: SgNode): string[] | undefined {
	if (n.kind() === "identifier") return [n.text()];
	const kids = named(n);
	if (n.kind() !== "member_expression" || kids.length !== 2 || marks(n) !== ".") return undefined;
	const head = path(kids[0]);
	return head && kids[1].kind() === "property_identifier" ? [...head, kids[1].text()] : undefined;
}
