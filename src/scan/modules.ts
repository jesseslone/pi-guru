/**
 * Which file of the project a bare JavaScript import means (slice 40): `@/lib/a` through the paths of a
 * tsconfig, `@acme/db` in another package of the workspace, `#db` through package.json, an import map.
 * What can't be found and is not an installed package either is `missing`, so the judge is told of it.
 */

import { isBuiltin } from "node:module";
import { joinPath } from "../shell/argv.ts";

export interface Disk {
	exists(path: string): boolean;
	/** A settings file's text. It decides what runs, so it counts as looked into. */
	text(path: string): string | undefined;
	list(dir: string): string[];
}

export type Found =
	| { kind: "files"; paths: string[] }
	/** Installed, built in, or nothing that says it is from here. */
	| { kind: "elsewhere" }
	| { kind: "missing" };

type Json = Record<string, unknown>;

const ELSEWHERE: Found = { kind: "elsewhere" };
/** How the common tools spell "from the top of this project"; no package can be called this. */
const ALIAS = /^(?:[@~]\/|[#$~]|src\/|\.)/;
const MAX_FOLDERS = 300;

const folderOf = (path: string): string => path.replace(/\/[^/]*$/, "") || "/";
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** The files one path may mean, in the order Node and the TypeScript runners try them. */
export function scriptFiles(path: string): string[] {
	const bare = path.replace(/\.[cm]?jsx?$/, "");
	return [
		path,
		...[
			".js",
			".mjs",
			".cjs",
			".ts",
			".tsx",
			".mts",
			".cts",
			".jsx",
			".json",
			"/index.js",
			"/index.ts",
			"/index.tsx",
			"/index.mjs",
			"/index.cjs",
		].map((e) => path + e),
		...[".ts", ".tsx", ".mts", ".cts"].map((e) => bare + e),
	];
}

/** JSON as settings files have it: with comments and commas too many. */
export function looseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		// Read again without them.
	}
	const out: string[] = [];
	for (let i = 0; i < text.length; ) {
		const c = text[i];
		if (c === '"') {
			let end = i + 1;
			while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			out.push(text.slice(i, end + 1));
			i = end + 1;
		} else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
			const end = text[i + 1] === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2);
			i = end === -1 ? text.length : text[i + 1] === "/" ? end : end + 2;
		} else {
			if (c === "}" || c === "]") {
				let last = out.length - 1;
				while (last >= 0 && /^\s$/.test(out[last])) last--;
				if (out[last] === ",") out[last] = "";
			}
			out.push(c);
			i++;
		}
	}
	try {
		return JSON.parse(out.join(""));
	} catch {
		return undefined;
	}
}

/** Every path a `package.json` target names, whatever its conditions. */
function leaves(target: unknown, depth = 0): string[] {
	if (typeof target === "string") return [target];
	if (depth > 6 || typeof target !== "object" || target === null) return [];
	return Object.values(target).flatMap((t) => leaves(t, depth + 1));
}

/** What `*` stands for when `spec` fits a pattern with one in it, or "" when it is the pattern. */
function starOf(spec: string, pattern: string): string | undefined {
	const at = pattern.indexOf("*");
	if (at === -1) return spec === pattern ? "" : undefined;
	const after = pattern.slice(at + 1);
	return spec.length >= pattern.length - 1 && spec.startsWith(pattern.slice(0, at)) && spec.endsWith(after)
		? spec.slice(at, spec.length - after.length)
		: undefined;
}

interface Alias {
	base: string;
	pattern: string;
	targets: string[];
}

export class Modules {
	private readonly json = new Map<string, Json | undefined>();
	private readonly aliases = new Map<string, Alias[]>();
	private readonly packages = new Map<string, Map<string, string>>();
	private folders = 0;

	constructor(private readonly disk: Disk) {}

	/** What `spec` means in the file `from`. */
	resolve(spec: string, from: string, depth = 0): Found {
		if (depth > 4 || spec === "" || isBuiltin(spec) || /^(?:node|bun|npm|jsr|https?|data):/.test(spec))
			return ELSEWHERE;
		const near = folderOf(from);
		if (/^\.{0,2}\/|^\.\.?$/.test(spec)) {
			const path = spec.startsWith("/") ? spec : joinPath(near, spec);
			return this.files([path]) ?? { kind: "missing" };
		}
		const above = this.above(near);
		const mapped = this.mapped(spec, above) ?? this.aliased(spec, above) ?? undefined;
		if (mapped) return mapped;
		if (spec.startsWith("#")) return this.internal(spec, above, from, depth) ?? { kind: "missing" };

		const name = /^(?:@[^/]+\/)?[^/]+/.exec(spec)?.[0] ?? spec;
		const rest = spec.slice(name.length + 1);
		const dir = this.workspace(name, above);
		if (dir) return this.entry(dir, rest) ?? { kind: "missing" };
		let known = false;
		for (const at of above) {
			const pkg = this.read(joinPath(at, "package.json"));
			known ||= pkg !== undefined;
			if (this.disk.exists(joinPath(at, `node_modules/${name}/package.json`))) return ELSEWHERE;
			for (const kind of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
				const list = pkg?.[kind];
				const version = isObject(list) && Object.hasOwn(list, name) ? list[name] : undefined;
				if (version === undefined) continue;
				const local = /^(?:file|link|portal):(.*)$/.exec(String(version));
				if (local) return this.entry(joinPath(at, local[1]), rest) ?? { kind: "missing" };
				return /^workspace:/.test(String(version)) ? { kind: "missing" } : ELSEWHERE;
			}
		}
		const top = spec.split("/", 1)[0];
		const here = above.some((d) => this.disk.list(d).some((n) => n === top || n.startsWith(`${top}.`)));
		return known || here || ALIAS.test(spec) ? { kind: "missing" } : ELSEWHERE;
	}

	/** The folders from this one up. */
	private above(dir: string): string[] {
		const out: string[] = [];
		for (let d = dir; ; d = folderOf(d)) {
			out.push(d);
			if (d === "/" || out.length > 40) return out;
		}
	}

	private read(path: string): Json | undefined {
		if (this.json.has(path)) return this.json.get(path);
		const text = this.disk.exists(path) ? this.disk.text(path) : undefined;
		const json = text === undefined ? undefined : looseJson(text);
		const out = isObject(json) ? json : undefined;
		this.json.set(path, out);
		return out;
	}

	/** The first of these that is there, as a script or a folder with an entry of its own. */
	private files(paths: string[]): Found | undefined {
		const found = paths.flatMap((p) => {
			const file = scriptFiles(p).find((f) => this.disk.exists(f));
			if (file) return [file];
			const pkg = this.read(joinPath(p, "package.json"));
			const main = pkg && [pkg.main, pkg.module].filter((m): m is string => typeof m === "string");
			return (main ?? []).flatMap((m) => scriptFiles(joinPath(p, m)).find((f) => this.disk.exists(f)) ?? []);
		});
		return found.length > 0 ? { kind: "files", paths: [...new Set(found)] } : undefined;
	}

	// ── tsconfig ────────────────────────────────────────────────────────────────────────────────

	private aliased(spec: string, above: string[]): Found | undefined {
		const config = above
			.flatMap((d) => [joinPath(d, "tsconfig.json"), joinPath(d, "jsconfig.json")])
			.find((p) => this.disk.exists(p));
		if (!config) return undefined;
		let list = this.aliases.get(config);
		if (!list) {
			list = this.tsconfig(config, new Set());
			this.aliases.set(config, list);
		}
		const hits = list.flatMap((a) => {
			const star = starOf(spec, a.pattern);
			return star === undefined ? [] : [{ a, star }];
		});
		const found = this.files(
			hits.flatMap(({ a, star }) =>
				a.targets.map((t) =>
					joinPath(
						a.base,
						t.replace("*", () => star),
					),
				),
			),
		);
		if (found) return found;
		// `paths: {"*": …}` and `baseUrl` stand for everything, installed packages too.
		return hits.some(({ a }) => a.pattern !== "*") ? { kind: "missing" } : undefined;
	}

	private tsconfig(path: string, seen: Set<string>): Alias[] {
		if (seen.has(path) || seen.size > 30) return [];
		seen.add(path);
		const json = this.read(path);
		if (!json) return [];
		const dir = folderOf(path);
		const out: Alias[] = [];
		const options = isObject(json.compilerOptions) ? json.compilerOptions : {};
		const base = typeof options.baseUrl === "string" ? joinPath(dir, options.baseUrl) : undefined;
		for (const [pattern, targets] of Object.entries(isObject(options.paths) ? options.paths : {}))
			if (Array.isArray(targets))
				out.push({ base: base ?? dir, pattern, targets: targets.filter((t) => typeof t === "string") });
		if (base) out.push({ base, pattern: "*", targets: ["*"] });
		const next = [json.extends].flat().filter((e): e is string => typeof e === "string" && /^[./]/.test(e));
		for (const e of next) {
			const at = joinPath(dir, e);
			const file = [at, `${at}.json`, `${at}/tsconfig.json`].find((p) => this.disk.exists(p));
			if (file) out.push(...this.tsconfig(file, seen));
		}
		for (const r of Array.isArray(json.references) ? json.references : []) {
			if (!isObject(r) || typeof r.path !== "string") continue;
			const at = joinPath(dir, r.path);
			const file = [at, `${at}/tsconfig.json`].find((p) => this.disk.exists(p));
			if (file) out.push(...this.tsconfig(file, seen));
		}
		return out;
	}

	// ── package.json and import maps ────────────────────────────────────────────────────────────

	/** Deno's `imports`: a whole name, or a beginning that ends in a slash. */
	private mapped(spec: string, above: string[]): Found | undefined {
		for (const at of above)
			for (const n of ["deno.json", "deno.jsonc", "import_map.json"]) {
				const json = this.read(joinPath(at, n));
				const map = isObject(json?.imports) ? json.imports : {};
				for (const [key, target] of Object.entries(map)) {
					if (typeof target !== "string" || !(spec === key || (key.endsWith("/") && spec.startsWith(key))))
						continue;
					if (!/^\.{0,2}\//.test(target)) return ELSEWHERE;
					return this.files([joinPath(at, target + spec.slice(key.length))]) ?? { kind: "missing" };
				}
			}
		return undefined;
	}

	/** `#db`, from the nearest package.json. */
	private internal(spec: string, above: string[], from: string, depth: number): Found | undefined {
		const at = above.find((d) => this.read(joinPath(d, "package.json")) !== undefined);
		const map = at && this.read(joinPath(at, "package.json"))?.imports;
		if (!at || !isObject(map)) return undefined;
		const found: string[] = [];
		let elsewhere = false;
		for (const [key, target] of Object.entries(map)) {
			const star = starOf(spec, key);
			if (star === undefined) continue;
			for (const t of leaves(target).map((l) => l.replaceAll("*", () => star))) {
				const r = t.startsWith(".") ? this.files([joinPath(at, t)]) : this.resolve(t, from, depth + 1);
				if (r?.kind === "files") found.push(...r.paths);
				else if (r?.kind === "elsewhere") elsewhere = true;
			}
		}
		if (found.length > 0) return { kind: "files", paths: [...new Set(found)] };
		return elsewhere ? ELSEWHERE : undefined;
	}

	/** The folder of a package of this workspace. */
	private workspace(name: string, above: string[]): string | undefined {
		for (const at of above) {
			let known = this.packages.get(at);
			if (!known) {
				known = this.members(at);
				this.packages.set(at, known);
			}
			const dir = known.get(name);
			if (dir) return dir;
		}
		return undefined;
	}

	private members(at: string): Map<string, string> {
		const out = new Map<string, string>();
		const own = this.read(joinPath(at, "package.json"));
		const add = (dir: string): void => {
			const name = this.read(joinPath(dir, "package.json"))?.name;
			if (typeof name === "string" && !out.has(name)) out.set(name, dir);
		};
		add(at);
		const lists = [own?.workspaces, isObject(own?.workspaces) ? own.workspaces.packages : undefined];
		lists.push(this.read(joinPath(at, "lerna.json"))?.packages);
		const yaml = joinPath(at, "pnpm-workspace.yaml");
		const text = this.disk.exists(yaml) ? this.disk.text(yaml) : undefined;
		if (text) {
			const from = text.split("\n");
			const start = from.findIndex((l) => /^packages:/.test(l));
			const items: string[] = [];
			for (const l of start === -1 ? [] : from.slice(start + 1)) {
				const item = /^\s*-\s*["']?([^"'#\s]+)/.exec(l);
				if (item) items.push(item[1]);
				else if (/^\S/.test(l) && !l.startsWith("#")) break;
			}
			const inline = /^packages:\s*\[([^\]\n]*)\]/m.exec(text);
			if (inline) items.push(...inline[1].split(",").map((i) => i.replace(/["'\s]/g, "")));
			lists.push(items);
		}
		for (const list of lists)
			for (const glob of Array.isArray(list) ? list : [])
				if (typeof glob === "string" && !glob.startsWith("!"))
					for (const dir of this.spread(
						at,
						glob.split("/").filter((s) => s !== "" && s !== "."),
					))
						add(dir);
		return out;
	}

	/** The folders a pattern like `packages/*` stands for. */
	private spread(dir: string, segments: string[]): string[] {
		if (segments.length === 0) return [dir];
		const [first, ...rest] = segments;
		if (!first.includes("*")) return this.spread(joinPath(dir, first), rest);
		const inside = this.disk.list(dir).filter((n) => n !== "node_modules" && !n.startsWith("."));
		const out: string[] = first === "**" ? this.spread(dir, rest) : [];
		for (const n of inside) {
			if (first !== "**" && starOf(n, first) === undefined) continue;
			if (++this.folders > MAX_FOLDERS) break;
			out.push(...this.spread(joinPath(dir, n), first === "**" && /^[\w-]+$/.test(n) ? segments : rest));
		}
		return out;
	}

	/** What importing a package, or a path in it, loads from its folder. */
	private entry(dir: string, rest: string): Found | undefined {
		const pkg = this.read(joinPath(dir, "package.json")) ?? {};
		const key = rest === "" ? "." : `./${rest}`;
		const paths: string[] = [];
		const { exports } = pkg;
		if (isObject(exports) && Object.keys(exports).some((k) => k.startsWith("."))) {
			for (const [pattern, target] of Object.entries(exports)) {
				const star = starOf(key, pattern);
				if (star !== undefined) paths.push(...leaves(target).map((t) => t.replaceAll("*", () => star)));
			}
		} else if (rest === "") paths.push(...leaves(exports));
		if (rest === "") {
			for (const k of ["source", "module", "main"]) if (typeof pkg[k] === "string") paths.push(pkg[k]);
			paths.push("index", "src/index");
		} else paths.push(rest, `src/${rest}`);
		for (const p of paths.filter((t) => !/\.d\.[cm]?ts$|\.json$|\.css$/.test(t))) {
			const found = this.files([joinPath(dir, p)]);
			if (found) return found;
		}
		return undefined;
	}
}
