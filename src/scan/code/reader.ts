/**
 * Where parsed Python or JavaScript connects.
 *
 * Every use of a networking library has to be accounted for: a call whose target can be read is a host, a
 * use known not to connect is nothing, and anything else is unknown. Targets are worked out from literal
 * assignments, so `URL = "https://…"; get(URL)` names a host. A URL that merely sits nearby, in a comment
 * or in another argument, never stands in for the real one.
 */

import { trimEnd } from "../../linear.ts";
import { type Arg, arg } from "../../shell/argv.ts";
import { OPAQUE, readHost } from "../../sites/normalize.ts";
import type { CodeSink, SpawnOptions } from "./analyze.ts";
import { enclosing } from "./ast.ts";
import type { Call, Expr, Facts, FunctionFact } from "./model.ts";
import { BROWSER_DRIVERS, EVERYDAY, JAVASCRIPT, JS_FAMILIES, PYTHON, type Rule } from "./network.ts";
import { isReferenceUrl } from "./urls.ts";

/** What an expression refers to: a module and a path inside it, `()` marking a call. */
interface Path {
	root: string;
	rest: string;
}

const MAX_VALUES = 8;
const MAX_PATHS = 40;
/** Other ways to get at Node's `require`. */
const REQUIRE = /^(?:global\.(?:module\.|process\.mainModule\.)?require|module\.createRequire\(\))$/;
const MAX_STEPS = 40;
/** Most values a name is followed through when it should hold a list or a table. */
const MAX_FOLLOWED = 200;

export class CodeReader {
	private readonly python: boolean;
	private readonly table: Record<string, [RegExp, Rule][]>;
	private readonly binds = new Map<string, { expr: Expr; owner?: FunctionFact; wide: boolean }[]>();
	private readonly byScope = new Map<
		string,
		{ wide: Expr[]; owned: Map<FunctionFact | undefined, Expr[]> }
	>();
	private readonly lists = new Map<string, Expr[] | undefined>();
	private readonly dicts = new Map<string, Extract<Expr, { t: "dict" }>[]>();
	private readonly imports = new Map<string, Path[]>();
	private readonly stars: Path[] = [];
	private readonly paths = new Map<string, Path[]>();
	private crowded = false;
	private readonly parameters = new Map<string, Expr[] | undefined>();
	private readonly loadsEnvFile: boolean;
	private readonly base: string;
	private steps = 0;

	constructor(
		private readonly facts: Facts,
		private readonly sink: CodeSink,
		private readonly lineAt: (pos: number) => number,
		lang: "python" | "javascript",
	) {
		this.python = lang === "python";
		this.table = this.python ? PYTHON : JAVASCRIPT;
		this.base = this.python ? "builtins" : "global";
		for (const i of facts.imports) {
			const path = { root: i.root, rest: i.rest };
			if (i.root === "zx/globals") push(this.imports, "$", { root: "zx", rest: ".$" });
			if (i.local === "*") this.stars.push(path);
			else if (i.local) push(this.imports, i.local, path);
		}
		// zx runs a script with `$` in place.
		if (sink.zx) push(this.imports, "$", { root: "zx", rest: ".$" });
		for (const b of facts.binds)
			push(this.binds, b.name, {
				expr: b.expr,
				owner: enclosing(facts.functions, b.pos),
				wide: b.wide === true,
			});
		this.loadsEnvFile =
			facts.imports.some((i) => /^(?:dotenv|environs|decouple)/.test(i.root)) ||
			facts.calls.some((c) => this.python === false && isRequire(c, /^dotenv/));
	}

	read(): void {
		const { sink, facts } = this;
		for (const call of facts.calls) {
			if (sink.budget.spent()) return;
			this.dynamicImport(call);
			this.moduleFolder(call);
			const direct = this.indirect(call);
			for (const p of this.pathsOf(direct.fn)) {
				const rule = this.ruleFor(p);
				if (rule) this.apply(rule, direct, p);
			}
			this.browser(call);
		}
		for (const i of facts.imports) {
			if (/^(?:https?|data):/.test(i.root)) sink.unknown("it loads code from a URL", this.lineAt(i.pos));
			if (/^https?:/.test(i.root)) sink.target(i.root, "an import", this.lineAt(i.pos));
		}
		this.accountForUses();
		for (const f of facts.files)
			if (!sink.module(f, this.lineAt(f.pos)) && f.required)
				sink.unknown("it imports a local file that could not be read", this.lineAt(f.pos));
		for (const u of facts.urls) {
			if (isReferenceUrl(u.text)) continue;
			// Only a host that can be read counts here; a real connection is judged by its own call.
			if (readHost(u.text).kind === "host") sink.target(u.text, "a URL", this.lineAt(u.pos));
		}
	}

	/** `f.call(this, x)` and `f.apply(this, [x])` as the plain call `f(x)`. */
	private indirect(call: Call): Call {
		const { fn } = call;
		if (this.python || fn.t !== "attr") return call;
		const line = this.lineAt(call.pos);
		if (fn.name === "constructor" && fn.of.t === "attr" && fn.of.name === "constructor") {
			// `[].constructor.constructor(code)` is `Function(code)`.
			return { ...call, fn: { t: "name", name: "Function", pos: call.pos } };
		}
		if (
			fn.name === "then" &&
			this.pathsOf(fn.of).some((p) => p.rest === "" && Object.hasOwn(this.table, p.root))
		) {
			this.sink.unknown("a library is loaded and handed to a callback", line);
		}
		if (!/^(?:call|apply|bind)$/.test(fn.name) || !this.pathsOf(fn.of).some((p) => this.connects(p)))
			return call;
		if (fn.name === "call") return { ...call, fn: fn.of, args: call.args.slice(1) };
		if (fn.name === "apply")
			return {
				...call,
				fn: fn.of,
				args: (call.args[1] && this.listsOf(call.args[1])) ?? [{ t: "spread", of: { t: "opaque" } }],
			};
		this.sink.unknown("a network call is wrapped with bind", line);
		return call;
	}

	// ── names ───────────────────────────────────────────────────────────────────────────────────

	/** Everything a name may hold where it is used; undefined when nothing here binds it. */
	private valuesOf(name: string, pos: number): Expr[] | undefined {
		const { wide, owned } = this.scoped(name);
		for (
			let owner = enclosing(this.facts.functions, pos);
			;
			owner = enclosing(this.facts.functions, owner.from - 1)
		) {
			const own = [...(owned.get(owner) ?? [])];
			const param = owner?.params.find((p) => p.name === name);
			if (param && owner) own.push(...(this.argumentsFor(owner, name) ?? [{ t: "opaque" }]));
			if (own.length > 0) return [...own, ...wide];
			if (!owner) return wide.length > 0 ? wide : undefined;
		}
	}

	/** What binds a name, by the function it does so in. Built code has thousands of `e` and `t`. */
	private scoped(name: string): { wide: Expr[]; owned: Map<FunctionFact | undefined, Expr[]> } {
		let known = this.byScope.get(name);
		if (!known) {
			known = { wide: [], owned: new Map() };
			for (const b of this.binds.get(name) ?? []) {
				if (b.wide) known.wide.push(b.expr);
				else push(known.owned, b.owner, b.expr);
			}
			this.byScope.set(name, known);
		}
		return known;
	}

	/** Work out something about a name once for each function it is used in. One that needs itself adds nothing. */
	private once<T>(memo: Map<string, T>, e: Extract<Expr, { t: "name" }>, nothing: T, find: () => T): T {
		const key = `${e.name} ${enclosing(this.facts.functions, e.pos)?.from ?? -1}`;
		const known = memo.get(key);
		if (known !== undefined || memo.has(key)) return known as T;
		memo.set(key, nothing);
		const found = this.sink.budget.spent() ? nothing : find();
		memo.set(key, found);
		return found;
	}

	/** What a function's parameter is given, when every use of the function is a plain call here. */
	private argumentsFor(fn: FunctionFact, name: string): Expr[] | undefined {
		if (!fn.name || name === "self") return undefined;
		const key = `${fn.from} ${name}`;
		if (this.parameters.has(key)) return this.parameters.get(key);
		this.parameters.set(key, undefined); // a recursive call can't widen it
		const index = fn.params.findIndex((p) => p.name === name);
		const out: Expr[] = [];
		let known =
			this.facts.functions.filter((f) => f.name === fn.name).length === 1 &&
			!this.binds.get(fn.name)?.some((b) => b.expr.t !== "plain" && b.expr.t !== "opaque");
		for (const ref of this.facts.refs(new Set([fn.name]))) {
			const call = innermostCall(ref.chain);
			if (!call || call.args.some((a) => a.t === "spread") || call.named.has("**")) {
				if (ref.context !== "harmless") known = false;
				continue;
			}
			const given = call.named.get(name) ?? call.args[index] ?? fn.params[index].fallback;
			if (given) out.push(given);
		}
		const result = known && out.length > 0 ? out : undefined;
		this.parameters.set(key, result);
		return result;
	}

	/** The library paths an expression may refer to. */
	private pathsOf(e: Expr, depth = 0): Path[] {
		if (e.t !== "name") return this.unique(this.findPaths(e, depth));
		// Names are where the search fans out, so each is looked up once per scope.
		const key = `${e.name} ${enclosing(this.facts.functions, e.pos)?.from ?? -1}`;
		const known = this.paths.get(key);
		if (known) return known;
		this.paths.set(key, []); // a name defined through itself adds nothing
		const found = this.unique(this.findPaths(e, 0));
		this.paths.set(key, found);
		return found;
	}

	private unique(paths: Path[]): Path[] {
		if (paths.length < 2) return paths;
		const out = new Map(paths.map((p) => [`${p.root} ${p.rest}`, p]));
		if (out.size <= MAX_PATHS) return [...out.values()];
		if (!this.crowded && paths.some((p) => this.isLibrary(p.root))) {
			this.crowded = true;
			this.sink.unknown("the code reaches libraries through too many names to follow", 1);
		}
		return [...out.values()].slice(0, MAX_PATHS);
	}

	private findPaths(e: Expr, depth: number): Path[] {
		if (depth > 12 || this.sink.budget.spent()) return [];
		const extend = (of: Expr, suffix: string): Path[] =>
			this.pathsOf(of, depth + 1).map((p) => ({ root: p.root, rest: p.rest + suffix }));
		switch (e.t) {
			case "name": {
				const out = [...(this.imports.get(e.name) ?? [])];
				const values = this.valuesOf(e.name, e.pos);
				for (const v of (values ?? []).slice(0, MAX_VALUES))
					if (v !== e) out.push(...this.pathsOf(v, depth + 1));
				if (out.length > 0 || values) return out;
				if (e.name === "__builtins__") return [{ root: "builtins", rest: "" }];
				if (/^(?:globalThis|window|global|self)$/.test(e.name) && !this.python)
					return [{ root: "global", rest: "" }];
				if (this.facts.functions.some((f) => f.name === e.name)) return [];
				return [
					{ root: this.base, rest: `.${e.name}` },
					...this.stars.map((s) => ({ root: s.root, rest: `${s.rest}.${e.name}` })),
				];
			}
			case "attr": {
				if (e.name === "default" && !this.python) return this.pathsOf(e.of, depth + 1);
				const own = e.of.t === "name" ? this.binds.get(`${e.of.name}.${e.name}`) : undefined;
				const out = (own ?? []).flatMap((b) => this.pathsOf(b.expr, depth + 1));
				return [...out, ...extend(e.of, `.${e.name}`)];
			}
			case "index": {
				let keys = this.textsOf(e.key, depth + 1);
				// Python data is indexed all the time; only a module's own table hands out functions.
				if (
					this.python &&
					!(e.of.t === "attr" && /^(?:__dict__|modules)$/.test(e.of.name)) &&
					e.of.t !== "call"
				)
					keys = keys.map((k) => (k.includes(OPAQUE) ? "0" : k));
				return keys
					.flatMap((k) => extend(e.of, `.${k}`))
					.map((p) => {
						const loaded = p.root === "sys" ? /^\.modules\.([\w.]+)$/.exec(p.rest) : null;
						return loaded ? splitModule(loaded[1], true) : p;
					});
			}
			case "call": {
				const fn = e.fn;
				if (fn.t === "name" && (fn.name === "require" || fn.name === "import") && !this.python) {
					return this.textsOf(e.args[0], depth + 1).flatMap((m) =>
						m.includes(OPAQUE) ? [] : [splitModule(m, false)],
					);
				}
				if (fn.t === "attr" && fn.name === "wrap_socket") return [{ root: "socket", rest: ".socket()" }];
				const paths = this.pathsOf(fn, depth + 1);
				return paths.flatMap((p): Path[] => {
					const full = p.root + p.rest;
					if (full === "builtins.__import__" || full === "importlib.import_module") {
						return this.textsOf(e.args[0], depth + 1).flatMap((m) =>
							m.includes(OPAQUE) ? [] : [splitModule(m, true)],
						);
					}
					if (REQUIRE.test(full))
						return this.textsOf(e.args[0], depth + 1).flatMap((m) =>
							m.includes(OPAQUE) ? [] : [splitModule(m, false)],
						);
					if (full === "builtins.getattr")
						return this.textsOf(e.args[1], depth + 1).flatMap((n) => extend(e.args[0], `.${n}`));
					// These hand back a function that does the same thing.
					if (full === "util.promisify" || full === "functools.partial")
						return this.pathsOf(e.args[0], depth + 1);
					return [{ root: p.root, rest: `${p.rest}()` }];
				});
			}
			case "either":
				return e.items.slice(0, MAX_VALUES).flatMap((i) => this.pathsOf(i, depth + 1));
			default:
				return [];
		}
	}

	private ruleFor(p: Path): Rule | undefined {
		const rules = Object.hasOwn(this.table, p.root)
			? this.table[p.root]
			: this.python
				? undefined
				: JS_FAMILIES.find(([re]) => re.test(p.root))?.[1];
		const match = (rest: string) => rules?.find(([re]) => re.test(rest))?.[1];
		const own = match(p.rest);
		if (own) return own;
		// What a connecting call returned (`urlopen(u).read()`) was judged at that call.
		for (let i = p.rest.indexOf("()"); i !== -1; i = p.rest.indexOf("()", i + 2)) {
			const made = match(p.rest.slice(0, i));
			if (made && made.do !== "safe" && made.do !== "client") return { do: "safe" };
		}
		return undefined;
	}

	private isLibrary(root: string): boolean {
		if (EVERYDAY.has(root)) return false;
		return Object.hasOwn(this.table, root) || (!this.python && JS_FAMILIES.some(([re]) => re.test(root)));
	}

	// ── uses ────────────────────────────────────────────────────────────────────────────────────

	/** Look at every mention of a library, so one used in an unexpected way isn't missed. */
	private accountForUses(): void {
		const names = new Set<string>(
			this.python
				? ["eval", "exec", "__import__", "execfile"]
				: [
						"fetch",
						"WebSocket",
						"EventSource",
						"XMLHttpRequest",
						"eval",
						"Function",
						"globalThis",
						"Bun",
						"Deno",
					],
		);
		for (const [local, paths] of this.imports)
			if (paths.some((p) => Object.hasOwn(this.table, p.root) || this.isLibrary(p.root))) names.add(local);
		for (const [name, list] of this.binds) {
			if (this.sink.budget.spent()) return;
			if (name.includes(".")) continue;
			if (
				list.some(
					(b) =>
						/^(?:call|attr|name|either|index)$/.test(b.expr.t) &&
						this.pathsOf(b.expr).some((p) => this.isLibrary(p.root) || this.connects(p)),
				)
			)
				names.add(name);
		}
		for (const ref of this.facts.refs(names)) {
			if (this.sink.budget.spent()) return;
			// A call nobody knows is judged whatever happens to its result.
			const called = ref.chain.t === "call";
			if ((ref.context === "harmless" && !called) || this.handled(ref.chain)) continue;
			for (const p of this.pathsOf(ref.chain)) {
				const rule = this.ruleFor(p);
				const followed =
					(ref.context !== "used" && !(called && !rule)) ||
					(!called && this.followsInto(ref)) ||
					rule?.do === "safe" ||
					rule?.do === "client" ||
					rule?.do === "maybe";
				if (followed && !this.picksUnknownPart(p)) continue;
				if (!rule && !this.isLibrary(p.root)) continue;
				this.sink.unknown(`${label(p)} is used in a way that can't be followed`, this.lineAt(ref.pos));
				break;
			}
		}
	}

	/** `getattr(session, name)`: a part chosen at run time, in a library where some parts connect. */
	private picksUnknownPart(p: Path): boolean {
		if (!/^(?:\.[\w$]+\(\)|\.__dict__)?\.?\uE000/.test(p.rest) || !this.isLibrary(p.root)) return false;
		const rules = this.table[p.root];
		return !rules?.some(([pattern, rule]) => pattern.source === "^" && rule.do === "safe");
	}

	/** `f(session)` where `f` is a function here whose every call can be seen: its parameter is followed. */
	private followsInto(ref: { passedTo?: string }): boolean {
		if (!ref.passedTo) return false;
		if (/^(?:(?:util\.)?promisify|(?:functools\.)?partial)$/.test(ref.passedTo)) return true;
		const fn = this.facts.functions.find((f) => f.name === ref.passedTo);
		return fn !== undefined && fn.params.some((p) => this.argumentsFor(fn, p.name) !== undefined);
	}

	private connects(p: Path): boolean {
		const rule = this.ruleFor(p);
		return rule !== undefined && rule.do !== "safe" && rule.do !== "maybe";
	}

	/** True when the chain contains a call some rule already dealt with. */
	private handled(chain: Expr): boolean {
		for (let e = chain; ; ) {
			if (e.t === "call") {
				if (this.pathsOf(e.fn).some((p) => this.ruleFor(p) !== undefined)) return true;
				e = e.fn;
			} else if (e.t === "attr" || e.t === "index") e = e.of;
			else return false;
		}
	}

	/** `sys.path.insert(0, "lib")`. */
	private moduleFolder(call: Call): void {
		if (!this.python || call.fn.t !== "attr" || !/^(?:insert|append|extend)$/.test(call.fn.name)) return;
		if (!this.pathsOf(call.fn).some((p) => p.root === "sys" && p.rest.startsWith(".path."))) return;
		const line = this.lineAt(call.pos);
		for (const t of this.textsOf(call.args.at(-1))) {
			if (t.includes(OPAQUE) || !this.sink.importRoot(t, line))
				this.sink.unknown("it loads modules from a folder only known at run time", line);
		}
	}

	private dynamicImport(call: Call): void {
		if (this.python) return;
		const plain = call.fn.t === "name" && /^(?:require|import)$/.test(call.fn.name);
		if (!plain && !this.pathsOf(call.fn).some((p) => REQUIRE.test(p.root + p.rest))) return;
		const line = this.lineAt(call.pos);
		for (const m of this.textsOf(call.args[0])) {
			if (m.includes(OPAQUE)) this.sink.unknown("it loads a module whose name is built at run time", line);
			else if (/^(?:https?|data):/.test(m)) this.sink.unknown("it loads code from a URL", line);
			// Written out in the call, it is among the imports already.
			else if (!plain || call.args[0]?.t !== "text")
				this.sink.module({ module: m, pos: call.pos, required: false }, line);
		}
	}

	private browser(call: Call): void {
		if (call.fn.t !== "attr" || !/^(?:goto|get|navigate|open)$/.test(call.fn.name)) return;
		const driven =
			this.facts.imports.some((i) => BROWSER_DRIVERS.test(i.root)) ||
			this.facts.calls.some((c) => isRequire(c, BROWSER_DRIVERS));
		if (!driven || !call.args[0]) return;
		if (call.fn.name !== "goto" && !/driver|browser/i.test(call.fn.of.t === "name" ? call.fn.of.name : ""))
			return;
		this.target(call.args[0], "a browser", this.lineAt(call.pos));
	}

	private apply(rule: Rule, call: Call, path: Path): void {
		const { sink } = this;
		const line = this.lineAt(call.pos);
		const tool = label(path);
		const argument = (at: number, names: string[] = []): Expr | undefined => {
			for (const n of names) if (call.named.has(n)) return call.named.get(n);
			const positional = call.args[at < 0 ? call.args.length + at : at];
			if (positional?.t === "spread" || call.args.slice(0, Math.max(0, at)).some((a) => a.t === "spread"))
				return { t: "opaque" };
			return positional ?? (call.named.has("**") ? { t: "opaque" } : undefined);
		};
		switch (rule.do) {
			case "safe":
				return;
			case "unknown": {
				// `import_module("json")` names its module; the import itself is followed by path.
				if (/import|module/.test(rule.why) && this.textsOf(call.args[0]).every((t) => !t.includes(OPAQUE))) {
					for (const module of this.textsOf(call.args[0])) {
						sink.module({ module, pos: call.pos, required: false }, line);
						if (tool.endsWith("run_module"))
							sink.module({ module, member: "__main__", pos: call.pos, required: false }, line);
					}
					return;
				}
				sink.unknown(rule.why, line);
				return;
			}
			case "connect": {
				if (rule.names?.[0] === "net") {
					this.netConnect(call, tool, line);
					return;
				}
				const where = argument(rule.at, rule.names);
				if (where) this.target(where, tool, line);
				else if (rule.missing !== "ok") sink.unknown(`${tool} connects to a target that can't be read`, line);
				for (const n of ["proxies", "proxy"]) {
					const via = call.named.get(n);
					if (via) this.proxies(via, tool, line);
				}
				return;
			}
			case "connect-last": {
				const texts = call.args.filter((a) => a.t !== "plain");
				const last = texts.at(-1);
				if (texts.length > 1 && last) this.target(last, tool, line);
				else if (texts.length <= 1 && call.args.length > 1)
					sink.unknown(`${tool} connects to a target that can't be read`, line);
				return;
			}
			case "client":
			case "provider": {
				const options = rule.do === "client" && rule.at !== undefined ? argument(rule.at, []) : call.args[0];
				let found = false;
				for (const n of rule.names) {
					const v = call.named.get(n);
					if (!v || v.t === "plain") continue;
					found = true;
					if (n === "proxies" || n === "proxy") this.proxies(v, tool, line);
					else this.target(v, tool, line, rule.names);
				}
				if (!found && options && options.t !== "plain") {
					const dicts = this.dictsOf(options);
					if (dicts.length > 0 || rule.do === "client")
						found =
							this.target(options, tool, line, rule.names) || (rule.do === "client" && dicts.length === 0);
				}
				if (found) return;
				if (rule.do === "provider") sink.target(rule.host, tool, line);
				else if (rule.missing === "unknown")
					sink.unknown(`${tool} connects to a target that can't be read`, line);
				else if (rule.missing && rule.missing !== "localhost") sink.target(rule.missing, tool, line);
				return;
			}
			case "maybe": {
				const what = argument(rule.at, rule.names);
				if (!what || this.isFile(what)) return;
				for (const t of this.textsOf(what)) {
					if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) sink.target(t, tool, line);
					else if (t.startsWith(OPAQUE))
						sink.unknown(`${tool} reads a file or URL only known at run time`, line);
				}
				return;
			}
			case "shell": {
				const what = argument(rule.at, ["cmd", "command"]);
				if (what) this.shell(what, call, line);
				return;
			}
			case "spawn": {
				const what = argument(rule.at, rule.names);
				if (what) this.spawn(what, rule.list === undefined ? undefined : call.args[rule.list], call, line);
				return;
			}
			case "spawn-all":
				this.run(this.argvsOf({ t: "list", items: call.args.slice(rule.from) }), call, line);
				return;
			case "code": {
				const what = argument(rule.at);
				if (!what || what.t === "plain") return;
				for (const t of this.textsOf(what)) {
					if (t.includes(OPAQUE)) sink.unknown("it runs code built at run time", line);
					else sink.code(t, line);
				}
				return;
			}
			case "file": {
				const what = argument(rule.at);
				if (!what) return;
				for (const t of this.textsOf(what)) {
					if (t.includes(OPAQUE) || /^(?:https?|data):/.test(t))
						sink.unknown("it runs a file whose name is built at run time", line);
					else if (!sink.imports([t, `${t}.js`], line))
						sink.unknown("it runs a file that could not be read", line);
				}
			}
		}
	}

	/** True for a path rather than a URL: `Path(…) / "x.csv"`, `os.path.join(…)`, an open file. */
	private isFile(e: Expr, depth = 0): boolean {
		if (depth > 6) return false;
		const all = (list: Expr[] | undefined) =>
			list !== undefined && list.length > 0 && list.every((v) => this.isFile(v, depth + 1));
		switch (e.t) {
			case "name": {
				const values = this.valuesOf(e.name, e.pos)?.filter((v) => v.t !== "opaque" && v !== e);
				return values && values.length > 0 ? all(values) : looksLikeFile(e);
			}
			case "either":
			case "list":
				return all(e.items);
			case "call":
				if (
					e.fn.t === "name" &&
					/^(?:Path|PurePath|open|sorted|list|glob|BytesIO|StringIO|reversed)$/.test(e.fn.name)
				)
					return e.fn.name !== "sorted" && e.fn.name !== "list" ? true : all(e.args.slice(0, 1));
				if (
					this.pathsOf(e.fn).some((p) =>
						/^(?:os\.path\.|os\.listdir|glob\.|io\.|tempfile\.)/.test(p.root + p.rest),
					)
				)
					return true;
				return e.fn.t === "attr" && (this.isFile(e.fn.of, depth + 1) || looksLikeFile(e));
			case "attr":
			case "index":
				return this.isFile(e.of, depth + 1) || looksLikeFile(e);
			case "text":
				return e.parts.length > 0 && typeof e.parts[0] !== "string" && this.isFile(e.parts[0], depth + 1);
			default:
				return false;
		}
	}

	/** `net.connect(port, host)`, `net.connect({host, port})`, `net.connect("/path.sock")`. */
	private netConnect(call: Call, tool: string, line: number): void {
		const [first, second] = call.args;
		if (!first) return;
		if (this.dictsOf(first).length > 0) this.target(first, tool, line);
		else if (second && second.t !== "plain" && !(second.t === "opaque")) this.target(second, tool, line);
		else if (second?.t === "opaque")
			this.sink.unknown(`${tool} connects to a target that can't be read`, line);
		else
			for (const t of first.t === "plain" ? [] : this.textsOf(first))
				if (!t.startsWith("/")) this.target(first, tool, line);
	}

	private proxies(e: Expr, tool: string, line: number): void {
		const dicts = this.dictsOf(e);
		if (dicts.length === 0) this.target(e, tool, line);
		for (const d of dicts)
			for (const entry of d.entries) if (entry.value.t !== "plain") this.target(entry.value, tool, line);
	}

	/** Report where an address expression points. False when it names nothing. */
	private target(e: Expr, tool: string, line: number, names: readonly string[] = []): boolean {
		const { sink } = this;
		if (e.t === "plain") return false;
		const dicts = this.dictsOf(e);
		if (dicts.length > 0) {
			let found = false;
			for (const d of dicts) found = this.fromOptions(d, e, tool, line, names) || found;
			return found;
		}
		// `(host, port)`.
		const list = e.t === "name" ? this.valuesOf(e.name, e.pos)?.find((v) => v.t === "list") : e;
		if (list?.t === "list") return list.items[0] ? this.target(list.items[0], tool, line) : false;
		if (e.t === "call") {
			// `Request(url)`, `new URL(url)`, `Request({…})`.
			const wrapped = this.pathsOf(e.fn).some((p) => /\.(?:Request|request\.Request)$/.test(p.rest));
			if (wrapped && e.args[0]) return this.target(e.named.get("url") ?? e.args[0], tool, line);
		}
		let named = false;
		for (const t of this.textsOf(e)) {
			// A relative URL goes to the address the client was made with.
			if (/^(?:\.{0,2}\/(?!\/)|\?|#|$)/.test(t)) continue;
			named = true;
			sink.target(t, tool, line);
		}
		return named;
	}

	private fromOptions(
		d: Extract<Expr, { t: "dict" }>,
		source: Expr,
		tool: string,
		line: number,
		names: readonly string[],
	): boolean {
		let found = false;
		let hidden = false;
		const keys = new Set([
			"url",
			"uri",
			"href",
			"host",
			"hostname",
			"baseURL",
			"baseUrl",
			"base_url",
			"prefixUrl",
			"origin",
			"connectionString",
			"servername",
			"proxy",
			...names,
		]);
		for (const { key, value } of d.entries) {
			if (!key) {
				const inner = this.dictsOf(value);
				if (inner.length === 0) hidden = true;
				for (const i of inner) found = this.fromOptions(i, value, tool, line, names) || found;
				continue;
			}
			const k = this.textsOf(key);
			if (k.some((t) => t.includes(OPAQUE))) hidden = true;
			if (k.some((t) => t === "socketPath")) found = true;
			if (k.some((t) => keys.has(t)) && value.t !== "plain") found = this.target(value, tool, line) || found;
			// Nested, as in knex's `{connection: {host}}`.
			if (k.includes("connection")) found = this.target(value, tool, line, names) || found;
		}
		if (source.t === "name")
			for (const k of keys)
				for (const b of this.binds.get(`${source.name}.${k}`) ?? [])
					found = this.target(b.expr, tool, line) || found;
		if (!found && hidden) {
			this.sink.unknown(`${tool} connects to a target that can't be read`, line);
			return true;
		}
		return found;
	}

	private dictsOf(e: Expr, depth = 0): Extract<Expr, { t: "dict" }>[] {
		if (e.t === "dict") return [e];
		if (depth > 6) return [];
		if (e.t === "name")
			return this.once(this.dicts, e, [], () =>
				(this.valuesOf(e.name, e.pos) ?? [])
					.slice(0, MAX_FOLLOWED)
					.flatMap((v) => this.dictsOf(v, depth + 1)),
			);
		if (e.t === "either") return e.items.flatMap((v) => this.dictsOf(v, depth + 1));
		if (e.t === "call" && e.fn.t === "name" && e.fn.name === "dict" && e.named.size > 0)
			return [
				{ t: "dict", entries: [...e.named].map(([k, value]) => ({ key: { t: "text", parts: [k] }, value })) },
			];
		return [];
	}

	// ── commands ────────────────────────────────────────────────────────────────────────────────

	private optionsOf(call: Call): SpawnOptions {
		const entries = call.args
			.slice(1)
			.flatMap((a) => this.dictsOf(a))
			.flatMap((d) => d.entries);
		const option = (name: string) =>
			call.named.get(name) ?? entries.find((x) => x.key?.t === "text" && x.key.parts[0] === name)?.value;
		const env: SpawnOptions["env"] = [];
		const given = option("env");
		for (const { key, value } of given ? this.dictsOf(given).flatMap((d) => d.entries) : []) {
			if (key)
				for (const name of this.textsOf(key))
					for (const v of this.textsOf(value)) env.push({ name, value: v });
		}
		// `os.environ["X"] = …` holds for everything started afterwards.
		for (const [bound, list] of this.binds) {
			const name = /^(?:os\.environ|process\.env)\.(\w+)$/.exec(bound)?.[1];
			if (name) for (const b of list) for (const v of this.textsOf(b.expr)) env.push({ name, value: v });
		}
		const where = option("cwd");
		if (!where || where.t === "plain") return { env };
		const texts = this.textsOf(where);
		return { env, cwd: texts.length === 1 ? texts[0] : OPAQUE };
	}

	private shell(e: Expr, call: Call, line: number): void {
		const tagged = call.named.has("`");
		for (const t of this.textsOf(e)) {
			if (t.trim() === OPAQUE) this.sink.unknown("it runs a command built at run time", line);
			else this.sink.shell(tagged ? t.replace(/\\\$/g, "$") : t, line, this.optionsOf(call));
		}
	}

	private spawn(program: Expr, list: Expr | undefined, call: Call, line: number): void {
		if (list && list.t !== "opaque" && this.dictsOf(list).length > 0 && this.listsOf(list) === undefined) {
			// `spawn("cmd", {shell: true})`, or Deno's `{args: […]}`.
			const args = this.dictsOf(list)
				.flatMap((d) => d.entries)
				.find((x) => x.key?.t === "text" && x.key.parts[0] === "args")?.value;
			if (args) this.spawn(program, args, call, line);
			else this.shell(program, call, line);
			return;
		}
		if (list) {
			const rest = this.listsOf(list);
			const items = rest ?? [{ t: "spread", of: { t: "opaque" } } as Expr];
			// With `shell: true` the words are joined into shell text, which reads the same way here.
			this.run(this.argvsOf({ t: "list", items: [program, ...items] }), call, line);
			return;
		}
		const items = this.listsOf(program);
		if (items) this.run(this.argvsOf({ t: "list", items }), call, line);
		else this.shell(program, call, line);
	}

	private run(argvs: Arg[][], call: Call, line: number): void {
		for (const argv of argvs) {
			if (argv.length === 0) continue;
			if (argv[0].text === OPAQUE) this.sink.unknown("it runs a command built at run time", line);
			else this.sink.argv(argv, line, this.optionsOf(call));
		}
	}

	/** The items of a list, following names, `+`, spreads and later appends; undefined for anything else. */
	private listsOf(e: Expr, depth = 0): Expr[] | undefined {
		if (depth > 8) return undefined;
		switch (e.t) {
			case "list":
				return e.items.flatMap((i) => (i.t === "spread" ? (this.listsOf(i.of, depth + 1) ?? [i]) : [i]));
			case "name":
				return this.once(this.lists, e, undefined, () => this.namedList(e, depth));
			case "sum": {
				const left = this.listsOf(e.left, depth + 1);
				const right = this.listsOf(e.right, depth + 1);
				if (!left && !right) return undefined;
				const rest: Expr[] = [{ t: "spread", of: { t: "opaque" } }];
				return [...(left ?? rest), ...(right ?? rest)];
			}
			case "call":
				if (e.fn.t === "name" && (e.fn.name === "list" || e.fn.name === "tuple") && e.args[0])
					return this.listsOf(e.args[0], depth + 1);
				if (
					e.fn.t === "attr" &&
					e.fn.name === "split" &&
					(e.args.length === 0 || (e.args[0].t === "text" && e.args[0].parts[0] === " "))
				)
					return this.wordsOf(e.fn.of);
				if (e.fn.t === "attr" && e.fn.of.t === "name" && e.fn.of.name === "shlex" && e.args[0])
					return this.wordsOf(e.args[0]);
				if (
					e.fn.t === "attr" &&
					(e.fn.name === "concat" || e.fn.name === "filter" || e.fn.name === "copy" || e.fn.name === "slice")
				)
					return this.listsOf(e.fn.of, depth + 1);
				return undefined;
			default:
				return undefined;
		}
	}

	private namedList(e: Extract<Expr, { t: "name" }>, depth: number): Expr[] | undefined {
		const values = this.valuesOf(e.name, e.pos);
		if (!values || values.length > MAX_FOLLOWED) return undefined;
		const lists = values.map((v) => this.listsOf(v, depth + 1));
		if (lists.length === 0 || lists.some((l) => l === undefined)) return undefined;
		const longest = (lists as Expr[][]).reduce((a, b) => (b.length > a.length ? b : a));
		if (lists.length > 1 && new Set((lists as Expr[][]).map((l) => JSON.stringify(l[0]))).size > 1)
			return undefined;
		const grown = this.facts.grows
			.filter((g) => g.name === e.name)
			.flatMap((g) => this.listsOf(g.items, depth + 1) ?? [{ t: "spread", of: { t: "opaque" } } as Expr]);
		return [...longest, ...grown];
	}

	private wordsOf(e: Expr): Expr[] | undefined {
		const texts = this.textsOf(e);
		if (texts.length !== 1) return undefined;
		return texts[0]
			.split(/\s+/)
			.filter((w) => w !== "")
			.map((w) => ({ t: "text", parts: [w.replace(/^(["'])(.*)\1$/, "$2")] }));
	}

	private argvsOf(e: Expr): Arg[][] {
		let out: Arg[][] = [[]];
		for (const item of this.listsOf(e) ?? []) {
			let words: Arg[] =
				item.t === "spread"
					? [arg(OPAQUE)]
					: item.t === "plain"
						? [arg(item.text)]
						: this.textsOf(item).map(arg);
			if (out.length * words.length > MAX_VALUES) words = [arg(OPAQUE)];
			out = out.flatMap((o) => words.map((w) => [...o, w]));
		}
		return out;
	}

	// ── text ────────────────────────────────────────────────────────────────────────────────────

	/** Every string an expression may be, with {@link OPAQUE} for the pieces that can't be told. */
	private textsOf(e: Expr | undefined, depth = 0): string[] {
		if (!e) return [OPAQUE];
		if (depth === 0) this.steps = 0;
		const values = this.strings(e, depth);
		return values.length === 0 ? [OPAQUE] : values;
	}

	/** Like {@link textsOf}, but empty for an environment variable nothing sets. */
	private strings(e: Expr, depth: number): string[] {
		if (depth > MAX_STEPS || this.steps++ > 2000 || this.sink.budget.spent()) return [OPAQUE];
		const next = (x: Expr) => this.textsOf(x, depth + 1);
		switch (e.t) {
			case "text":
				return combine(e.parts.map((p) => (typeof p === "string" ? [p] : next(p))));
			case "sum":
				return combine([next(e.left), next(e.right)]);
			case "plain":
				return [/^[\d.]+$/.test(e.text) ? e.text : OPAQUE];
			case "either":
				return limited(e.items.flatMap((i) => this.strings(i, depth + 1)));
			case "name": {
				if (e.name === "__file__" || e.name === "__filename") return [this.sink.script ?? OPAQUE];
				if (e.name === "__dirname") return [this.sink.script?.replace(/\/[^/]*$/, "") ?? OPAQUE];
				const values = this.valuesOf(e.name, e.pos);
				if (!values) return [OPAQUE];
				return limited(values.flatMap((v) => (v === e ? [OPAQUE] : this.strings(v, depth + 1))));
			}
			case "attr":
			case "index":
				return this.member(e, depth);
			case "call":
				return this.result(e, depth);
			default:
				return [OPAQUE];
		}
	}

	private member(e: Extract<Expr, { t: "attr" | "index" }>, depth: number): string[] {
		const key = e.t === "attr" ? e.name : undefined;
		for (const p of this.pathsOf(e, 6)) {
			const env = /^(?:builtins|global|os|process)(?:\.process)?\.(?:environ|env)\.([A-Za-z_]\w*)$/.exec(
				p.root + p.rest,
			);
			if (env) return this.environment(env[1]);
			if (`${p.root}${p.rest}` === "sys.executable") return ["python3"];
			if (/^(?:global\.)?process\.execPath$/.test(p.root + p.rest)) return ["node"];
			const argv = /^(?:sys|global\.process|process)\.argv\.(\d+)$/.exec(p.root + p.rest);
			if (argv) {
				const given = this.sink.args[Number(argv[1]) - (this.python ? 1 : 2)];
				return [given ?? ""]; // not given, so not an address either
			}
			if (/^(?:global\.)?import\.meta\.dirname$/.test(p.root + p.rest))
				return [this.sink.script?.replace(/\/[^/]*$/, "") ?? OPAQUE];
		}
		const out: string[] = [];
		if (e.of.t === "name" && key)
			for (const b of this.binds.get(`${e.of.name}.${key}`) ?? [])
				out.push(...this.strings(b.expr, depth + 1));
		if (e.t === "attr" && key === "parent")
			return this.textsOf(e.of, depth + 1).map((t) =>
				t.includes("/") ? t.replace(/\/[^/]*$/, "") || "/" : ".",
			);
		if (e.t === "index" && e.of.t === "attr" && e.of.name === "parents" && e.key.t === "plain") {
			const up = Number(e.key.text) + 1;
			return this.textsOf(e.of.of, depth + 1).map((t) =>
				t.includes(OPAQUE) ? OPAQUE : t.split("/").slice(0, -up).join("/") || "/",
			);
		}
		if (e.t === "attr" && (key === "href" || key === "origin")) return this.textsOf(e.of, depth + 1);
		const wanted = e.t === "index" ? this.textsOf(e.key, depth + 1) : [e.name];
		const any = wanted.some((w) => w.includes(OPAQUE));
		// Set on its own: `cfg.url = …`, `cfg["url"] = …`.
		if (e.of.t === "name")
			for (const w of wanted)
				for (const b of this.binds.get(`${e.of.name}.${w}`) ?? [])
					out.push(...this.strings(b.expr, depth + 1));
		for (const d of this.dictsOf(e.of)) {
			for (const { key: k, value } of d.entries) {
				if (!k) out.push(OPAQUE);
				else if (any || this.textsOf(k, depth + 1).some((t) => wanted.includes(t)))
					out.push(...this.strings(value, depth + 1));
			}
		}
		const items = e.t === "index" ? this.listsOf(e.of) : undefined;
		if (items) {
			const at = wanted.length === 1 && /^\d+$/.test(wanted[0]) ? Number(wanted[0]) : undefined;
			for (const i of at !== undefined && items[at] ? [items[at]] : items)
				out.push(...(i.t === "spread" ? [OPAQUE] : this.strings(i, depth + 1)));
		}
		return out.length === 0 ? [OPAQUE] : limited(out);
	}

	private environment(name: string): string[] {
		const set = this.sink.variable(name);
		if (set) return set;
		return this.loadsEnvFile ? [OPAQUE] : [];
	}

	/** What the handful of plain text functions return. */
	private result(e: Call, depth: number): string[] {
		const next = (x: Expr | undefined) => this.textsOf(x, depth + 1);
		const { fn } = e;
		if (fn.t === "name") {
			if (/^(?:str|String|Path|PurePath|encodeURI|fspath)$/.test(fn.name)) return next(e.args[0]);
			if (fn.name === "URL")
				return this.join(next(e.args[1] ?? e.args[0]), e.args[1] ? next(e.args[0]) : undefined);
			if (/^(?:int|len|Number|parseInt|encodeURIComponent)$/.test(fn.name)) return [OPAQUE];
		}
		for (const p of this.pathsOf(fn, 6)) {
			const full = p.root + p.rest;
			if (full === "os.getenv" || full === "os.environ.get") {
				const names = next(e.args[0]);
				const out = names.flatMap((n) => (n.includes(OPAQUE) ? [OPAQUE] : this.environment(n)));
				return e.args[1] && e.args[1].t !== "plain" ? limited([...out, ...next(e.args[1])]) : out;
			}
			if (/^(?:os\.path\.join|path\.(?:posix\.)?(?:join|resolve))$/.test(full))
				return combine(e.args.flatMap((a, i) => (i === 0 ? [next(a)] : [["/"], next(a)])));
			if (
				/^(?:os\.path\.(?:abspath|realpath|normpath|expanduser)|path\.normalize|url\.fileURLToPath)$/.test(
					full,
				)
			)
				return next(e.args[0]);
			if (/^(?:os\.path|path)\.dirname$/.test(full))
				return next(e.args[0]).map((t) => t.replace(/\/[^/]*$/, ""));
			if (full === "urllib.parse.urljoin") return this.join(next(e.args[0]), next(e.args[1]));
			if (full === "shutil.which") return next(e.args[0]);
			if (full === "shlex.quote") return next(e.args[0]);
			if (full === "shlex.join" || full === "subprocess.list2cmdline") {
				return this.argvsOf(e.args[0]).map((argv) => argv.map((a) => a.text).join(" "));
			}
		}
		if (fn.t !== "attr") return [OPAQUE];
		switch (fn.name) {
			case "format": {
				const args = [...e.args];
				return combine(
					next(fn.of)
						.slice(0, 1)
						.flatMap((template) => {
							const bits = template.split(/(\{[^{}]*\})/);
							return bits.map((b) => {
								const hole = /^\{(\w*)(?:[^\w}][^}]*)?\}$/.exec(b);
								if (!hole) return [b];
								const by =
									hole[1] === ""
										? args.shift()
										: /^\d+$/.test(hole[1])
											? e.args[Number(hole[1])]
											: e.named.get(hole[1]);
								return next(by);
							});
						}),
				);
			}
			case "join": {
				const list = this.python ? e.args[0] : fn.of;
				const items = list ? this.listsOf(list) : undefined;
				if (!items) return [OPAQUE];
				const glue = this.python ? next(fn.of) : e.args[0] ? next(e.args[0]) : [","];
				return combine(
					items.flatMap((i, n) => [...(n > 0 ? [glue] : []), i.t === "spread" ? [OPAQUE] : next(i)]),
				);
			}
			case "concat":
				return combine([next(fn.of), ...e.args.map(next)]);
			case "strip":
			case "trim":
			case "toString":
			case "toLowerCase":
			case "lower":
			case "as_posix":
			case "resolve":
			case "absolute":
			case "encode":
				return next(fn.of);
			case "rstrip":
				return e.args[0]?.t === "text" && e.args[0].parts[0] === "/"
					? next(fn.of).map((t) => trimEnd(t, "/"))
					: [OPAQUE];
			case "get":
				return this.member({ t: "index", of: fn.of, key: e.args[0] ?? { t: "opaque" } }, depth);
			default:
				return [OPAQUE];
		}
	}

	/** `urljoin(base, path)`: the path wins when it is a URL itself. */
	private join(bases: string[], paths: string[] | undefined): string[] {
		if (!paths) return bases;
		return limited(
			paths.flatMap((p) =>
				/^[a-z][a-z0-9+.-]*:|^\/\//i.test(p) || p.startsWith(OPAQUE)
					? [p]
					: bases.map((b) => (/^[^/]*\/\/[^/]+/.exec(b)?.[0] ?? b) + (p.startsWith("/") ? p : `/${p}`)),
			),
		);
	}
}

function push<K, T>(map: Map<K, T[]>, key: K, value: T): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

function isRequire(c: Call, module: RegExp): boolean {
	const spec = c.args[0];
	return (
		c.fn.t === "name" &&
		/^(?:require|import)$/.test(c.fn.name) &&
		spec?.t === "text" &&
		typeof spec.parts[0] === "string" &&
		module.test(spec.parts[0])
	);
}

/** The first call in a chain that starts with a plain function name: `f(x).y` gives `f(x)`. */
function innermostCall(chain: Expr): Call | undefined {
	let found: Call | undefined;
	for (let e = chain; ; ) {
		if (e.t === "call") {
			found = e.fn.t === "name" ? e : undefined;
			e = e.fn;
		} else if (e.t === "attr" || e.t === "index") e = e.of;
		else return found;
	}
}

function splitModule(spec: string, python: boolean): Path {
	if (python) {
		const root = spec.split(".")[0];
		return { root, rest: spec.slice(root.length) };
	}
	const plain = spec.replace(/^node:/, "");
	const own = /^(dns|fs|timers|stream|readline|util)\/(\w+)$/.exec(plain);
	return own ? { root: own[1], rest: `.${own[2]}` } : { root: plain, rest: "" };
}

const label = (p: Path): string =>
	(p.root === "builtins" || p.root === "global" ? p.rest.slice(1) : p.root + p.rest)
		.replace(/\uE000/g, "…")
		.slice(0, 60);

/** A name such as `path` or `csv_file`, for functions that take a file or a URL. */
function looksLikeFile(e: Expr): boolean {
	const name =
		e.t === "name" || e.t === "attr"
			? e.name
			: e.t === "index" && e.key.t === "text" && typeof e.key.parts[0] === "string"
				? e.key.parts[0]
				: e.t === "call" && e.fn.t === "attr"
					? e.fn.name
					: "";
	return /path|file|dir|csv|json|xlsx?|parquet|name|fn|fp|buf|input|src|source|io|join|glob/i.test(name);
}

function limited(values: string[]): string[] {
	const unique = [...new Set(values)];
	return unique.length > MAX_VALUES ? [...unique.slice(0, MAX_VALUES - 1), OPAQUE] : unique;
}

/** Every way to join one value from each list. */
function combine(lists: string[][]): string[] {
	let out = [""];
	for (const values of lists) {
		if (out.length * values.length > MAX_VALUES) out = out.map((o) => o + OPAQUE);
		else out = out.flatMap((o) => values.map((v) => o + v));
		if (out[0].length > 20_000) return [OPAQUE];
	}
	return out;
}
