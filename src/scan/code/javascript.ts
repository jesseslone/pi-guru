/** JavaScript and TypeScript source as {@link Facts}. */

import type { Budget } from "../budget.ts";
import { at, type Node, named, nodesOf, unescaped } from "./ast.ts";
import { type Call, type Expr, type Facts, NOTHING, type Ref } from "./model.ts";

const PRINTS =
	/^(?:console|logger|log|process\.std(?:out|err)|chalk|ora|debug|assert|expect|test|it|describe)\b|\.(?:debug|info|warn|error|log|trace|describe|option|usage|epilogue|startsWith|endsWith|includes|indexOf|replace|replaceAll|split|match|test|matchAll|write)$/;
const FUNCTIONS = [
	"function_declaration",
	"function_expression",
	"generator_function_declaration",
	"generator_function",
	"arrow_function",
	"method_definition",
];

export function javascriptFacts(root: Node, budget: Budget): Facts {
	const facts: Facts = {
		imports: [],
		files: [],
		binds: [],
		grows: [],
		functions: [],
		calls: [],
		urls: [],
		refs: (names) => refs(root, names, budget),
		broken: false,
	};
	if (budget.check()) return facts;
	facts.broken = root.findAll({ rule: { kind: "ERROR" } }).length > 0;

	for (const n of nodesOf(root, FUNCTIONS, budget)) {
		const { start, end } = n.range();
		const holder = n.parent();
		const name =
			n.field("name")?.text() ??
			(holder?.kind() === "variable_declarator" ? holder.field("name")?.text() : undefined);
		const single = n.field("parameter");
		const list = n.field("parameters");
		facts.functions.push({
			name: n.kind() === "method_definition" ? undefined : name,
			params: single
				? [{ name: single.text() }]
				: list
					? named(list).map((p) => {
							const pattern = p.field("pattern") ?? named(p)[0] ?? p;
							const fallback = p.field("value");
							if (pattern.kind() !== "identifier") {
								for (const inner of names(pattern))
									facts.binds.push({ name: inner, expr: NOTHING, pos: start.index + 1 });
								return { name: "" };
							}
							return { name: pattern.text(), fallback: fallback ? expression(fallback) : undefined };
						})
					: [],
			from: start.index,
			to: end.index,
		});
	}
	facts.functions.sort((a, b) => a.from - b.from);

	const bind = (target: Node | null, expr: Expr, pos: number, wide: boolean): void => {
		if (!target) return;
		switch (target.kind()) {
			case "identifier":
			case "shorthand_property_identifier_pattern":
				facts.binds.push({ name: target.text(), expr, pos, wide });
				return;
			case "member_expression":
				facts.binds.push({ name: target.text().replace(/\s+/g, ""), expr, pos, wide: true });
				return;
			case "object_pattern":
				for (const p of named(target)) {
					const kind = p.kind();
					if (kind === "shorthand_property_identifier_pattern")
						bind(p, { t: "attr", of: expr, name: p.text() }, pos, wide);
					else if (kind === "pair_pattern")
						bind(p.field("value"), { t: "attr", of: expr, name: p.field("key")?.text() ?? "" }, pos, wide);
					else if (kind === "object_assignment_pattern") {
						const [name, fallback] = named(p);
						bind(
							name,
							{
								t: "either",
								items: [{ t: "attr", of: expr, name: name?.text() ?? "" }, expression(fallback)],
							},
							pos,
							wide,
						);
					} else for (const inner of names(p)) facts.binds.push({ name: inner, expr: NOTHING, pos, wide });
				}
				return;
			case "array_pattern":
				for (const [i, p] of named(target).entries())
					bind(p, expr.t === "list" ? (expr.items[i] ?? NOTHING) : NOTHING, pos, wide);
				return;
			case "assignment_pattern":
				bind(
					target.field("left"),
					{ t: "either", items: [expr, expression(target.field("right"))] },
					pos,
					wide,
				);
		}
	};

	const kinds = [
		"import_statement",
		"export_statement",
		"variable_declarator",
		"assignment_expression",
		"augmented_assignment_expression",
		"public_field_definition",
		"class_declaration",
		"for_in_statement",
		"call_expression",
		"new_expression",
	];
	for (const n of nodesOf(root, kinds, budget)) {
		const pos = at(n);
		switch (n.kind()) {
			case "import_statement":
			case "export_statement":
				importFact(n, facts);
				break;
			case "variable_declarator": {
				const value = n.field("value");
				if (value) bind(n.field("name"), expression(value), pos, false);
				break;
			}
			case "public_field_definition": {
				const value = n.field("value");
				const name = n.field("name")?.text();
				if (value && name)
					facts.binds.push({ name: `this.${name}`, expr: expression(value), pos, wide: true });
				break;
			}
			case "class_declaration": {
				const base = named(n).find((c) => c.kind() === "class_heritage");
				const of = base ? named(base)[0] : undefined;
				const name = n.field("name")?.text();
				if (of && name)
					facts.binds.push({
						name,
						expr: expression(of.kind() === "extends_clause" ? named(of)[0] : of),
						pos,
					});
				break;
			}
			case "assignment_expression":
				bind(n.field("left"), expression(n.field("right")), pos, true);
				break;
			case "augmented_assignment_expression": {
				const op = n.field("operator")?.text();
				const right = expression(n.field("right"));
				bind(
					n.field("left"),
					op === "||=" || op === "??=" || right.t === "plain" ? right : NOTHING,
					pos,
					true,
				);
				break;
			}
			case "for_in_statement": {
				const over = expression(n.field("right"));
				const each: Expr =
					over.t === "list" ? { t: "either", items: over.items } : { t: "index", of: over, key: NOTHING };
				bind(n.field("left"), each, pos, false);
				break;
			}
			default: {
				const call = expression(n);
				if (call.t !== "call") break;
				facts.calls.push(call);
				if (call.fn.t === "name" && call.fn.name === "require") localModule(call.args[0], facts, pos);
				if (call.fn.t === "name" && call.fn.name === "import") localModule(call.args[0], facts, pos);
				if (call.fn.t === "attr" && call.fn.of.t === "name" && /^(?:push|unshift)$/.test(call.fn.name))
					facts.grows.push({ name: call.fn.of.name, items: { t: "list", items: call.args }, pos });
			}
		}
	}

	const URL_START = "^[\"'`]\\s*[a-zA-Z][a-zA-Z0-9+.-]*://";
	for (const n of root.findAll({
		rule: {
			any: [
				{ kind: "string", regex: URL_START },
				{ kind: "template_string", regex: URL_START },
			],
		},
	})) {
		if (budget.spent()) break;
		if (inPassiveText(n)) continue;
		const e = expression(n);
		if (e.t === "text")
			facts.urls.push({
				text: e.parts
					.map((p) => (typeof p === "string" ? p : "\uE000"))
					.join("")
					.trim(),
				pos: at(n),
			});
	}
	return facts;
}

/** Every identifier a pattern binds. */
function names(pattern: Node): string[] {
	const own = /^(?:identifier|shorthand_property_identifier_pattern)$/.test(pattern.kind())
		? [pattern.text()]
		: [];
	return [...own, ...named(pattern).flatMap(names)];
}

function importFact(n: Node, facts: Facts): void {
	const pos = at(n);
	if (n.children().some((c) => c.kind() === "type")) return;
	const clause = named(n).find((c) => c.kind() === "import_clause" || c.kind() === "import_require_clause");
	const holder = clause?.kind() === "import_require_clause" ? clause : n;
	const source = named(holder).find((c) => c.kind() === "string");
	if (!source) return;
	const from = expression(source);
	const module = from.t === "text" && typeof from.parts[0] === "string" ? from.parts[0] : "";
	localModule(from, facts, pos);
	const { root, rest } = modulePath(module);
	if (!clause) facts.imports.push({ root, rest, pos });
	for (const c of clause ? named(clause) : []) {
		if (c.kind() === "identifier") facts.imports.push({ local: c.text(), root, rest, pos });
		else if (c.kind() === "namespace_import")
			facts.imports.push({ local: named(c)[0]?.text(), root, rest, pos });
		else if (c.kind() === "named_imports") {
			for (const s of named(c)) {
				const name = s.field("name")?.text() ?? "";
				facts.imports.push({
					local: s.field("alias")?.text() ?? name,
					root,
					rest: name === "default" ? rest : `${rest}.${name}`,
					pos,
				});
			}
		}
	}
}

/** `node:dns/promises` as `dns` + `.promises`. */
export function modulePath(spec: string): { root: string; rest: string } {
	const plain = spec.replace(/^node:/, "");
	const own = /^(dns|fs|timers|stream|readline|util)\/(\w+)$/.exec(plain);
	return own ? { root: own[1], rest: `.${own[2]}` } : { root: plain, rest: "" };
}

/** A module it loads: a file of this project, if that is what the name turns out to mean. */
function localModule(spec: Expr | undefined, facts: Facts, pos: number): void {
	if (spec?.t !== "text" || spec.parts.length !== 1 || typeof spec.parts[0] !== "string") return;
	const [path] = spec.parts;
	// These are said to be loaded from a URL, or are packages by their very name.
	if (/^(?:https?|data|node|npm|jsr|bun):/.test(path)) return;
	const relative = /^\.{0,2}\/|^\.\.?$/.test(path);
	facts.files.push({
		module: path,
		pos,
		required: relative && !/\.(?:css|scss|less|svg|png|jpe?g|gif|html|md|txt|json|wasm)$/i.test(path),
	});
}

/** Keys whose value is told to someone rather than fetched. */
const DESCRIBES =
	/^["']?(?:referer|origin|user-agent|describe|description|help|title|text|label|message|homepage|documentation|docs|license|author|\$?schema)["']?$/i;

function inPassiveText(n: Node): boolean {
	let child = n;
	// Once inside a call, only an assertion or a print further out makes the text passive.
	let called = false;
	for (let p = n.parent(), i = 0; p && i < 8; child = p, p = p.parent(), i++) {
		const kind = p.kind();
		if (
			called &&
			kind !== "call_expression" &&
			!/^(?:arguments|argument_list|attribute|member_expression|await|await_expression)$/.test(kind)
		)
			return false;
		if (
			kind === "import_statement" ||
			kind === "export_statement" ||
			kind === "expression_statement" ||
			kind === "throw_statement" ||
			kind === "jsx_attribute" ||
			kind === "literal_type"
		)
			return true;
		if (kind === "pair") {
			const key = p.field("key");
			return key?.range().start.index === at(child) || DESCRIBES.test(key?.text() ?? "");
		}
		if (kind === "call_expression") {
			const name = p.field("function")?.text() ?? "";
			if (PRINTS.test(name)) return true;
			called = true;
			continue;
		}
		if (kind === "new_expression") return /Error$/.test(p.field("constructor")?.text() ?? "");
		if (kind === "binary_expression") {
			if (/^[=!]==?$/.test(p.field("operator")?.text() ?? "")) return true;
			continue;
		}
		if (
			!/^(?:arguments|member_expression|parenthesized_expression|template_string|ternary_expression)$/.test(
				kind,
			)
		)
			return false;
	}
	return false;
}

const DEPTH_LIMIT = 60;

/** One JavaScript expression in the shared model. */
export function expression(n: Node | null | undefined, depth = 0): Expr {
	if (!n || depth > DEPTH_LIMIT) return NOTHING;
	const next = (c: Node | null | undefined) => expression(c, depth + 1);
	switch (n.kind()) {
		case "identifier":
		case "shorthand_property_identifier":
		case "import":
			return { t: "name", name: n.text(), pos: at(n) };
		case "this":
			return { t: "name", name: "this", pos: at(n) };
		case "string":
		case "template_string": {
			const parts: (string | Expr)[] = [];
			for (const c of n.children()) {
				if (c.kind() === "string_fragment") parts.push(c.text());
				else if (c.kind() === "escape_sequence") parts.push(unescaped(c.text()));
				else if (c.kind() === "template_substitution") parts.push(next(named(c)[0]));
			}
			return { t: "text", parts: joinStrings(parts) };
		}
		case "member_expression":
			return { t: "attr", of: next(n.field("object")), name: n.field("property")?.text() ?? "" };
		case "subscript_expression":
			return { t: "index", of: next(n.field("object")), key: next(n.field("index")) };
		case "new_expression":
		case "call_expression": {
			const call: Call = {
				t: "call",
				fn: next(n.field("constructor") ?? n.field("function")),
				args: [],
				named: new Map(),
				pos: at(n),
			};
			const args = n.field("arguments");
			if (args?.kind() === "template_string") {
				// A tagged template: $`curl ${x}`.
				call.args.push(next(args));
				call.named.set("`", { t: "plain", text: "" });
			} else for (const a of args ? named(args) : []) call.args.push(next(a));
			return call;
		}
		case "spread_element":
			return { t: "spread", of: next(named(n)[0]) };
		case "parenthesized_expression":
		case "await_expression":
		case "as_expression":
		case "satisfies_expression":
		case "non_null_expression":
			return next(named(n)[0]);
		case "type_assertion":
			return next(named(n).at(-1));
		case "sequence_expression":
			return next(named(n).at(-1));
		case "assignment_expression":
			return next(n.field("right"));
		case "array":
			return { t: "list", items: named(n).map(next) };
		case "object":
			return {
				t: "dict",
				entries: named(n).flatMap((p): { key?: Expr; value: Expr }[] => {
					if (p.kind() === "pair") {
						const key = p.field("key");
						const k = key?.kind();
						const text: Expr =
							k === "property_identifier"
								? { t: "text", parts: [key?.text() ?? ""] }
								: k === "computed_property_name"
									? next(named(key as Node)[0])
									: next(key);
						return [{ key: text, value: next(p.field("value")) }];
					}
					if (p.kind() === "shorthand_property_identifier")
						return [{ key: { t: "text", parts: [p.text()] }, value: next(p) }];
					if (p.kind() === "spread_element") return [{ value: next(named(p)[0]) }];
					return [];
				}),
			};
		case "binary_expression": {
			const op = n.field("operator")?.text();
			if (op === "+") return { t: "sum", left: next(n.field("left")), right: next(n.field("right")) };
			if (op === "||" || op === "??")
				return { t: "either", items: [next(n.field("left")), next(n.field("right"))] };
			if (op === "&&") return next(n.field("right"));
			return { t: "plain", text: "" };
		}
		case "ternary_expression":
			return { t: "either", items: [next(n.field("consequence")), next(n.field("alternative"))] };
		case "number":
		case "true":
		case "false":
		case "null":
		case "undefined":
		case "regex":
		case "arrow_function":
		case "function_expression":
		case "unary_expression":
			return { t: "plain", text: n.text().slice(0, 40) };
		default:
			return NOTHING;
	}
}

/** Neighbouring literal pieces as one, so a single plain string has a single part. */
function joinStrings(parts: (string | Expr)[]): (string | Expr)[] {
	const out: (string | Expr)[] = [];
	for (const p of parts) {
		const last = out.at(-1);
		if (typeof p === "string" && typeof last === "string") out[out.length - 1] = last + p;
		else out.push(p);
	}
	return out;
}

function refs(root: Node, wanted: ReadonlySet<string>, budget: Budget): Ref[] {
	if (wanted.size === 0 || budget.check()) return [];
	const out: Ref[] = [];
	const regex = `^(?:${[...wanted].map((n) => n.replace(/[^\w]/g, "\\$&")).join("|")})$`;
	for (const id of root.findAll({
		rule: {
			any: [
				{ kind: "identifier", regex },
				{ kind: "shorthand_property_identifier", regex },
			],
		},
	})) {
		if (budget.spent()) break;
		let node = id;
		let parent = id.parent();
		while (parent) {
			// Each step up a long chain costs more than the last.
			if (budget.spent()) return out;
			const kind = parent.kind();
			const chains =
				kind === "member_expression" || kind === "call_expression" || kind === "subscript_expression";
			const first = named(parent)[0];
			const leads = first !== undefined && at(first) === at(node);
			const isNew =
				kind === "new_expression" && parent.field("constructor")?.range().start.index === at(node);
			if (
				!(chains && leads) &&
				!isNew &&
				!/^(?:await_expression|parenthesized_expression|non_null_expression|as_expression)$/.test(kind)
			)
				break;
			node = parent;
			parent = parent.parent();
		}
		out.push({
			chain: expression(node),
			context: context(node, parent),
			passedTo: calleeOf(parent),
			pos: at(id),
		});
	}
	return out;
}

/** The function name when `parent` is the argument list of a plain call. */
function calleeOf(parent: Node | null): string | undefined {
	const call = parent?.kind() === "arguments" ? parent.parent() : null;
	const fn = call?.kind() === "call_expression" ? call.field("function") : null;
	return fn?.text();
}

function context(node: Node, parent: Node | null): Ref["context"] {
	switch (parent?.kind()) {
		case "import_specifier":
		case "import_clause":
		case "namespace_import":
		case "import_require_clause":
		case "expression_statement":
		case "type_query":
		case "function_declaration":
		case "required_parameter":
		case "optional_parameter":
		case "class_heritage":
		case "extends_clause":
			return "harmless";
		case "variable_declarator":
		case "assignment_expression":
		case "public_field_definition":
			return "assigned";
		case "unary_expression":
			return parent.text().startsWith("typeof") ? "harmless" : "used";
		case "binary_expression":
			return /^(?:instanceof|[=!]==?)$/.test(parent.field("operator")?.text() ?? "") ? "harmless" : "used";
		case "if_statement":
			return at(node) >= 0 ? "harmless" : "used";
		default:
			return "used";
	}
}
