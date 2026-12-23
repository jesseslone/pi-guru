/**
 * The recipes a `make` or `just` call would run, read from the file without running
 * either tool. Variables are filled in where they are plain text; the rest become {@link OPAQUE}.
 */

import { upTo } from "../linear.ts";
import { OPAQUE } from "../sites/normalize.ts";

export interface Recipe {
	/** Shell text, or a whole script when `just` runs the body through a `#!` line. */
	text: string;
	line: number;
	script: boolean;
}

/** Marks where a `\\` joined two lines, so line numbers stay right. */
const JOIN = "\uE001";

/** A variable set for one target and what it needs: `prod: HOST = x`. */
type Setting = [name: string, op: string, value: string];
type Vars = ReadonlyMap<string, string>;

interface Rule {
	needs: string[];
	recipes: Recipe[];
	settings: Setting[];
}

export interface Recipes {
	recipes: Recipe[];
	/** Other makefiles it includes. */
	includes: string[];
	/** A target that nothing here says how to build. */
	missing: boolean;
}

/** What make starts with. Flags are empty, so they never read as something unknown. */
const BUILT_IN: Record<string, string> = {
	MAKE: "make",
	SHELL: "/bin/sh",
	CC: "cc",
	CXX: "c++",
	CPP: "cc -E",
	AR: "ar",
	AS: "as",
	LD: "ld",
	FC: "f77",
	LEX: "lex",
	YACC: "yacc",
	M4: "m4",
	RM: "rm -f",
	ARFLAGS: "rv",
	CFLAGS: "",
	CXXFLAGS: "",
	CPPFLAGS: "",
	LDFLAGS: "",
	LDLIBS: "",
	MAKEFLAGS: "",
	MAKECMDGOALS: "",
	CURDIR: ".",
};

/** One target reached, with the variables set for it on the way there. */
interface Reached {
	name: string;
	recipes: Recipe[];
	settings: Setting[];
}

/** Recipes for `targets` and everything they depend on; every recipe when a target can't be found. */
function reach(rules: Map<string, Rule>, targets: string[]): { reached: Reached[]; missing: boolean } {
	const patterns = [...rules].filter(([p]) => p.includes("%"));
	const matching = (name: string) => patterns.filter(([p]) => matches(p, name)).map(([, r]) => r);
	if (targets.some((t) => !rules.has(t) && matching(t).length === 0))
		return {
			reached: [...rules].map(([name, r]) => ({ name, recipes: r.recipes, settings: r.settings })),
			missing: true,
		};
	const out: Reached[] = [];
	const seen = new Set<string>();
	const queue: { name: string; settings: Setting[] }[] = targets.map((name) => ({ name, settings: [] }));
	for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
		const { name } = next;
		const own = rules.get(name);
		const settings = own?.settings.length ? [...next.settings, ...own.settings] : next.settings;
		const key = `${name}\0${settings.join("\0")}`;
		if (seen.has(key) || seen.size > 5000) continue;
		seen.add(key);
		// A rule with no recipe of its own takes the one of a pattern that fits.
		const used = own && own.recipes.length > 0 ? [own] : [...(own ? [own] : []), ...matching(name)];
		for (const r of used) {
			out.push({ name, recipes: r.recipes, settings });
			queue.push(...r.needs.map((n) => ({ name: n, settings })));
		}
	}
	return { reached: out, missing: false };
}

function matches(pattern: string, name: string): boolean {
	const [before, after] = pattern.split("%");
	return (
		name.startsWith(before) &&
		name.endsWith(after ?? "") &&
		name.length >= before.length + (after ?? "").length
	);
}

/** Longest text one variable may come to, and most variables filled in for one file. */
const MAX_EXPANDED = 20_000;
const MAX_STEPS = 100_000;

const NAME = "\\w[\\w.-]*";
const VARIABLE = new RegExp(`^\\s*(?:export\\s+|override\\s+)?(${NAME})\\s*(::?:?=|\\?=|\\+=|!=|=)\\s*(.*)$`);
const TARGET_VARIABLE = new RegExp(
	`^([^:=\\s][^:=]*)::?\\s*(?:export\\s+|override\\s+|private\\s+)?(${NAME})\\s*(::?:?=|\\?=|\\+=|=)\\s*(.*)$`,
);

export function makeRecipes(source: string, targets: string[], given: Vars, env: Vars): Recipes {
	const vars = new Map<string, string>();
	const rules = new Map<string, Rule>();
	const includes: string[] = [];
	const always: Recipe[] = [];
	let first: string | undefined;
	let current: Rule[] = [];
	let steps = 0;
	const expand = (text: string, own: Vars = NONE, depth = 0): string => {
		if (depth > 10 || text.length > MAX_EXPANDED || steps > MAX_STEPS) return OPAQUE;
		let made = 0;
		const count = (value: string): string => {
			made += value.length;
			return made > MAX_EXPANDED ? "" : value;
		};
		const out = text.replace(
			/\$\$|\$\((\w[\w.-]*)\)|\$\{(\w[\w.-]*)\}|\$\([^()]*(?:\([^()]*\)[^()]*)*\)|\$[^$\s]/g,
			(m, a, b) => {
				if (made > MAX_EXPANDED || ++steps > MAX_STEPS) return "";
				if (m === "$$") return "$";
				if (m === "$@") return own.get("@") ?? OPAQUE;
				const name: string | undefined = a ?? b;
				if (name === undefined) {
					// The files a pattern finds are files here, whichever they are.
					const found = /^\$\(wildcard\s+(?=\S)(.*)\)$/.exec(m);
					if (found) return count(expand(found[1], own, depth + 1));
					return /^\$\((?:info|warning|error)\s/.test(m) ? "" : OPAQUE;
				}
				const value = given.get(name) ?? own.get(name) ?? vars.get(name) ?? env.get(name);
				if (value !== undefined) return count(expand(value, own, depth + 1));
				return Object.hasOwn(BUILT_IN, name) ? BUILT_IN[name] : OPAQUE;
			},
		);
		return made > MAX_EXPANDED || steps > MAX_STEPS ? OPAQUE : out;
	};
	const assign = (name: string, op: string, value: string, line: number): void => {
		// `?=` only applies when the environment doesn't say.
		if (op === "?=" && env.has(name)) return;
		if (op === "!=") always.push({ text: value, line, script: false });
		const before = vars.get(name);
		if (op === "+=") vars.set(name, before === undefined ? value : `${before} ${value}`);
		// Assigned twice, it could be either.
		else if (op === "!=" || (before !== undefined && op !== "?=" && before !== value)) vars.set(name, OPAQUE);
		else if (op !== "?=" || before === undefined) vars.set(name, value);
	};
	const lines = source
		.replace(/\\\r?\n[ \t]*/g, (m) => ` ${JOIN.repeat(m.split("\n").length - 1)}`)
		.split("\n");
	let number = 0;
	let defining: { name: string; lines: string[] } | undefined;
	for (const raw of lines) {
		number++;
		const at = number;
		number += raw.split(JOIN).length - 1;
		const line = raw.split(JOIN).join("");
		if (defining) {
			if (/^\s*endef\b/.test(line)) {
				assign(defining.name, "=", defining.lines.join("\n"), at);
				defining = undefined;
			} else defining.lines.push(line);
			continue;
		}
		const define = /^\s*(?:override\s+)?define\s+([\w.-]+)/.exec(line);
		if (define) {
			defining = { name: define[1], lines: [] };
			continue;
		}
		// `$(shell …)` runs while make reads the file, whatever the target.
		for (const m of line.matchAll(/\$\(shell\s+(?=\S)((?:[^()]|\([^()]*\))*)\)/g))
			always.push({ text: m[1], line: at, script: false });
		if (line.startsWith("\t")) {
			const text = line.replace(/^\t\s*[-@+]*\s*/, "");
			for (const r of current) r.recipes.push({ text, line: at, script: false });
			continue;
		}
		const bare = upTo(line, /(?:^|\s)#/);
		if (bare.trim() === "") continue;
		const include = /^\s*[-s]?include\s+(\S.*)$/.exec(bare);
		if (include) {
			includes.push(...expand(include[1]).split(/\s+/));
			continue;
		}
		const variable = VARIABLE.exec(bare);
		if (variable) {
			assign(variable[1], variable[2], variable[3], at);
			continue;
		}
		const setting = TARGET_VARIABLE.exec(bare);
		const rule = setting ?? /^([^:=\s][^:=]*)::?(?!=)([^;]*)(?:;(.*))?$/.exec(bare);
		if (!rule) continue;
		if (!setting) current = [];
		for (const name of expand(rule[1]).trim().split(/\s+/)) {
			const r = rules.get(name) ?? { needs: [], recipes: [], settings: [] };
			rules.set(name, r);
			if (setting) {
				r.settings.push([setting[2], setting[3], setting[4]]);
				continue;
			}
			r.needs.push(
				...expand(rule[2])
					.split(/\s+/)
					.filter((n) => n !== "" && n !== "|"),
			);
			if (rule[3]) r.recipes.push({ text: rule[3], line: at, script: false });
			current.push(r);
			if (!name.startsWith(".") && !name.includes("%")) first ??= name;
		}
	}
	const wanted = targets.length > 0 ? targets : first ? [first] : [];
	const { reached, missing } = reach(rules, wanted);
	const recipes = always.map((r) => ({ ...r, text: expand(r.text) }));
	for (const { name, recipes: own, settings } of reached) {
		const scope = new Map<string, string>(name.includes("%") ? [] : [["@", name]]);
		for (const [k, op, value] of settings)
			scope.set(k, op === "+=" ? `${scope.get(k) ?? vars.get(k) ?? ""} ${value}` : value);
		// With `.ONESHELL:` a recipe's lines share one shell, so a `cd` in one holds for the next.
		if (rules.has(".ONESHELL") && own.length > 1)
			recipes.push({ ...own[0], text: own.map((r) => expand(r.text, scope)).join("\n") });
		else for (const r of own) recipes.push({ ...r, text: expand(r.text, scope) });
	}
	return { recipes, includes, missing };
}

const NONE: Vars = new Map();

interface JustRule extends Rule {
	params: { name: string; value: string; rest: boolean }[];
}

export interface JustRecipes extends Recipes {
	/** `mod ops` and `mod ops 'path'`. */
	modules: { name: string; path?: string }[];
}

/** `words` are the recipes to run with their arguments, `given` the variables set on the command line. */
export function justRecipes(source: string, words: string[], given: Vars): JustRecipes {
	const rules = new Map<string, JustRule>();
	const vars = new Map<string, string>();
	const always: Recipe[] = [];
	const includes: string[] = [];
	const modules: JustRecipes["modules"] = [];
	const aliases = new Map<string, string>();
	let first: string | undefined;
	let body: { rule: Rule; lines: string[]; line: number } | undefined;
	const close = () => {
		if (!body || body.lines.length === 0) return;
		const { rule, lines, line } = body;
		if (lines[0].trim().startsWith("#!")) {
			const indent = /^\s*/.exec(lines[0])?.[0].length ?? 0;
			rule.recipes.push({ text: lines.map((l) => l.slice(indent)).join("\n"), line, script: true });
		} else {
			const text = lines
				.map((l) => l.trim().replace(/^[@-]+/, ""))
				.join("\n")
				.replace(/\\\n/g, " ");
			rule.recipes.push({ text, line, script: false });
		}
		body = undefined;
	};
	for (const [i, line] of source.split("\n").entries()) {
		if (/^\s+\S/.test(line)) {
			body?.lines.push(line);
			continue;
		}
		if (line.trim() === "") {
			if (body && body.lines.length > 0) body.lines.push("");
			continue;
		}
		close();
		body = undefined;
		if (line.startsWith("#")) continue;
		for (const m of line.matchAll(/`([^`]+)`/g)) always.push({ text: m[1], line: i + 1, script: false });
		const other = /^import\??\s+(["'])(.*?)\1/.exec(line);
		if (other) {
			includes.push(other[2]);
			continue;
		}
		const module = /^mod\??\s+([\w-]+)(?:\s+(["'])(.*?)\2)?/.exec(line);
		if (module) {
			modules.push({ name: module[1], path: module[3] });
			continue;
		}
		const alias = /^alias\s+([\w-]+)\s*:=\s*([\w-]+)/.exec(line);
		if (alias) {
			aliases.set(alias[1], alias[2]);
			continue;
		}
		const variable = /^(?:export\s+)?([\w-]+)\s*:=\s*(.*?)\s*$/.exec(line);
		if (variable) {
			vars.set(variable[1], textOf(variable[2]));
			continue;
		}
		const head = /^@?([\w-]+)((?:\s(?:[^:"'`]|"[^"]*"|'[^']*'|`[^`]*`)*)?):(?!=)(.*)$/.exec(line);
		if (!head || /^(?:set|export|unexport)$/.test(head[1])) continue;
		const needs = [...head[3].replace(/&&/g, " ").matchAll(/\(\s*([\w-]+)(?![\w-])[^()]*\)|([\w-]+)/g)].map(
			(m) => m[1] ?? m[2],
		);
		const params = [
			...(head[2] ?? "").matchAll(/([*+]?)\$?([\w-]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s]+))?/g),
		].map((m) => ({ name: m[2], value: m[3] === undefined ? OPAQUE : textOf(m[3]), rest: m[1] !== "" }));
		const rule: JustRule = { needs, recipes: [], settings: [], params };
		rules.set(head[1], rule);
		first ??= head[1];
		body = { rule, lines: [], line: i + 2 };
	}
	close();

	const chosen: string[] = [];
	const values = new Map<string, string>();
	for (let i = 0; i < words.length; i++) {
		const name = aliases.get(words[i]) ?? words[i];
		chosen.push(name);
		for (const p of rules.get(name)?.params ?? []) {
			if (i + 1 >= words.length) break;
			if (p.rest) {
				values.set(`${name} ${p.name}`, words.slice(i + 1).join(" "));
				i = words.length;
			} else values.set(`${name} ${p.name}`, words[++i]);
		}
	}
	const { reached, missing } = reach(rules, chosen.length > 0 ? chosen : first ? [first] : []);
	const recipes = [...always];
	for (const { name, recipes: own } of reached) {
		const params = new Map(rules.get(name)?.params.map((p) => [p.name, p]));
		const fill = (text: string) =>
			fillBraces(text, (inner) => {
				const v = inner.trim();
				if (!/^[\w-]+$/.test(v)) return OPAQUE;
				const param = params.get(v);
				if (param)
					return values.get(`${name} ${v}`) ?? (param.rest && param.value === OPAQUE ? "" : param.value);
				return given.get(v) ?? vars.get(v) ?? OPAQUE;
			});
		for (const r of own) recipes.push({ ...r, text: fill(r.text) });
	}
	return { recipes, includes, modules, missing };
}

/** Fill in each `{{…}}`; `{{{{` is a plain `{{`. */
function fillBraces(text: string, fill: (inner: string) => string): string {
	let out = "";
	let close = 0;
	for (let at = 0; ; ) {
		const open = text.indexOf("{{", at);
		if (open === -1) return out + text.slice(at);
		out += text.slice(at, open);
		if (text.startsWith("{{{{", open)) {
			out += "{{";
			at = open + 4;
			continue;
		}
		if (close < open + 2) close = text.indexOf("}", open + 2);
		if (close === -1) return out + text.slice(open);
		if (text[close + 1] === "}") {
			out += fill(text.slice(open + 2, close));
			at = close + 2;
		} else {
			out += "{";
			at = open + 1;
		}
	}
}

/** The text of a `just` string; anything put together is unknown. */
function textOf(expression: string): string {
	const m = /^(?:"([^"\\]*)"|'([^']*)'|([\w./-]+))$/.exec(expression.trim());
	return m ? (m[1] ?? m[2] ?? OPAQUE) : OPAQUE;
}
