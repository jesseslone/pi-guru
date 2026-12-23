/** Python source as {@link Facts}. */

import type { Budget } from "../budget.ts";
import { at, enclosing, type Node, named, nodesOf, unescaped } from "./ast.ts";
import { type Call, type Expr, type Facts, type FunctionFact, NOTHING, type Ref } from "./model.ts";

const PRINTS =
	/^(?:(?:self\.)?assert\w*$|print|log|logger|logging|warnings|console|parser|argparse|click|typer|st|ap|sys\.std(?:out|err))\b|\.(?:debug|info|warning|warn|error|critical|exception|add_argument|echo|help|format_help|startswith|endswith|replace|split|rsplit|partition|removeprefix|match|search|compile|sub|findall|count|index|find|strip|lstrip|rstrip)$/;

export function pythonFacts(root: Node, budget: Budget): Facts {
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
	const globals = new Set<string>();
	if (budget.check()) return facts;
	facts.broken = root.findAll({ rule: { kind: "ERROR" } }).length > 0;

	for (const n of nodesOf(
		root,
		["function_definition", "lambda", "global_statement", "nonlocal_statement"],
		budget,
	)) {
		if (n.kind().endsWith("_statement")) {
			for (const id of named(n)) globals.add(id.text());
			continue;
		}
		const { start, end } = n.range();
		facts.functions.push({
			name: n.field("name")?.text(),
			params: params(n.field("parameters")),
			from: start.index,
			to: end.index,
		});
	}
	facts.functions.sort((a, b) => a.from - b.from);

	const bind = (target: Node | null, expr: Expr, pos: number): void => {
		if (!target) return;
		const kind = target.kind();
		if (kind === "identifier") {
			const name = target.text();
			facts.binds.push({
				name,
				expr,
				pos,
				wide: globals.has(name) && enclosing(facts.functions, pos) !== undefined,
			});
		} else if (kind === "attribute")
			facts.binds.push({ name: target.text().replace(/\s+/g, ""), expr, pos, wide: true });
		else if (
			kind === "pattern_list" ||
			kind === "tuple_pattern" ||
			kind === "list_pattern" ||
			kind === "tuple"
		) {
			const items = named(target);
			for (const [i, t] of items.entries())
				bind(t, expr.t === "list" && expr.items.length === items.length ? expr.items[i] : NOTHING, pos);
		} else if (kind === "subscript") {
			// `cfg["url"] = x` is read back as an attribute of the same name.
			const key = expression(target.field("subscript"));
			const of = target.field("value");
			const text = key.t === "text" && key.parts.length === 1 ? key.parts[0] : undefined;
			if (of && typeof text === "string")
				facts.binds.push({ name: `${of.text()}.${text}`, expr, pos, wide: true });
		}
	};

	const kinds = [
		"import_statement",
		"import_from_statement",
		"assignment",
		"augmented_assignment",
		"named_expression",
		"for_statement",
		"for_in_clause",
		"as_pattern",
		"class_definition",
		"call",
	];
	for (const n of nodesOf(root, kinds, budget)) {
		const pos = at(n);
		switch (n.kind()) {
			case "import_statement":
				for (const c of named(n)) {
					const alias = c.kind() === "aliased_import";
					const path = (alias ? c.field("name") : c)?.text().replace(/\s+/g, "") ?? "";
					const [root] = path.split(".");
					facts.imports.push(
						alias
							? { local: c.field("alias")?.text(), root, rest: path.slice(root.length), pos }
							: { local: root, root, rest: "", pos },
					);
					facts.files.push({ module: path, pos, required: false });
				}
				break;
			case "import_from_statement": {
				const from = n.field("module_name");
				const text = from?.text().replace(/\s+/g, "") ?? "";
				const dots = /^\.*/.exec(text)?.[0].length ?? 0;
				const module = text.slice(dots);
				facts.files.push({ module: text, pos, required: false });
				for (const c of named(n).slice(1)) {
					if (c.kind() === "wildcard_import") {
						const [root] = module.split(".");
						if (dots === 0) facts.imports.push({ local: "*", root, rest: module.slice(root.length), pos });
						facts.files.push({ module: text, member: "*", pos, required: false });
						continue;
					}
					const alias = c.kind() === "aliased_import";
					const name = (alias ? c.field("name") : c)?.text() ?? "";
					const [root] = module.split(".");
					if (dots === 0)
						facts.imports.push({
							local: alias ? c.field("alias")?.text() : name,
							root,
							rest: `${module.slice(root.length)}.${name}`,
							pos,
						});
					facts.files.push({ module: text, member: name, pos, required: false });
				}
				break;
			}
			case "assignment": {
				const right = n.field("right");
				if (right) bind(n.field("left"), expression(right), pos);
				break;
			}
			case "augmented_assignment": {
				const left = n.field("left");
				if (!left) break;
				const right = expression(n.field("right"));
				if (right.t === "list") facts.grows.push({ name: left.text(), items: right, pos });
				else bind(left, right.t === "plain" ? right : NOTHING, pos);
				break;
			}
			case "named_expression":
				bind(n.field("name"), expression(n.field("value")), pos);
				break;
			case "for_statement":
			case "for_in_clause": {
				const over = expression(n.field("right"));
				const each: Expr =
					over.t === "list" ? { t: "either", items: over.items } : { t: "index", of: over, key: NOTHING };
				bind(n.field("left"), n.field("left")?.kind() === "identifier" ? each : NOTHING, pos);
				break;
			}
			case "as_pattern": {
				const [value, target] = named(n);
				if (target && n.parent()?.kind() !== "except_clause") bind(named(target)[0], expression(value), pos);
				break;
			}
			case "class_definition": {
				// `class S(requests.Session)`: an S connects the way its base does.
				const bases = n.field("superclasses");
				if (bases) bind(n.field("name"), { t: "either", items: named(bases).map((b) => expression(b)) }, pos);
				break;
			}
			case "call": {
				const call = expression(n);
				if (call.t !== "call") break;
				facts.calls.push(call);
				if (
					call.fn.t === "attr" &&
					call.fn.of.t === "name" &&
					/^(?:append|extend|insert)$/.test(call.fn.name)
				) {
					const item = call.args.at(-1) ?? NOTHING;
					const items: Expr =
						call.fn.name === "extend"
							? { t: "list", items: [{ t: "spread", of: item }] }
							: { t: "list", items: [item] };
					facts.grows.push({ name: call.fn.of.name, items, pos });
				}
			}
		}
	}

	for (const n of root.findAll({
		rule: { kind: "string", regex: "^[rbuRBUfF]*[\"']+\\s*[a-zA-Z][a-zA-Z0-9+.-]*://" },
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

/** Keys whose value is told to someone rather than fetched. */
const DESCRIBES =
	/^["']?(?:referer|origin|user-agent|describe|description|help|title|text|label|message|homepage|documentation|docs|license|author|\$?schema)["']?$/i;

/** A docstring, a dictionary key, text that is printed, or a string something is compared with. */
function inPassiveText(n: Node): boolean {
	let child = n;
	// Once inside a call, only an assertion or a print further out makes the text passive.
	let called = false;
	for (let p = n.parent(), i = 0; p && i < 8; child = p, p = p.parent(), i++) {
		const kind = p.kind();
		if (
			called &&
			kind !== "call" &&
			!/^(?:arguments|argument_list|attribute|member_expression|await|await_expression)$/.test(kind)
		)
			return false;
		if (
			kind === "expression_statement" ||
			kind === "comparison_operator" ||
			kind === "raise_statement" ||
			kind === "assert_statement"
		)
			return true;
		if (kind === "pair") {
			const key = p.field("key");
			return key?.range().start.index === at(child) || DESCRIBES.test(key?.text() ?? "");
		}
		if (kind === "call") {
			const name = p.field("function")?.text() ?? "";
			if (PRINTS.test(name)) return true;
			called = true;
			continue;
		}
		if (kind === "keyword_argument") {
			if (/^(?:help|description|epilog|usage|default_help)$/.test(p.field("name")?.text() ?? "")) return true;
			continue;
		}
		if (
			!/^(?:argument_list|attribute|binary_operator|parenthesized_expression|concatenated_string|conditional_expression)$/.test(
				kind,
			)
		)
			return false;
	}
	return false;
}

function params(n: Node | null): FunctionFact["params"] {
	if (!n) return [];
	return named(n).map((p) => {
		const fallback = p.field("value");
		const name = p.field("name") ?? (p.kind() === "identifier" ? p : named(p)[0]);
		const starred = p.kind().includes("splat");
		return {
			name: name?.text() ?? "",
			fallback: starred ? NOTHING : fallback ? expression(fallback) : undefined,
		};
	});
}

const DEPTH_LIMIT = 60;

/** One Python expression in the shared model. */
export function expression(n: Node | null | undefined, depth = 0): Expr {
	if (!n || depth > DEPTH_LIMIT) return NOTHING;
	const next = (c: Node | null | undefined) => expression(c, depth + 1);
	switch (n.kind()) {
		case "identifier":
			return { t: "name", name: n.text(), pos: at(n) };
		case "string":
			return string(n, depth);
		case "concatenated_string":
			return {
				t: "text",
				parts: named(n).flatMap((s) => {
					const e = next(s);
					return e.t === "text" ? e.parts : [e];
				}),
			};
		case "attribute":
			return { t: "attr", of: next(n.field("object")), name: n.field("attribute")?.text() ?? "" };
		case "subscript":
			return { t: "index", of: next(n.field("value")), key: next(n.field("subscript")) };
		case "call": {
			const call: Call = { t: "call", fn: next(n.field("function")), args: [], named: new Map(), pos: at(n) };
			const args = n.field("arguments");
			for (const a of args ? named(args) : []) {
				if (a.kind() === "keyword_argument")
					call.named.set(a.field("name")?.text() ?? "", next(a.field("value")));
				else if (a.kind() === "dictionary_splat") call.named.set("**", next(named(a)[0]));
				else call.args.push(next(a));
			}
			return call;
		}
		case "parenthesized_expression":
		case "await":
			return next(named(n)[0]);
		case "list":
		case "tuple":
		case "expression_list":
		case "set":
			return { t: "list", items: named(n).map(next) };
		case "list_splat":
			return { t: "spread", of: next(named(n)[0]) };
		case "dictionary":
			return {
				t: "dict",
				entries: named(n).map((p) =>
					p.kind() === "pair"
						? { key: next(p.field("key")), value: next(p.field("value")) }
						: { value: next(named(p)[0]) },
				),
			};
		case "binary_operator": {
			const op = n.field("operator")?.text();
			if (op === "+") return { t: "sum", left: next(n.field("left")), right: next(n.field("right")) };
			// `BASE / "x"` joins paths; `"%s" % x` fills a template.
			if (op === "/") {
				const joined: Expr = { t: "text", parts: [next(n.field("left")), "/", next(n.field("right"))] };
				return {
					t: "call",
					fn: { t: "name", name: "Path", pos: at(n) },
					args: [joined],
					named: new Map(),
					pos: at(n),
				};
			}
			if (op === "%") return percent(next(n.field("left")), next(n.field("right")));
			return { t: "plain", text: "" };
		}
		case "boolean_operator":
			return { t: "either", items: [next(n.field("left")), next(n.field("right"))] };
		case "conditional_expression": {
			const [yes, , no] = named(n);
			return { t: "either", items: [next(yes), next(no)] };
		}
		case "named_expression":
			return next(n.field("value"));
		case "integer":
		case "float":
		case "true":
		case "false":
		case "none":
		case "lambda":
		case "comparison_operator":
		case "not_operator":
			return { t: "plain", text: n.text().slice(0, 40) };
		default:
			return NOTHING;
	}
}

function string(n: Node, depth: number): Expr {
	const parts: (string | Expr)[] = [];
	const raw = /^[a-z]*r/i.test(
		n
			.text()
			.slice(0, 3)
			.replace(/["'].*/, ""),
	);
	for (const c of n.children()) {
		if (c.kind() === "interpolation") parts.push(expression(named(c)[0], depth + 1));
		else if (c.kind() === "string_content") {
			const escapes = raw ? [] : c.children().filter((x) => x.kind() === "escape_sequence");
			let text = c.text();
			if (escapes.length > 0) {
				const base = at(c);
				let out = "";
				let from = 0;
				for (const e of escapes) {
					const { start, end } = e.range();
					out += text.slice(from, start.index - base) + unescaped(e.text());
					from = end.index - base;
				}
				text = out + text.slice(from);
			}
			parts.push(text);
		}
	}
	return { t: "text", parts };
}

/** `"https://%s/x" % host` as a template. */
function percent(left: Expr, right: Expr): Expr {
	if (left.t !== "text") return NOTHING;
	const values = right.t === "list" ? [...right.items] : [right];
	const parts = left.parts.flatMap((p): (string | Expr)[] => {
		if (typeof p !== "string") return [p];
		const bits = p.split(/%(?:\(\w+\))?[-#0 +]*(?:[1-9.][\d.]*)?[sdrfx]/);
		return bits.flatMap((b, i) =>
			i === 0 ? [b] : [right.t === "dict" ? NOTHING : (values.shift() ?? NOTHING), b],
		);
	});
	return { t: "text", parts };
}

function refs(root: Node, names: ReadonlySet<string>, budget: Budget): Ref[] {
	if (names.size === 0 || budget.check()) return [];
	const out: Ref[] = [];
	const regex = `^(?:${[...names].map((n) => n.replace(/[^\w]/g, "\\$&")).join("|")})$`;
	for (const id of root.findAll({ rule: { kind: "identifier", regex } })) {
		if (budget.spent()) break;
		let node = id;
		let parent = id.parent();
		if (!parent) continue;
		// `x.name` and `f(name=…)` only share the spelling.
		if (parent.kind() === "attribute" && parent.field("attribute")?.range().start.index === at(id)) continue;
		if (parent.kind() === "keyword_argument" && parent.field("name")?.range().start.index === at(id))
			continue;
		while (parent) {
			if (budget.spent()) return out;
			const kind = parent.kind();
			const first = named(parent)[0];
			const leads = first !== undefined && at(first) === at(node);
			if (
				!((kind === "attribute" || kind === "call" || kind === "subscript") && leads) &&
				kind !== "await" &&
				kind !== "parenthesized_expression"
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
	const call = parent?.kind() === "argument_list" ? parent.parent() : null;
	const fn = call?.kind() === "call" ? call.field("function") : null;
	return fn?.text();
}

function context(node: Node, parent: Node | null): Ref["context"] {
	if (!parent) return "used";
	const kind = parent.kind();
	for (let up: Node | null = parent, i = 0; up && i < 4; up = up.parent(), i++)
		if (up.kind() === "type") return "harmless";
	switch (kind) {
		case "dotted_name":
		case "aliased_import":
		case "import_statement":
		case "import_from_statement":
		case "type":
		case "except_clause":
		case "comparison_operator":
		case "decorator":
		case "global_statement":
		case "del_statement":
		case "as_pattern_target":
		case "parameters":
		case "default_parameter":
		case "typed_parameter":
		case "function_definition":
		case "lambda_parameters":
		case "pattern_list":
		case "delete_statement":
			return "harmless";
		case "assignment":
		case "named_expression":
			return "assigned";
		case "as_pattern":
			return parent.parent()?.kind() === "except_clause" ? "harmless" : "assigned";
		case "with_item":
		case "expression_statement":
		case "for_statement":
			return at(node) === at(parent) ? "harmless" : "used";
		case "tuple":
			return parent.parent()?.kind() === "except_clause" ||
				parent.parent()?.parent()?.kind() === "except_clause"
				? "harmless"
				: "used";
		case "argument_list": {
			// `class A(requests.Session)` and `isinstance(e, requests.X)` only name the type.
			const owner = parent.parent();
			if (
				owner?.kind() === "call" &&
				/^(?:isinstance|issubclass|cast|type)$/.test(owner.field("function")?.text() ?? "")
			)
				return "harmless";
			return "used";
		}
		default:
			return "used";
	}
}
