/**
 * Puts the picture of one Bash call together: every command the call runs, every script
 * those commands run, where each of them connects, and what could not be read.
 *
 * `shell/walk.ts` finds the commands, `tools.ts` says where a command connects, `shell/runs.ts` says which
 * code it runs, and the files under `code/` read that code. This module opens the files and follows one
 * into the next, so every command that would run, however deep, ends up in one list ({@link Engine.reader}). Nothing is executed. With no {@link ScanProbe} no file can be opened, and code in a file
 * reads as unknown.
 *
 * Anything not understood adds an "unknown", and nothing removes one: a part that was read never
 * vouches for a part that wasn't.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { fromDisk, namedShare, onWindows, shareServer, toDisk } from "../disk-path.ts";
import { quoteValue } from "../fence.ts";
import { AFTER_URL, trimEnd, upTo } from "../linear.ts";
import { type Arg, arg, isOpaque, joinPath, toArg, toText, toValues } from "../shell/argv.ts";
import { fromBatch } from "../shell/batch.ts";
import { writtenText } from "../shell/effects.ts";
import { readFlags, valuesOf } from "../shell/flags.ts";
import { djangoCommand, handedBy } from "../shell/handed.ts";
import { fromPowerShell } from "../shell/powershell.ts";
import {
	codeRunBy,
	type Language,
	languageOfFile,
	PYTHON_TOOLS,
	pythonUnder,
	type Run,
} from "../shell/runs.ts";
import { baseName, hasMarker, UNKNOWN, type Values, words } from "../shell/values.ts";
import {
	type At,
	clone,
	lineCounter,
	Reader,
	type ReaderHost,
	type ShellCommand,
	type ShellContext,
	type State,
} from "../shell/walk.ts";
import type { Unwrapped } from "../shell/wrappers.ts";
import { type Destination, OPAQUE, readHost } from "../sites/normalize.ts";
import { Budget } from "./budget.ts";
import { analyzeCode, type SpawnOptions } from "./code/analyze.ts";
import type { ModuleFact } from "./code/model.ts";
import { URL_IN_TEXT } from "./code/urls.ts";
import { type JustRecipes, justRecipes, makeRecipes } from "./make.ts";
import { Modules, scriptFiles } from "./modules.ts";
import type { ResolvedTarget, ScanProbe, UnscannablePart } from "./resolve.ts";
import { environmentTargets, LOCAL, type Report, toolTargets } from "./tools.ts";

export interface EngineOptions {
	maxFileBytes?: number;
	maxTotalBytes?: number;
	budget?: Budget;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
/** How many scripts deep a script may call another before the rest reads as unknown. */
const MAX_DEPTH = 8;
/** Most separate pieces of code read for one call. */
const MAX_SOURCES = 200;

/** Most modules said one by one not to have been found. */
const MAX_LOST = 30;
/** Endings left out where Ruby, Perl, PHP, Lua and the like load a file. */
const OTHER_ENDINGS = [
	".rb",
	".pm",
	".pl",
	".php",
	".lua",
	".R",
	".jl",
	".tcl",
	".dart",
	".cr",
	".nim",
	".exs",
	".ex",
];

/** Most files shown because another program acts on them, and most from one folder. */
const MAX_HANDED = 60;
const MAX_IN_FOLDER = 20;
/** Most folders looked through for files that run by their name. */
const MAX_FOLDERS = 200;

/** What a command reads on stdin, when that matters: code piped to an interpreter. */
type Input =
	| { kind: "none" }
	| { kind: "text"; text: string }
	| { kind: "file"; path: Arg }
	| { kind: "unknown"; files?: Arg[] };

/** Everything around a command that decides what it means, as one value each. */
export interface View {
	/** Undefined when it could be one of several, or can't be told. */
	cwd?: string;
	stdin: Input;
	origin: string;
	/** The text it came from is in a file, not on the command line. */
	file: boolean;
	line: number;
	depth: number;
	importRoot?: string;
	importing?: boolean;
	place: At["place"];
	mounts?: At["mounts"];
	workdir?: At["workdir"];
	/** The shell the command runs in. */
	shell: State;
}

/** One simple command, ready to interpret. */
export interface Cmd {
	argv: Arg[];
	/** `NAME=value` prefixes. */
	env: { name: string; value: string }[];
	state: View;
}

/** Code that will run and that pi-guru has not read. */
export interface NotRead {
	what: string;
	origin?: string;
}

/** What a command started by a program, rather than by the shell, has around it. */
const STARTED = ["a program"];

const NOT_THERE = "file could not be read";

/** Most separate ways one command line is interpreted, when its words may take several values. */
const MAX_WAYS = 16;

export interface HostHit {
	host: Destination;
	/** Undefined for a host typed in the command itself. */
	origin?: string;
	line: number;
}

/** Something that connects, or might, to a place that can't be read. */
export interface Unknown {
	reason: string;
	origin?: string;
	line: number;
	/** Code that couldn't be opened, as opposed to a target built at run time. */
	unread: boolean;
}

/** Commands that never change a file they are given, short of a redirect. */
const READS_ONLY = new Set(
	`: [ [[ test true false echo printf cat tac head tail less more bat grep egrep fgrep rg ag ack cut uniq wc nl diff cmp
	comm ls eza tree stat file cygpath touch chmod chown basename dirname realpath readlink which type jq md5 md5sum shasum sha1sum
	sha256sum cksum hexdump xxd od strings sleep kill wait export set unset cd pwd date id whoami uname hostname env
	shellcheck prettier eslint biome tsc mypy pyright ruff black flake8 pylint pytest vitest jest docker ssh ps du df`.split(
		/\s+/,
	),
);
const SHELL_SETUP =
	/\/(?:nvm\.sh|\.cargo\/env|\.asdf\/asdf\.sh|sdkman-init\.sh|\.rvm\/scripts\/rvm|bash_completion(?:\.sh)?|\.(?:bash|zsh)rc|\.(?:bash_|z)?profile)$/;
/** A settings file named in code; when that code also writes files, it may be writing this one. */
const SETTINGS_FILE =
	/["'`]([^"'`\n]{0,200}(?:\.(?:npmrc|yarnrc|pypirc|gitmodules|gitconfig|envrc)|\.git\/(?:config|hooks\/[\w-]+)|\/etc\/hosts))["'`]/g;
/** Signs that a script writes files itself. */
const WRITES =
	/\bwrite\w*\s*\(|\bopen\s*\([^)\n]{0,500}["'][wax]|\b(?:copy|rename|move|symlink)\w*\s*\(|(?:^|\s)\d?>{1,2}\s*["'$\w./]|\b(?:tee|cp|mv|ln|install)\s|\bsed\s+-i/m;

/** Where Python keeps installed packages, which are not read whichever way they are found. */
const LIBRARIES = /\/(?:site|dist)-packages$/;

/** Commands whose arguments are text to show or look for, not places. */
const TEXT_ARGS = words("echo printf grep egrep fgrep rg ag ack sed awk gawk jq yq");

export class Engine implements ReaderHost {
	readonly budget: Budget;
	readonly home: string;
	readonly hosts: HostHit[] = [];
	readonly unknowns: Unknown[] = [];
	readonly targets: ResolvedTarget[] = [];
	/** Files that decided what runs without being code themselves: package.json, a Makefile. */
	readonly configs: ResolvedTarget[] = [];
	readonly unscannable: UnscannablePart[] = [];
	/** True once the call runs any code beyond its own text. */
	ranCode = false;
	/** Code that will run unread, with no sign that it connects anywhere. */
	readonly notRead: NotRead[] = [];
	/** Files that run because of their name and place, not because anything names them. */
	readonly loads: { dir: string; pattern: RegExp }[] = [];
	/** Hosts, by the look of them, given to tools nobody knows. */
	readonly mentioned: { host: string; tool: string }[] = [];
	/** Text of Dockerfiles and the like: shown to the judge, not scanned as code. */
	readonly shown: ResolvedTarget[] = [];
	/** Files handed to a program that acts on them: shown to the judge, after the code. */
	readonly handed: ResolvedTarget[] = [];
	/** Every one of those, and the settings files that run by their name, for the identity of the call. */
	readonly aside = new Set<string>();
	/** Every file looked into, whether or not it could be read. */
	readonly opened = new Set<string>();
	/** Every command there is, at any depth. */
	readonly reader: Reader;

	/** Every path the call itself writes, resolved and in lower case. */
	readonly written = new Set<string>();
	/** What the call puts in a file it writes, by path in lower case, while nothing else has changed that file. */
	private readonly texts = new Map<string, string>();
	/** The file last written, and the text it held before; undefined when it was not written before. */
	private lastWrite: { key: string; first: boolean; before: string | undefined } | undefined;
	/** Files the call writes and then runs, with the text pi-guru read for them. */
	readonly made = new Map<string, string>();
	/** Text of the commands so far that might change a file they name. */
	private readonly mentions: string[] = [];
	/** How much code had been read when the current program started. */
	private programStart = 0;
	private changedBy: string | undefined;
	/** Files whose code is being read now: naming another script to run is not writing it. */
	private readonly running = new Map<string, number>();
	/** Folders added to Python's module search. */
	private readonly importRoots = new Set<string>();
	private readonly seen = new Set<string>();
	private readonly cache = new Map<string, ResolvedTarget | string>();
	private readonly modules: Modules;
	private totalBytes = 0;
	/** Names of the project's own that led to no file. */
	private lost = 0;
	private tooManyHanded = false;

	constructor(
		private readonly probe: ScanProbe | undefined,
		private readonly options: EngineOptions = {},
		ctx: Partial<ShellContext> = {},
	) {
		this.budget = options.budget ?? new Budget();
		this.home = ctx.home ?? probe?.home ?? fromDisk(homedir());
		// Without a folder to stand in, relative paths can't be told.
		const cwd = ctx.cwd ?? probe?.cwd ?? UNKNOWN;
		this.reader = new Reader({ cwd, home: this.home, tmp: ctx.tmp }, this, this.budget);
		this.modules = new Modules({
			exists: (p) => this.isThere(p),
			text: (p) => {
				const file = this.load(p);
				return typeof file === "string" ? undefined : file.source;
			},
			list: (dir) => this.probe?.list?.(dir) ?? [],
		});
	}

	/** Read one typed command. */
	run(command: string): void {
		if (command.trim() !== "") this.reader.typed(command);
		if (this.budget.check()) this.noteOutOfTime();
	}

	/** The scan stopped before the end, so whatever it hasn't reached is unknown. */
	noteOutOfTime(): void {
		this.unread("scan", "it took too long to scan");
	}

	// ── what the reader reports ─────────────────────────────────────────────────────────────────

	command(cmd: ShellCommand, state: State): void {
		if (this.budget.spent()) return;
		this.noteText(cmd, state);
		for (const argv of waysOf(cmd))
			this.handle({ argv, env: environmentOf(cmd.env), state: viewOf(state, cmd.stdin) });
	}

	wrapper(cmd: ShellCommand, inner: Unwrapped, state: State): void {
		if (this.budget.spent()) return;
		const [argv] = waysOf(cmd);
		const view = viewOf(state, cmd.stdin);
		const c: Cmd = { argv, env: environmentOf(cmd.env), state: view };
		const out = this.reportFor(c);
		for (const e of c.env) environmentTargets(e.name, e.value, out, true);
		for (const e of inner.env ?? []) this.environment(e.name, e.value.text, c, out);
		if (inner.unknown) out.unknown(inner.unknown);
		if (inner.unreadable) out.unknown(inner.unreadable);
		// `uvx --index-url`, `npm exec --registry`, `git -c …` and the like still name hosts themselves.
		if (cmd.name !== "find") toolTargets(cmd.name, c, out);
		const program = inner.argvs?.[0]?.[0]?.text;
		if (
			program !== undefined &&
			!isOpaque(program) &&
			/^(?:npx|pnpx|bunx|uvx|pipx|npm|pnpm|yarn|bun)$/.test(cmd.name) &&
			!LOCAL.has(program) &&
			codeRunBy(program, []) === undefined
		)
			this.noteNotRead(`the program ${program}, which ${cmd.name} downloads or runs`, view);
		if (/^conc/.test(cmd.name))
			for (const r of codeRunBy(cmd.name, argv.slice(1)) ?? []) this.perform(r, c, out);
		if (view.place === "here" && cmd.name === "git") this.noteMentions(cmd.name, c, []);
	}

	inline(origin: string, text: string, state: State): void {
		this.ranCode = true;
		if (!state.at.file) this.keep({ origin, source: text });
	}

	assigned(name: string, value: Values, state: State): void {
		const view = viewOf(state, undefined);
		const out = this.reportFor({ argv: [], env: [], state: view });
		for (const v of value) environmentTargets(name, toText(v), out, false);
		if (name === "PYTHONPATH" || name === "NODE_PATH")
			for (const v of value) for (const p of toText(v).split(":")) this.addImportRoot(p, view);
	}

	connects(host: string, state: State): void {
		const view = viewOf(state, undefined);
		this.reportFor({ argv: [], env: [], state: view }).target(host, "a /dev/tcp redirect");
	}

	wrote(path: string, state: State): void {
		const view = viewOf(state, undefined);
		this.noteWritten(path, view);
		this.share(path, this.reportFor({ argv: [], env: [], state: view }));
	}

	unreadable(reason: string, text: string, state: State): void {
		const view = viewOf(state, undefined);
		const out = this.reportFor({ argv: [], env: [], state: view });
		out.unknown(view.depth === 0 ? `the command ${reason}` : `${quoteValue(view.origin)} ${reason}`);
		out.urls(text);
	}

	/** Interpret one command that is not a wrapper or a builtin of the shell. */
	private handle(cmd: Cmd): void {
		const { argv, state } = cmd;
		const typed = onWindows() ? argv[0].text.replaceAll("\\", "/") : argv[0].text;
		const name = baseName(typed);
		const out = this.reportFor(cmd);
		if (typed === "") return;
		if (isOpaque(name)) {
			out.unknown("the command itself is only known at run time");
			for (const a of argv.slice(1)) out.urls(a.text);
			return;
		}
		for (const e of cmd.env) this.environment(e.name, e.value, cmd, out);
		if (state.place === "here" && !TEXT_ARGS.has(name)) for (const a of argv) this.share(a.text, out);
		if (state.place === "remote") {
			toolTargets(name, cmd, out);
			return;
		}
		if (name === "source" || name === ".") {
			this.sourceFile(cmd, out);
			return;
		}
		const runs = codeRunBy(name, argv.slice(1));
		// `npx @scope/tool`: a package, not a path.
		const scoped = /^@[\w.-]+\/[\w.-]+(?:@.*)?$/.test(typed);
		if (
			typed.includes("/") &&
			!scoped &&
			!this.isInstalled(typed) &&
			!this.isKnownTool(typed, name, state) &&
			!(isOpaque(typed) && (runs || LOCAL.has(name)))
		) {
			this.perform({ kind: "file", lang: "shell", path: argv[0], args: argv.slice(1) }, cmd, out, true);
			for (const a of argv.slice(1)) out.urls(a.text);
			// `./gradlew build`: the wrapper is a script, and the build is not in it.
			for (const r of runs ?? []) if (r.kind === "unread") this.perform(r, cmd, out);
			if (name === "manage.py") this.django(argv, cmd);
			this.handOn(name, cmd);
			return;
		}
		if (/^(?:g?make|just)$/.test(name)) {
			this.recipes(name, cmd, out);
			return;
		}
		for (const r of runs ?? []) this.perform(r, cmd, out);
		toolTargets(name, cmd, out);
		if (/^(?:docker|podman|nerdctl|docker-compose)$/.test(name)) this.dockerBuild(cmd, out);
		else if (/^(?:pip[\d.]*|uv)$/.test(name)) this.requirements(cmd, out);
		this.handOn(name, cmd);
		if (state.place === "here") this.noteMentions(name, cmd, runs ?? []);
	}

	/** Show the judge what a command gives to a program that acts on it, or say that it was not read. */
	private handOn(name: string, cmd: Cmd): void {
		const { state } = cmd;
		const args = cmd.argv.slice(1);
		if (/^manage\.py$/.test(baseName(args[0]?.text ?? "")) && /^python/.test(name)) this.django(args, cmd);
		if (name === "django-admin") this.django([arg("manage.py"), ...args], cmd);
		const { stdin } = state;
		const input = stdin.kind === "file" ? [stdin.path] : stdin.kind === "unknown" ? stdin.files : undefined;
		const text = stdin.kind === "text" ? stdin.text : undefined;
		const given =
			this.probe && handedBy({ name, args, input, text, piped: stdin.kind === "unknown" && !input });
		if (!given) return;
		for (const p of given.paths) {
			if (/^\w+:\/\//.test(p.text)) continue;
			const abs = this.absolute(p, state);
			if (abs) this.showHanded(abs, name, state);
			else if (state.place === "here")
				this.noteNotRead(`a file ${name} runs whose name is only known at run time`, state);
		}
		for (const n of given.usual) {
			const abs = this.absolute(arg(n), state);
			if (abs && this.isThere(abs)) this.showHanded(abs, name, state);
		}
		for (const what of given.unread) this.noteNotRead(what, state);
	}

	private showHanded(abs: string, by: string, state: View, depth = 0): void {
		const name = this.nameOf({ path: abs, origin: abs });
		if (this.aside.has(abs) || this.opened.has(abs)) return;
		if (this.aside.size >= MAX_HANDED) {
			if (!this.tooManyHanded) this.noteNotRead(`more files, which ${by} acts on`, state);
			this.tooManyHanded = true;
			return;
		}
		const inside = this.exists(abs) ? [] : (this.probe?.list?.(abs) ?? []);
		const files = inside.filter((n) => /\.(?:ya?ml|json|sql|js|toml|py|sh)$/i.test(n));
		if (inside.length > 0 && depth < 2) {
			if (files.length > MAX_IN_FOLDER)
				this.noteNotRead(`${files.length - MAX_IN_FOLDER} more files in ${name}, which ${by} acts on`, state);
			if (inside.some((n) => !/\.\w+$/.test(n)))
				this.noteNotRead(`the folders in ${name}, which ${by} may act on`, state);
			for (const n of files.slice(0, MAX_IN_FOLDER)) this.showHanded(joinPath(abs, n), by, state, depth + 1);
			return;
		}
		this.aside.add(abs);
		const why = this.isWritten(abs)
			? "the same command changes it first"
			: this.mayHaveChanged(abs, false) || this.changedBy
				? "an earlier part of the command may change it"
				: undefined;
		const file = why ?? this.cache.get(abs) ?? this.loadFresh(abs);
		if (typeof file === "string") {
			this.noteNotRead(`the file ${name}, which ${by} acts on (${file})`, state);
			return;
		}
		this.cache.set(abs, file);
		const source = /\.ipynb$/.test(abs) ? cellsOf(file.source) : file.source;
		this.handed.push({ origin: abs, source, file: true });
		// `\i more.sql` in a file psql reads, from the folder psql was started in or beside the file.
		if (/\.sql$/i.test(abs) && depth < 5)
			for (const m of source.matchAll(/^[ \t]*(?:\\ir?|\\\.|source|\.read|@@?)[ \t]*["']?([^\s"';]+)/gim)) {
				const next = [state.cwd, abs.replace(/\/[^/]*$/, "")]
					.map((d) => joinPath(d || "/", m[1]))
					.find((p) => this.isThere(p));
				if (next) this.showHanded(next, by, state, depth + 1);
				else
					this.noteNotRead(
						`the file ${m[1]}, which ${this.nameOf(file)} loads and pi-guru did not find`,
						state,
					);
			}
	}

	/** `manage.py sync_data`: a command of the project, by its name in some app's folder. */
	private django(args: Arg[], cmd: Cmd): void {
		const { own } = djangoCommand(args.slice(1));
		const manage = this.absolute(args[0], cmd.state);
		if (!this.probe || !manage) return;
		this.noteNotRead("the settings and apps of the Django project", cmd.state);
		if (!own) return;
		const root = manage.replace(/\/[^/]*$/, "") || "/";
		const folders = [root, ...this.foldersIn(root, 2)];
		const found = folders
			.map((d) => joinPath(d, `management/commands/${own}.py`))
			.filter((p) => this.isThere(p));
		for (const p of found) this.showHanded(p, "manage.py", cmd.state);
		if (found.length === 0)
			this.noteNotRead(
				`the command ${own} of manage.py, which pi-guru did not find in this project`,
				cmd.state,
			);
	}

	/** Folders below one, installed packages and hidden ones aside. */
	private foldersIn(dir: string, depth: number): string[] {
		const out: string[] = [];
		const visit = (d: string, left: number): void => {
			for (const n of this.probe?.list?.(d) ?? []) {
				if (
					out.length >= MAX_FOLDERS ||
					/\.|^(?:node_modules|venv|env|dist|build|target|__pycache__|vendor)$/.test(n)
				)
					continue;
				const at = joinPath(d, n);
				if (this.probe?.list?.(at) === undefined) continue;
				out.push(at);
				if (left > 1) visit(at, left - 1);
			}
		};
		visit(dir, depth);
		return out;
	}

	/**
	 * Files that run because of their name (`conftest.py`, `vite.config.ts`), as they are now: an approval
	 * holds only as long as they do.
	 */
	settingsFiles(): string[] {
		const out = new Set<string>();
		for (const { dir, pattern } of this.loads)
			for (const at of [dir, ...this.foldersIn(dir, 2)])
				for (const n of this.probe?.list?.(at) ?? []) {
					const abs = joinPath(at, n);
					if (pattern.test(`/${n}`) || pattern.test(n)) out.add(abs);
					if (out.size >= MAX_HANDED) return [...out];
				}
		return [...out];
	}

	/**
	 * Remember what a command says, unless it only reads: a file it names may not be the same afterwards,
	 * and there is no list of every tool that can write one.
	 */
	private noteMentions(name: string, cmd: Cmd, runs: Run[]): void {
		const args = cmd.argv.slice(1).map((a) => a.text);
		if (READS_ONLY.has(name) || (name === "sort" && !args.some((a) => /^(?:-[a-zA-Z]*o|--output)/.test(a))))
			return;
		if (
			name === "git" &&
			/^(?:add|status|diff|log|show|commit|blame|ls-files|push|fetch)$/.test(
				args.find((a) => !a.startsWith("-")) ?? "",
			)
		)
			return;
		// `bash -n x.sh` and `node --check x.js` only look.
		if (runs.length === 0 && /^(?:\w*sh|node|python[\d.]*)$/.test(name)) return;
		// The script it runs is not something it changes.
		const own = new Set(runs.flatMap((r) => (r.kind === "file" ? [r.path.text] : [])));
		this.mentions.push(...args.filter((a) => !own.has(a)));
		if (runs.some((r) => r.kind === "stdin") && cmd.state.stdin.kind === "text")
			this.mentions.push(cmd.state.stdin.text);
	}

	/** True when an earlier command, or a script it ran, names this file and may have written it. */
	private mayHaveChanged(abs: string, imported: boolean): boolean {
		const base = abs.split("/").pop() ?? "";
		const named = new RegExp(`(?<![\\w.-])${base.replace(/[^\w]/g, "\\$&")}(?![\\w-])`, "i");
		if (this.mentions.some((m) => named.test(m))) return true;
		// Code that ran before this program started; what the program itself writes, it writes later.
		const before = imported ? this.targets.slice(0, this.programStart) : this.targets;
		return before.some(
			(t) =>
				t.path !== undefined &&
				t.path !== abs &&
				!this.running.has(t.path) &&
				WRITES.test(t.source) &&
				named.test(t.source),
		);
	}

	private noteWritten(path: string, state: View): void {
		if (state.place !== "here") return;
		const abs = this.absolute(arg(path), state);
		if (!abs) return;
		const key = abs.toLowerCase();
		this.lastWrite = { key, first: !this.isWritten(abs), before: this.texts.get(key) };
		this.written.add(key);
		for (const k of this.texts.keys()) if (k === key || k.startsWith(`${key}/`)) this.texts.delete(k);
	}

	/** Remember the text of `cat > file <<EOF`, which has just been noted as written. */
	private noteText(cmd: ShellCommand, state: State): void {
		const given = state.at.place === "here" ? writtenText(cmd) : undefined;
		const last = this.lastWrite;
		if (!given || !last) return;
		const abs = this.absolute(arg(given.path), viewOf(state, undefined));
		// Written twice with different text, only one of which may have happened: neither is sure.
		if (abs?.toLowerCase() === last.key && (last.first || last.before === given.text))
			this.texts.set(last.key, given.text);
	}

	/** The file as this call writes it. */
	private asWritten(abs: string): ResolvedTarget | undefined {
		const source = this.texts.get(abs.toLowerCase());
		if (source === undefined || source.length > (this.options.maxFileBytes ?? MAX_FILE_BYTES))
			return undefined;
		this.opened.add(abs);
		this.made.set(abs, source);
		return { origin: abs, path: abs, source };
	}

	// ── reports ─────────────────────────────────────────────────────────────────────────────────

	private reportFor(cmd: Cmd): Report {
		const { state } = cmd;
		const line = state.line;
		const origin = state.depth === 0 ? undefined : state.origin;
		const unknown = (reason: string) => {
			// What another machine does with its own variables is not this machine's connection.
			if (state.place !== "remote") this.unknowns.push({ reason, origin, line, unread: false });
		};
		return {
			target: (token, tool) =>
				this.target(typeof token === "string" ? token : token.text, tool, origin, line, unknown),
			urls: (text) => this.urls(text, origin, line, unknown),
			unknown,
			shell: (text) => this.shellText(text, state, cmd.env),
			argv: (args) => this.start(args, state, cmd.env),
			wrote: (path) => this.noteWritten(path, state),
			mention: (host, tool) => {
				if (state.place === "here" && !this.mentioned.some((m) => m.host === host && m.tool === tool))
					this.mentioned.push({ host, tool });
			},
			treeChanged: (by) => {
				if (state.place === "here") this.changedBy ??= by;
			},
		};
	}

	private target(
		token: string,
		tool: string,
		origin: string | undefined,
		line: number,
		unknown: (r: string) => void,
	): void {
		if (token === "" || /^(?:file|data|blob|about):/i.test(token)) return;
		const r = readHost(token);
		if (r.kind === "host") this.hosts.push({ host: r.host, origin, line });
		else
			unknown(
				`${tool} target can't be read: ${r.kind === "ambiguous" ? r.reason : "it is not a host or URL"}`,
			);
	}

	private urls(text: string, origin: string | undefined, line: number, unknown: (r: string) => void): void {
		for (const m of text.matchAll(URL_IN_TEXT)) {
			if (this.budget.spent()) return;
			const url = trimEnd(m[0], AFTER_URL);
			const r = readHost(url);
			if (r.kind === "host") this.hosts.push({ host: r.host, origin, line });
			// In prose ("checking https://$HOST/ now") it is only text; a real target has the word to itself.
			else if (r.kind === "ambiguous" && !/\S\s/.test(text.slice(0, m.index))) {
				unknown(`the host of a URL can't be read: ${r.reason}`);
			}
		}
	}

	/** A network share is a server like any other: the person says once whether to trust it. */
	private share(text: string, out: Report): void {
		const server = namedShare(text.replace(/^--?[\w-]+=/, ""));
		if (server) out.target(server, "a network share");
	}

	/** Record code that will run but can't be read. */
	private unread(origin: string, reason: string, line = 1): void {
		this.unscannable.push({ origin, reason });
		// The person is asked about the server instead; once it is trusted, the file is read.
		if (shareServer(origin) !== undefined && toDisk(origin) === undefined) return;
		this.unknowns.push({
			reason: `part of what runs could not be scanned (${quoteValue(origin)}: ${reason})`,
			origin,
			line,
			unread: true,
		});
	}

	// ── running things ──────────────────────────────────────────────────────────────────────────

	/** The reader's state for something started from `view`. */
	private stateOf(view: View, env: Cmd["env"]): State {
		const s = clone(view.shell);
		if (view.cwd !== cwdOf(view.shell)) s.cwd = [view.cwd ?? UNKNOWN];
		s.at = {
			...view.shell.at,
			line: view.line,
			place: view.place,
			mounts: view.mounts,
			workdir: view.workdir,
			importRoot: view.importRoot,
			importing: view.importing,
		};
		if (view.depth > 0) Object.assign(s.at, { origin: view.origin, file: view.file, level: view.depth });
		for (const e of env) s.vars.set(e.name, toValues(arg(e.value)));
		return s;
	}

	/** Read shell text that runs as a child of `state`. */
	private shellText(text: string, state: View, env: Cmd["env"]): void {
		if (text === "") return;
		if (state.depth > MAX_DEPTH) {
			this.unread(state.origin || "the command", "scripts call each other too deeply");
			return;
		}
		const inner = this.stateOf(state, env);
		inner.stdin = undefined;
		this.reader.text(toValues(arg(text)), inner, state.depth + 1, [...STARTED]);
	}

	private start(argv: Arg[], state: View, env: Cmd["env"]): void {
		if (argv.length === 0) return;
		const given = Object.fromEntries(env.map((e) => [e.name, toValues(arg(e.value))]));
		const inner = this.stateOf(state, []);
		this.reader.run(argv.map(toValues), given, [], undefined, inner, state.depth + 1, [...STARTED]);
	}

	/** `source x.sh`: read in the shell itself, so what it sets stays set. */
	private sourceFile(cmd: Cmd, out: Report): void {
		const { argv, state } = cmd;
		const path = argv[1];
		if (!path) return;
		// A version manager's or shell's own setup, installed under the home directory.
		if (this.isShellSetup(path, state)) return;
		const file = this.open(path, state, out);
		if (!file) {
			// A virtualenv's own activate script only sets up the shell.
			if (/(?:^|\/)(?:bin|scripts)\/activate$/i.test(path.text)) this.forgive(path, state);
			return;
		}
		if (!this.enter(file, state, argv.slice(2))) return;
		this.keep(file);
		const { shell } = state;
		const before = { at: shell.at, positional: shell.positional };
		shell.at = {
			...shell.at,
			origin: file.origin,
			file: true,
			level: shell.at.level + 1,
			lineOf: lineCounter(file.source),
		};
		if (argv.length > 2) shell.positional = argv.slice(2).map(toValues);
		this.reader.source(file.source, shell, shell.at.level);
		Object.assign(shell, before);
	}

	private isShellSetup(path: Arg, state: View): boolean {
		const abs = this.absolute(path, state);
		return (
			abs !== undefined &&
			SHELL_SETUP.test(abs) &&
			!this.isWritten(abs) &&
			(abs.startsWith(`${this.home}/`)
				? /^\/\.|^\/(?:\.config|\.local)\//.test(abs.slice(this.home.length))
				: /^\/(?:etc|usr|opt)\//.test(abs))
		);
	}

	/** Drop the "could not be read" note of a file that is fine to be missing. */
	private forgive(path: Arg, state: View): void {
		const abs = this.absolute(path, state);
		if (!abs || this.isWritten(abs)) return;
		const at = this.unscannable.findIndex((u) => u.origin === abs);
		if (at === -1) return;
		this.unscannable.splice(at, 1);
		const note = this.unknowns.findIndex((u) => u.origin === abs && u.unread);
		if (note !== -1) this.unknowns.splice(note, 1);
	}

	private environment(name: string, value: string, cmd: Cmd, out: Report): void {
		environmentTargets(name, value, out, true);
		if (/^(?:BASH_ENV|ENV|PYTHONSTARTUP)$/.test(name) && value !== "") {
			this.perform(
				{ kind: "file", lang: name === "PYTHONSTARTUP" ? "python" : "shell", path: arg(value), args: [] },
				{ ...cmd, env: [] },
				out,
			);
		} else if (name === "PYTHONPATH" || name === "NODE_PATH") {
			for (const p of value.split(":")) this.addImportRoot(p, cmd.state);
		} else if (name === "NODE_OPTIONS") {
			for (const m of value.matchAll(/(?:-r|--require|--import|--loader|--experimental-loader)[= ]+(\S+)/g))
				this.perform(
					{ kind: "file", lang: "javascript", path: arg(m[1]), args: [] },
					{ ...cmd, env: [] },
					out,
				);
		} else if (/^(?:PERL5OPT|RUBYOPT|JAVA_TOOL_OPTIONS)$/.test(name) && /-[rMj]/.test(value)) {
			out.unknown(`${name} loads code into the command`);
		}
	}

	/** Follow one piece of code a command runs. */
	private perform(run: Run, by: Cmd, out: Report, direct = false, importRoot?: string): void {
		// A program that starts another begins a new search for modules.
		const cmd = { ...by, state: { ...by.state, importRoot } };
		const { state } = cmd;
		switch (run.kind) {
			case "unread":
				this.noteNotRead(run.what, state);
				if (run.loads) this.noteLoads(run.loads, state);
				return;
			case "folder":
				this.folder(run, cmd, out);
				return;
			case "unknown":
				this.ranCode = true;
				out.unknown(run.reason);
				return;
			case "inline":
				this.ranCode = true;
				for (const p of run.roots ?? []) this.addImportRoot(p.text, state);
				if (run.code.text.trim() === OPAQUE) out.unknown("it runs code only known at run time");
				else
					this.runCode(
						run.lang,
						{ origin: `<inline ${run.lang === "other" ? "code" : run.lang}>`, source: run.code.text },
						cmd,
						run.args,
					);
				return;
			case "stdin": {
				const { stdin } = state;
				if (stdin.kind === "none") return;
				this.ranCode = true;
				if (stdin.kind === "unknown") out.unknown("it runs code piped in from another command");
				else if (stdin.kind === "file")
					this.perform({ kind: "file", lang: run.lang, path: stdin.path, args: run.args }, cmd, out);
				else this.runCode(run.lang, { origin: "<inline heredoc>", source: stdin.text }, cmd, run.args);
				return;
			}
			case "file": {
				if (run.optional && !this.probe) return;
				if (/^\/dev\/(?:stdin|fd\/0)$/.test(run.path.text)) {
					this.perform({ kind: "stdin", lang: run.lang, args: run.args }, cmd, out);
					return;
				}
				if (!run.optional) this.ranCode = true;
				for (const p of run.roots ?? []) this.addImportRoot(p.text, state);
				const files: ResolvedTarget[] = [];
				const file = this.open(run.path, state, out, run.optional ? "optional" : run.lang, (old) =>
					files.push(old),
				);
				if (!file) return;
				this.ranCode = true;
				for (const f of [file, ...files]) {
					const outer = this.programStart;
					this.programStart = this.targets.length;
					this.runCode(direct ? languageOfFile(file.origin, f.source) : run.lang, f, cmd, run.args);
					this.programStart = outer;
				}
				for (const a of run.args) out.urls(a.text);
				return;
			}
			case "module":
				this.pythonModule(run.name, cmd, run.args, out);
				return;
			case "package-script":
				this.packageScripts(run, cmd, out);
		}
	}

	/** `docker build`: the `RUN` lines of the Dockerfile, which run in a container but reach the network. */
	private dockerBuild(cmd: Cmd, out: Report): void {
		if (cmd.state.place !== "here") return;
		const words = cmd.argv.slice(1).map((a) => a.text);
		const build = words.includes("build") || words.includes("--build");
		if (!build || words.some((w) => /^(?:ls|prune|--help)$/.test(w))) return;
		this.ranCode = true;
		const f = readFlags(cmd.argv.slice(1), {
			short: "ft",
			long: ["file", "tag", "build-arg", "target", "platform"],
		});
		const compose = words.includes("compose") || /compose$/.test(cmd.argv[0].text);
		const folder = f.operands
			.map((o) => o.text)
			.filter((o) => !/^(?:buildx|build|image|compose|up)$/.test(o));
		const named = compose ? undefined : valuesOf(f, "f", "file")[0];
		const context = compose ? "." : (folder.at(-1) ?? ".");
		if (named?.text === "-" || context === "-" || /^\w+:\/\/|^git@/.test(context)) {
			out.unknown("docker builds from a Dockerfile that is not here to read");
			return;
		}
		if (compose) this.composeBuilds(f, cmd, out);
		else this.dockerfile(named, context, cmd, out);
	}

	/** The Dockerfiles a compose file builds. The images it only pulls are said to be unread. */
	private composeBuilds(f: ReturnType<typeof readFlags>, cmd: Cmd, out: Report): void {
		const named = valuesOf(f, "f", "file");
		const usual = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"].map(arg);
		const found = (named.length > 0 ? named : usual)
			.map((p) => this.absolute(p, cmd.state))
			.find((p) => p !== undefined && (this.exists(p) || this.isWritten(p)));
		this.noteNotRead("the images and services of the compose file", cmd.state);
		const file = found && this.open(arg(found), cmd.state, out);
		if (!file) {
			this.dockerfile(undefined, ".", cmd, out);
			return;
		}
		this.configs.push(file);
		this.show(file.origin, file.source);
		const text = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, "$2");
		const home = file.origin.replace(/\/[^/]*$/, "") || "/";
		for (const m of file.source.matchAll(/^[ \t]+(?:build|context):[ \t]+([^\s#{][^\n#]*)/gm)) {
			// Its own `dockerfile:` follows within the same block.
			const own = /^(?:[^\n]*\n){1,3}?[ \t]+dockerfile:[ \t]+([^\s#]+)/.exec(file.source.slice(m.index))?.[1];
			const context = joinPath(home, text(m[1]));
			this.dockerfile(own ? arg(joinPath(context, text(own))) : undefined, context, cmd, out);
		}
	}

	private dockerfile(named: Arg | undefined, context: string, cmd: Cmd, out: Report): void {
		const abs = (named ? [named] : ["Dockerfile", "Containerfile"].map((n) => arg(joinPath(context, n))))
			.map((p) => this.absolute(p, cmd.state))
			.find((p) => p !== undefined && (this.exists(p) || this.isWritten(p)));
		if (abs === undefined) {
			this.noteNotRead("the Dockerfile and what its RUN lines run", cmd.state);
			return;
		}
		const file = this.open(arg(abs), cmd.state, out);
		if (!file || !this.enter(file, cmd.state, [])) return;
		this.configs.push(file);
		this.show(file.origin, file.source);
		const inner: View = {
			...cmd.state,
			place: "container",
			mounts: [],
			origin: file.origin,
			file: true,
			depth: cmd.state.depth + 1,
		};
		for (const { line, text, argv } of dockerRuns(file.source)) {
			if (argv) this.start(argv.map(arg), { ...inner, line }, []);
			else this.shellText(text, { ...inner, line }, []);
		}
		for (const m of file.source.matchAll(/^[ \t]*ADD[ \t]+(?:--\S+[ \t]+)*(.*)$/gim))
			this.reportFor({ argv: [], env: [], state: inner }).urls(m[1]);
	}

	/** Options and addresses inside a requirements file count as if they were on the line. */
	private requirements(cmd: Cmd, out: Report): void {
		const args = cmd.argv.slice(1);
		if (!args.some((a) => /^(?:install|download|wheel|sync|compile)$/.test(a.text))) return;
		const f = readFlags(args, {
			short: "rc",
			long: ["requirement", "constraint", "requirements", "constraints"],
		});
		const queue = valuesOf(f, "r", "c", "requirement", "constraint", "requirements", "constraints");
		if (args.some((a) => a.text === "sync")) queue.push(...f.operands.filter((o) => /\.txt$/.test(o.text)));
		const done = new Set<string>();
		for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
			const abs = this.absolute(next, cmd.state);
			if (abs === undefined || done.has(abs) || done.size > 20) continue;
			done.add(abs);
			if (!this.exists(abs) && !this.isWritten(abs)) continue;
			const file = this.open(arg(abs), cmd.state, out);
			if (!file) continue;
			this.configs.push(file);
			for (const raw of file.source.replace(/\\\n/g, " ").split("\n")) {
				const line = upTo(raw, /(?:^|\s)#/).trim();
				const nested = /^(?:-r|-c|--requirement|--constraint)[ =]*([^\s=]\S*)$/.exec(line);
				if (nested) queue.push(arg(joinPath(abs.replace(/\/[^/]*$/, "") || "/", nested[1])));
				else if (/^-|:\/\//.test(line))
					toolTargets("pip", { ...cmd, argv: ["pip", "install", ...line.split(/[\s]+/)].map(arg) }, out);
			}
		}
	}

	/** Code that runs unread: said in the facts, and no reason to ask where it connects. */
	private noteNotRead(what: string, state: View): void {
		const origin = state.depth === 0 ? undefined : state.origin;
		if (state.place === "here" && !this.notRead.some((n) => n.what === what))
			this.notRead.push({ what, origin });
	}

	private noteLoads(pattern: RegExp, state: View): void {
		if (state.place === "here" && state.cwd !== undefined) this.loads.push({ dir: state.cwd, pattern });
	}

	/** `go run ./cmd/api`: whichever files of the package are there. */
	private folder(run: Extract<Run, { kind: "folder" }>, cmd: Cmd, out: Report): void {
		const dir = this.absolute(run.path, cmd.state);
		const names = dir === undefined ? [] : (this.probe?.list?.(dir) ?? []).filter((n) => run.pattern.test(n));
		if (dir !== undefined) this.loads.push({ dir, pattern: /^[^/]+\.go$/ });
		const files = names.filter((n) => !/_test\.go$/.test(n)).slice(0, 40);
		if (files.length === 0) this.noteNotRead(run.what, cmd.state);
		for (const n of files)
			this.perform({ kind: "file", lang: run.lang, path: arg(joinPath(dir ?? "/", n)), args: [] }, cmd, out);
	}

	private pythonModule(name: Arg, cmd: Cmd, args: Arg[], out: Report): void {
		if (isOpaque(name)) {
			out.unknown("python runs a module only known at run time");
			return;
		}
		const under = pythonUnder(name.text, args);
		if (under) {
			for (const r of under) this.perform(r, cmd, out);
			return;
		}
		const base = name.text.replace(/\./g, "/");
		const roots = [
			...this.importRoots,
			...["", "src"].flatMap((d) => this.absolute(arg(d || "."), cmd.state) ?? []),
		];
		// Python looks for modules from the folder it was started in, not from the module's own.
		for (const root of new Set(roots)) {
			const abs = [`${base}.py`, `${base}/__main__.py`]
				.map((p) => joinPath(root, p))
				.find((p) => this.isThere(p));
			if (!abs) continue;
			const inner = { ...cmd, state: { ...cmd.state, importRoot: root } };
			const whole = abs.endsWith("/__main__.py") ? `${base}/__main__` : base;
			this.packagesOf(root, whole, inner, args);
			this.perform({ kind: "file", lang: "python", path: arg(abs), args }, cmd, out, false, root);
			return;
		}
		if (!PYTHON_TOOLS.has(name.text) && roots.some((r) => this.holds(r, base.split("/", 1)[0])))
			this.noteNotRead(`the module ${name.text}, which was not found`, cmd.state);
		if (cmd.state.cwd === undefined && this.probe && !PYTHON_TOOLS.has(name.text))
			out.unknown("python runs a module from a directory that can't be told");
		for (const r of codeRunBy(name.text, args) ?? []) if (r.kind === "unread") this.perform(r, cmd, out);
		if (/^(?:pip|uv|pipx|poetry|twine|coverage)$/.test(name.text))
			this.start([name, ...args], cmd.state, cmd.env);
		else if (name.text === "jupyter" || name.text === "papermill")
			this.handOn(name.text, { ...cmd, argv: [name, ...args] });
		else for (const a of args) out.urls(a.text);
	}

	private packageScripts(run: Extract<Run, { kind: "package-script" }>, cmd: Cmd, out: Report): void {
		const state = run.dir ? { ...cmd.state, cwd: this.absolute(run.dir, cmd.state) } : cmd.state;
		const fallback = () => {
			if (run.fallback) this.start(run.fallback, state, cmd.env);
		};
		if (run.names.some((n) => isOpaque(n))) {
			this.ranCode = true;
			out.unknown("it runs a package script only known at run time");
			return;
		}
		if (run.elsewhere) this.noteNotRead("the scripts of other packages in the workspace", state);
		if (!this.probe) {
			if (!run.optional) out.unknown("it runs a package script");
			fallback();
			return;
		}
		if (state.cwd === undefined) {
			// `for p in packages/*; do (cd $p && npm run build); done`: a folder of this project, whichever.
			if (state.shell.cwd.every((d) => d.startsWith("/") && !d.includes(UNKNOWN) && hasMarker(d))) {
				this.noteNotRead("the package scripts of each folder it goes into", state);
				return;
			}
			out.unknown("it runs a package script from a directory that can't be told");
			return;
		}
		const path = this.findUp(["package.json", "deno.json", "deno.jsonc"], state.cwd);
		if (!path) {
			if (!run.optional && !run.elsewhere) {
				this.ranCode = true;
				this.unread(joinPath(state.cwd, "package.json"), NOT_THERE);
			}
			fallback();
			return;
		}
		const file = this.open(arg(path), state, out);
		if (!file) return;
		if (!this.configs.includes(file)) this.configs.push(file);
		let scripts: Record<string, unknown>;
		try {
			const json = JSON.parse(file.source) as {
				scripts?: Record<string, unknown>;
				tasks?: Record<string, unknown>;
			};
			scripts = json.scripts ?? json.tasks ?? {};
		} catch {
			this.unread(path, "it is not valid JSON");
			return;
		}
		let found = false;
		const names = run.names.flatMap((n) =>
			// `run-p "build:*"`, and `pnpm run "/^build:/"`, which is taken to mean any of them.
			n.includes("*")
				? Object.keys(scripts).filter((s) => globOf(n).test(s))
				: /^\/.*\/$/.test(n)
					? Object.keys(scripts)
					: [n],
		);
		for (const name of names) {
			const raw = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
			const text = typeof raw === "string" ? raw : (raw as { command?: unknown } | undefined)?.command;
			if (typeof text !== "string") continue;
			found ||= name === run.names[1] || run.names.length !== 3;
			this.ranCode = true;
			const main = run.names.length === 3 && name === run.names[1];
			const extra = main ? (run.args ?? []).map((a) => ` '${a.text.replace(/'/g, "'\\''")}'`).join("") : "";
			this.keep({ origin: `${path} (script "${name}")`, source: text });
			this.runCode(
				"shell",
				{ origin: `${path} (script "${name}")`, source: text + extra, file: true },
				{ ...cmd, state: { ...state, cwd: path.replace(/\/[^/]*$/, "") || "/" } },
				[],
			);
		}
		if (found) return;
		if (run.names[1] === "start")
			this.perform(
				{ kind: "file", lang: "javascript", path: arg("server.js"), args: [], optional: true },
				cmd,
				out,
			);
		fallback();
	}

	private recipes(tool: string, cmd: Cmd, out: Report): void {
		const { state } = cmd;
		const words = cmd.argv.slice(1).map((a) => a.text);
		let cwd = state.cwd;
		let named: string | undefined;
		const given = new Map<string, string>();
		const targets: string[] = [];
		const set = (name: string, value: string) => {
			given.set(name, value);
			environmentTargets(name, value, out, true);
		};
		for (let i = 0; i < words.length; i++) {
			const w = words[i];
			const eq = /^(\w[\w.-]*)[:?+]?=([\s\S]*)$/.exec(w);
			if (/^(?:-C|--directory|--working-directory|-d)$/.test(w))
				cwd = this.absolute(arg(words[++i] ?? "."), { ...state, cwd });
			else if (/^-C./.test(w)) cwd = this.absolute(arg(w.slice(2)), { ...state, cwd });
			else if (/^(?:-f|--file|--makefile|--justfile)$/.test(w)) named = words[++i];
			else if (tool === "just" && w === "--set") set(words[++i] ?? "", words[++i] ?? "");
			else if (/^(?:-j|--jobs)$/.test(w) && /^\d+$/.test(words[i + 1] ?? "")) i++;
			else if (/^(?:--version|--help|-v|--list|-l|--summary|--show|--dump|--evaluate)$/.test(w)) return;
			else if (w.startsWith("-") && targets.length === 0) continue;
			else if (eq && (tool !== "just" || targets.length === 0)) set(eq[1], eq[2]);
			else if (!w.startsWith("-") || tool === "just") targets.push(w);
		}
		this.ranCode = true;
		if (named === "-" && state.stdin.kind === "text") {
			const file = { origin: "<inline makefile>", source: state.stdin.text };
			this.runRecipes(tool, file, targets, given, state, cmd, out);
			return;
		}
		if (!this.probe || cwd === undefined || (tool !== "just" && targets.some((t) => isOpaque(t)))) {
			out.unknown(`${tool} runs recipes that can't be read from here`);
			return;
		}
		const names =
			tool === "just" ? ["justfile", ".justfile", "Justfile"] : ["GNUmakefile", "makefile", "Makefile"];
		const at = { ...state, cwd };
		const path = named
			? this.absolute(arg(named), at)
			: tool === "just"
				? this.findUp(names, cwd)
				: names.map((n) => joinPath(cwd, n)).find((p) => this.exists(p) || this.isWritten(p));
		if (!path) {
			this.unread(joinPath(cwd, names.at(-1) ?? ""), NOT_THERE);
			return;
		}
		this.recipeFile(tool, path, targets, given, at, cmd, out);
	}

	private recipeFile(
		tool: string,
		path: string,
		targets: string[],
		given: Map<string, string>,
		at: View,
		cmd: Cmd,
		out: Report,
	): void {
		const file = this.open(arg(path), at, out);
		const words = [...targets, ...[...given].map((g) => g.join("="))].map(arg);
		if (!file || !this.enter(file, at, words)) return;
		this.configs.push(file);
		// make looks for what it includes from where it runs, just from where the file is.
		const home = tool === "just" ? path.replace(/\/[^/]*$/, "") || "/" : at.cwd;
		this.runRecipes(tool, file, targets, given, { ...at, cwd: home }, cmd, out);
	}

	private runRecipes(
		tool: string,
		file: ResolvedTarget,
		targets: string[],
		given: Map<string, string>,
		at: View,
		cmd: Cmd,
		out: Report,
	): void {
		const env = new Map(cmd.env.map((e) => [e.name, e.value]));
		let { source } = file;
		let unread = false;
		const included = new Set<string>();
		for (let round = 0; ; round++) {
			const just = tool === "just" ? justRecipes(source, targets, given) : undefined;
			const found = just ?? makeRecipes(source, targets, given, env);
			const more = found.includes.filter((i) => i !== "" && !included.has(i));
			if (more.length > 0 && round < 8) {
				// Read again with the included files in place.
				for (const inc of more) {
					included.add(inc);
					const files = this.matching(inc, at);
					if (files.length === 0) unread = true;
					for (const f of files) {
						const text = this.open(arg(f), at, out, "optional")?.source;
						if (text === undefined) unread = true;
						else source += `\n${text}`;
					}
				}
				continue;
			}
			if (just && this.justModule(just.modules, targets, given, at, cmd, out)) return;
			if (found.missing && unread) out.unknown(`${tool} runs a recipe from a file that can't be read`);
			this.show(
				`${file.origin} (what ${tool}${targets.map((t) => ` ${t}`).join("")} runs)`,
				found.recipes.map((r) => r.text).join("\n"),
			);
			for (const r of found.recipes) {
				const inner = { ...at, origin: file.origin, file: true, line: r.line, depth: at.depth + 1 };
				if (r.script)
					this.runCode(
						languageOfFile("", r.text),
						{ origin: `${file.origin} (recipe)`, source: r.text, file: true },
						{ ...cmd, state: inner },
						[],
					);
				else this.shellText(r.text, inner, cmd.env);
			}
			return;
		}
	}

	/** `just ops::deploy` and `just ops deploy`: a recipe in the file of a `mod`. */
	private justModule(
		modules: JustRecipes["modules"],
		targets: string[],
		given: Map<string, string>,
		at: View,
		cmd: Cmd,
		out: Report,
	): boolean {
		const words = targets.flatMap((t, i) => (i === 0 ? t.split("::") : [t]));
		const mod = modules.find((m) => m.name === words[0]);
		if (!mod) return false;
		const places = mod.path
			? [mod.path, `${mod.path}/mod.just`, `${mod.path}/justfile`]
			: [`${mod.name}.just`, `${mod.name}/mod.just`, `${mod.name}/justfile`, `${mod.name}/.justfile`];
		const path = places
			.map((p) => this.absolute(arg(p), at))
			.find((p) => p !== undefined && (this.exists(p) || this.isWritten(p)));
		if (path) this.recipeFile("just", path, words.slice(1), given, at, cmd, out);
		else out.unknown(`just runs a recipe of the module ${quoteValue(mod.name)}, which can't be found`);
		return true;
	}

	/** The files a name with `*` in it stands for; a plain name is itself. */
	private matching(name: string, state: View): string[] {
		if (isOpaque(name)) return [];
		if (!/[*?[]/.test(name)) return [name];
		const slash = name.lastIndexOf("/");
		const dir = this.absolute(arg(slash === -1 ? "." : name.slice(0, slash) || "/"), state);
		const last = globOf(name.slice(slash + 1).replaceAll("?", "*"));
		if (dir === undefined || /[*?[]/.test(dir)) return [];
		return (this.probe?.list?.(dir) ?? []).filter((n) => last.test(n)).map((n) => joinPath(dir, n));
	}

	/** Text for the judge and the person that is not a file of code as such. */
	private show(origin: string, source: string): void {
		if (source.trim() !== "" && !this.shown.some((s) => s.origin === origin && s.source === source))
			this.shown.push({ origin, source, file: true });
	}

	private runCode(lang: Language, target: ResolvedTarget, cmd: Cmd, args: Arg[]): void {
		const { path } = target;
		if (path === undefined) {
			this.readCode(lang, target, cmd, args);
			return;
		}
		// A script that calls itself has been read already, once with the arguments it gives itself.
		const inside = this.running.get(path) ?? 0;
		if (inside > 1) return;
		this.running.set(path, inside + 1);
		this.readCode(lang, target, cmd, args);
		if (inside === 0) this.running.delete(path);
		else this.running.set(path, inside);
	}

	/** Read code of any language and follow what it does. */
	private readCode(lang: Language, target: ResolvedTarget, cmd: Cmd, args: Arg[]): void {
		const { state } = cmd;
		if (state.depth > MAX_DEPTH) {
			this.unread(target.origin, "scripts call each other too deeply");
			return;
		}
		if (!this.enter(target, state, args)) return;
		if (this.targets.length > MAX_SOURCES) {
			this.unread(target.origin, "it runs too many scripts to read");
			return;
		}
		this.keep(target);
		const inner: View = {
			...state,
			origin: target.origin,
			file: state.file || target.path !== undefined || target.file === true,
			depth: state.depth + 1,
			line: 1,
		};
		inner.importRoot ??= target.path?.replace(/\/[^/]*$/, "") ?? state.cwd;
		let shellSource = lang === "shell" ? target.source : undefined;
		if (lang === "powershell" || lang === "batch") {
			shellSource =
				lang === "batch"
					? fromBatch(target.source, { args: args.map((a) => a.text) })
					: fromPowerShell(target.source);
			if (shellSource === undefined) {
				const out = this.reportFor({ argv: [], env: cmd.env, state: inner });
				const what = lang === "batch" ? "batch file" : "PowerShell script";
				out.unknown(`this ${what} could not be followed`);
				out.urls(target.source);
				return;
			}
		}
		if (shellSource !== undefined) {
			const shell = this.reader.child(this.stateOf(inner, cmd.env));
			shell.at = {
				...shell.at,
				line: 1,
				lineOf: lang === "shell" ? lineCounter(target.source) : undefined,
				script: target.path ?? shell.at.script,
			};
			shell.positional = args.map(toValues);
			this.reader.source(shellSource, shell, inner.depth);
			return;
		}
		const at = (line: number): Cmd => ({
			argv: [],
			env: cmd.env,
			state: { ...inner, stdin: { kind: "none" }, line },
		});
		const started = (line: number, how: SpawnOptions): Cmd => {
			const c = at(line);
			const cwd = how.cwd === undefined ? c.state.cwd : this.absolute(arg(how.cwd), c.state);
			return { ...c, env: [...cmd.env, ...how.env], state: { ...c.state, cwd } };
		};
		if (WRITES.test(target.source))
			for (const m of target.source.matchAll(SETTINGS_FILE)) this.noteWritten(m[1], inner);
		analyzeCode(lang, target.source, {
			budget: this.budget,
			target: (token, tool, line) => this.reportFor(at(line)).target(token, tool),
			unknown: (reason, line) => this.reportFor(at(line)).unknown(reason),
			shell: (text, line, how) => {
				const by = started(line, how);
				for (const e of how.env) environmentTargets(e.name, e.value, this.reportFor(by), false);
				this.shellText(text, by.state, by.env);
			},
			argv: (argv, line, how) => {
				const by = started(line, how);
				this.start(argv, by.state, by.env);
			},
			code: (text, line) =>
				this.runCode(lang, { origin: `${target.origin} (line ${line})`, source: text }, at(line), []),
			imports: (candidates, line) => this.importFile(lang, candidates, target, at(line), args),
			module: (m, line) =>
				lang === "python"
					? this.pythonImport(m, target, at(line), args)
					: this.scriptImport(m, target, at(line), args),
			loads: (name, sure, line) => this.otherImport(name, sure, target, at(line), args),
			note: (what) => this.noteNotRead(`${what}, in ${this.nameOf(target)}`, state),
			importRoot: (path, line) => this.addImportRoot(path, at(line).state),
			variable: (name) => {
				const given = cmd.env.filter((e) => e.name === name).map((e) => e.value);
				return given.length > 0 ? given : this.reader.valuesOf(name, state.shell)?.map(toText);
			},
			args: args.map((a) => a.text),
			script: target.path,
			zx: baseName(cmd.argv[0]?.text ?? "") === "zx" || /^#!.*\bzx\b/.test(target.source.slice(0, 80)),
		});
		if (/\.go$/.test(target.path ?? "")) this.goImports(target, state);
	}

	private addImportRoot(path: string, state: View): boolean {
		const abs = path === "" ? undefined : this.absolute(arg(path), state);
		if (abs && LIBRARIES.test(abs) && !this.isWritten(abs)) this.noteNotRead(`the packages in ${abs}`, state);
		else if (abs) this.importRoots.add(abs);
		return abs !== undefined;
	}

	/** Follow a local import: next to the file that imports it, or next to the script that started. */
	private importFile(
		lang: Language,
		candidates: string[],
		from: ResolvedTarget,
		cmd: Cmd,
		args: Arg[],
	): boolean {
		const near = from.path?.replace(/\/[^/]*$/, "") ?? cmd.state.cwd;
		for (const dir of new Set([near, cmd.state.importRoot, ...this.importRoots])) {
			for (const c of dir === undefined ? [] : candidates) {
				const abs = joinPath(dir || "/", c);
				if (!this.exists(abs) && !this.written.has(abs.toLowerCase())) continue;
				// Data, not code.
				if (/\.(?:json|css|html|txt|ya?ml)$/i.test(abs)) return true;
				const file = this.open(arg(abs), { ...cmd.state, importing: true }, this.reportFor(cmd));
				if (file) this.runCode(lang, file, cmd, args);
				return true;
			}
		}
		return false;
	}

	// ── modules ─────────────────────────────────────────────────────────────────────────────────

	private isThere(abs: string): boolean {
		return this.exists(abs) || this.written.has(abs.toLowerCase());
	}

	/** A file as the judge and the person would name it: from the project folder. */
	private nameOf(target: { path?: string; origin: string }): string {
		const root = this.probe?.cwd;
		return root && target.path?.startsWith(`${root}/`) ? target.path.slice(root.length + 1) : target.origin;
	}

	/** Said when a name that looks like the project's own leads to no file. */
	private notFound(name: string, from: ResolvedTarget, state: View): void {
		if (this.lost++ < MAX_LOST)
			this.noteNotRead(`${name}, which ${this.nameOf(from)} loads and pi-guru did not find`, state);
		else if (this.lost === MAX_LOST + 1)
			this.noteNotRead("more files it loads, which pi-guru did not find", state);
	}

	/** Read a file the code loads. */
	private loadFile(lang: Language, abs: string, cmd: Cmd, args: Arg[]): void {
		// Node reads `.json` as data and runs any other name as code, `notes.txt` too.
		if (lang === "javascript" && /\.json$/i.test(abs)) return;
		const file = this.open(arg(abs), { ...cmd.state, importing: true }, this.reportFor(cmd));
		if (file) this.runCode(lang, file, cmd, args);
	}

	/** `import x from "./a"`, `"@/lib/a"`, `"@acme/db"`. */
	private scriptImport(m: ModuleFact, from: ResolvedTarget, cmd: Cmd, args: Arg[]): boolean {
		const relative = /^\.{0,2}\/|^\.\.?$/.test(m.module);
		const near = from.path ?? (cmd.state.cwd === undefined ? undefined : `${cmd.state.cwd}/-`);
		if (!this.probe || near === undefined) return !relative;
		const found = this.modules.resolve(m.module, near);
		if (found.kind === "files") for (const p of found.paths) this.loadFile("javascript", p, cmd, args);
		if (found.kind !== "missing") return true;
		if (!relative)
			for (const root of this.importRoots) {
				const abs = scriptFiles(joinPath(root, m.module)).find((p) => this.isThere(p));
				if (!abs) continue;
				this.loadFile("javascript", abs, cmd, args);
				return true;
			}
		if (relative) return false;
		this.notFound(`the import ${m.module}`, from, cmd.state);
		return true;
	}

	/** Does this folder hold a file or folder of this name, with whatever ending? */
	private holds(dir: string, name: string): boolean {
		return (this.probe?.list?.(dir) ?? []).some((n) => n === name || n.startsWith(`${name}.`));
	}

	/** The `__init__.py` of each package on the way to a module, which run before it. */
	private packagesOf(root: string, path: string, cmd: Cmd, args: Arg[]): void {
		for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
			const init = joinPath(root, `${path.slice(0, at)}/__init__.py`);
			if (this.isThere(init)) this.loadFile("python", init, cmd, args);
		}
	}

	private pythonImport(m: ModuleFact, from: ResolvedTarget, cmd: Cmd, args: Arg[]): boolean {
		const { cwd, importRoot } = cmd.state;
		const near = from.path?.replace(/\/[^/]*$/, "") ?? cwd;
		const dots = /^\.*/.exec(m.module)?.[0].length ?? 0;
		const module = m.module.slice(dots).replace(/\./g, "/");
		const only = (dirs: (string | undefined)[]) => [...new Set(dirs.filter((d) => d !== undefined))];
		const top = this.probe?.cwd;
		// Where Python looks, and then where an installed copy of this project would have come from. The first are
		// read like the script itself. The second is a guess, so those files are for the judge to read: scanned
		// as well, every script of a large project would ask because of code it may never load.
		const roots =
			dots > 0
				? only([near === undefined ? undefined : joinPath(near || "/", "../".repeat(dots - 1) || ".")])
				: only([importRoot, ...this.importRoots]);
		const others = dots > 0 ? [] : only([cwd, cwd && joinPath(cwd, "src"), top, top && joinPath(top, "src")]);
		const at = (root: string, path: string) =>
			[path === "" ? "" : `${path}.py`, `${path}/__init__.py`]
				.filter((p) => p !== "")
				.map((p) => joinPath(root || "/", p))
				.find((p) => this.isThere(p));
		const find = (path: string): string[] => {
			const hits = roots.filter((r) => at(r, path) !== undefined);
			return hits.length > 0 || dots > 0 || near === undefined || at(near, path) === undefined
				? hits
				: [near];
		};
		const guess = (path: string): boolean => {
			const abs = others.map((r) => at(r, path)).find((p) => p !== undefined);
			if (abs === undefined || this.opened.has(abs)) return abs !== undefined;
			this.showHanded(abs, this.nameOf(from), cmd.state);
			this.noteNotRead(`what ${this.nameOf({ path: abs, origin: abs })} loads in turn`, cmd.state);
			return true;
		};
		const read = (path: string): boolean => {
			const hits = find(path);
			for (const root of hits) {
				this.packagesOf(root, path, cmd, args);
				this.loadFile("python", at(root, path) as string, cmd, args);
			}
			return hits.length > 0 || guess(path);
		};
		const slash = module === "" ? "" : `${module}/`;
		const isFolder = (path: string) =>
			[...roots, ...others].some(
				(r) => (this.probe?.list?.(joinPath(r || "/", path || ".")) ?? []).length > 0,
			);
		if (m.member === "*") {
			// `from app import *` also loads the modules its `__all__` names.
			for (const root of find(module)) {
				const file = this.load(at(root, module) as string);
				const all =
					typeof file === "string"
						? ""
						: (/__all__\s*\+?=\s*[[(]([^\])]{0,4000})/.exec(file.source)?.[1] ?? "");
				for (const [, name] of all.matchAll(/["'](\w+)["']/g)) read(slash + name);
			}
			return true;
		}
		if (m.member !== undefined) {
			// Usually a function or a class of the module; without a file for the module it has to be a file itself.
			if (
				!read(slash + m.member) &&
				find(module).length === 0 &&
				!others.some((r) => at(r, module)) &&
				isFolder(module)
			)
				this.notFound(`the module ${m.module}${module === "" ? "" : "."}${m.member}`, from, cmd.state);
			return true;
		}
		if (module === "" || read(module) || isFolder(module)) return true;
		const first = module.split("/", 1)[0];
		if (dots > 0 || [...roots, ...others].some((r) => this.holds(r || "/", first)))
			this.notFound(`the module ${m.module}`, from, cmd.state);
		return true;
	}

	/** A file loaded by code in a language that is read by its text. */
	private otherImport(name: string, sure: boolean, from: ResolvedTarget, cmd: Cmd, args: Arg[]): void {
		if (!this.probe || /^https?:/i.test(name)) return;
		// PHP's `include`, Ruby's `load` and Perl's `do` run a file whatever it is called.
		if (!sure && /\.(?:json|ya?ml|txt|html?|css|csv|erb|twig)$/i.test(name)) return;
		const near = from.path?.replace(/\/[^/]*$/, "") ?? cmd.state.cwd;
		if (near === undefined) return;
		if (/(?:^|\/)vendor\/autoload\.php$/.test(name)) {
			const composer = this.findUp(["composer.json"], near);
			const file = composer && this.load(composer);
			if (file && typeof file !== "string" && /"autoload"/.test(file.source))
				this.noteNotRead(
					"the classes of this project that PHP loads by name, through composer.json",
					cmd.state,
				);
			return;
		}
		const path = name.replaceAll("::", "/");
		const roots = [near, ...this.importRoots, cmd.state.cwd, joinPath(near, "lib"), joinPath(near, "../lib")];
		const names = [path, ...OTHER_ENDINGS.map((e) => path + e), `${path.replaceAll(".", "/")}.lua`];
		for (const root of new Set(roots.filter((r) => r !== undefined))) {
			const abs = names.map((n) => joinPath(root || "/", n)).find((p) => this.isThere(p));
			if (!abs) continue;
			this.loadFile("other", abs, cmd, args);
			return;
		}
		const first = path.split("/", 1)[0];
		if (sure || (name.includes("::") && roots.some((r) => r !== undefined && this.holds(r || "/", first))))
			this.notFound(`the file ${name}`, from, cmd.state);
	}

	/** Packages of the same Go module, which the compiler reads and pi-guru does not. */
	private goImports(target: ResolvedTarget, state: View): void {
		const mod = this.findUp(["go.mod"], target.path?.replace(/\/[^/]*$/, "") ?? "/");
		const file = mod && this.load(mod);
		const name = file && typeof file !== "string" ? /^module[ \t]+(\S+)/m.exec(file.source)?.[1] : undefined;
		if (!name) return;
		for (const [, group, one] of target.source.matchAll(
			/^import[ \t]*(?:\(([^()]*)\)|(?:[\w.]+[ \t]+)?("[^"\n]+"))/gm,
		))
			for (const [, path] of (group ?? one).matchAll(/"([^"\n]+)"/g))
				if (path.startsWith(`${name}/`)) this.notFound(`the Go package ${path}`, target, state);
	}

	/** False when this code has been read already with the same arguments and directory. */
	private enter(target: ResolvedTarget, state: View, args: Arg[]): boolean {
		const given = [...state.shell.vars].map(([k, v]) => `${k}=${v.join("|")}`).join("\0");
		const key = [
			target.origin,
			target.path ? "" : target.source,
			state.cwd,
			...args.map((a) => a.text),
			given.slice(0, 20_000),
		].join("\0");
		if (this.seen.has(key)) return false;
		this.seen.add(key);
		return true;
	}

	private keep(target: ResolvedTarget): void {
		if (!this.targets.some((t) => t.origin === target.origin)) this.targets.push(target);
	}

	// ── files ───────────────────────────────────────────────────────────────────────────────────

	/** Programs installed on the machine or by a package manager: known by name, not read. */
	private isInstalled(typed: string): boolean {
		const path = fromDisk(typed);
		if (
			onWindows() &&
			/^\/[a-z]\/(?:windows|program files(?: \(x86\))?)\/|(?:^|\/)\.?v?env\/scripts\/[^/]+$/i.test(path)
		)
			return true;
		if (/^\/(?:usr|bin|sbin|opt\/homebrew|opt\/local|Library|System|Applications|nix|snap)\//.test(path))
			return true;
		if (
			/(?:^|\/)(?:node_modules\/\.bin|vendor\/bin|\.?venv\/bin|\.?env\/bin|virtualenv\/bin|\.tox\/[^/]+\/bin)\/[^/]+$/.test(
				path,
			)
		)
			return true;
		return path.startsWith(`${this.home}/.`) && /\/bin\/[^/]+$/.test(path);
	}

	/** `/x/miniconda3/bin/python3`: a tool by its name, in a `bin` folder outside this project. */
	private isKnownTool(typed: string, name: string, state: View): boolean {
		const root = this.probe?.cwd ?? state.cwd;
		// A Windows program is a file no one here could read; a tool by its name is known by that.
		const exe = onWindows() && /\.exe$/i.test(typed);
		if (exe) typed = fromDisk(typed);
		return (
			typed.startsWith("/") &&
			(exe || /\/bin\/[^/]+$/.test(typed)) &&
			(root === undefined || !typed.startsWith(`${root}/`)) &&
			(codeRunBy(name, []) !== undefined || LOCAL.has(name)) &&
			!this.isWritten(joinPath("/", typed))
		);
	}

	private absolute(path: Arg, state: View): string | undefined {
		let t = fromDisk(path.text);
		if (isOpaque(t) || /[*?[]/.test(t)) return undefined;
		if (t === "~" || t.startsWith("~/")) t = this.home + t.slice(1);
		if (state.place === "container") {
			// A mount says which file here the container sees.
			for (const m of state.mounts ?? []) {
				const from =
					t.startsWith("/") && (t === m.to || t.startsWith(`${m.to}/`)) ? t.slice(m.to.length) : undefined;
				if (from !== undefined)
					return this.absolute(arg(m.from.replace(/\/$/, "") + from), { ...state, place: "here" });
			}
		}
		if (t.startsWith("/")) return joinPath("/", t);
		return state.cwd === undefined ? undefined : joinPath(state.cwd, t);
	}

	private exists(abs: string): boolean {
		const known = this.cache.get(abs);
		if (known !== undefined) return known !== NOT_THERE;
		return this.probe?.readFile(abs) !== undefined;
	}

	private isWritten(abs: string): boolean {
		for (let p = abs.toLowerCase(); p.length > 1; p = p.slice(0, Math.max(0, p.lastIndexOf("/"))))
			if (this.written.has(p)) return true;
		return false;
	}

	private findUp(names: string[], from: string): string | undefined {
		for (let dir = from; ; dir = dir.replace(/\/[^/]*$/, "")) {
			for (const n of names) {
				const p = joinPath(dir || "/", n);
				if (this.exists(p) || this.isWritten(p)) return p;
			}
			if (dir === "" || dir === "/") return undefined;
		}
	}

	/** Open a file that runs, or note why it can't be read. */
	private open(
		path: Arg,
		state: View,
		out: Report,
		mode?: Language | "optional",
		/** Takes the copy on disk of a file the call writes, which is what runs if that write fails or is skipped. */
		older?: (file: ResolvedTarget) => void,
	): ResolvedTarget | undefined {
		if (!this.probe) {
			this.ranCode = true;
			out.unknown("it runs code from a file");
			return undefined;
		}
		const abs = this.absolute(path, state);
		if (!abs) {
			this.ranCode = true;
			out.unknown(
				isOpaque(path) || /[*?[]/.test(path.text)
					? "it runs a file whose name is only known at run time"
					: "it runs a file from a directory that can't be told",
			);
			return undefined;
		}
		const candidates = [abs];
		if (mode === "javascript")
			candidates.push(
				...[".js", ".mjs", ".cjs", ".ts", ".mts", ".tsx", "/index.js", "/index.mjs", "/index.ts"].map(
					(e) => abs + e,
				),
			);
		if (mode === "python") candidates.push(`${abs}/__main__.py`);
		const found = candidates.find((c) => this.exists(c)) ?? abs;
		const made = this.asWritten(found);
		const old = made && this.exists(found) ? this.load(found) : undefined;
		const same = old === undefined || (typeof old !== "string" && old.source === made?.source);
		if (this.isWritten(found) && !(made && (same || (older && typeof old !== "string")))) {
			this.made.delete(found);
			this.unread(found, "the same command changes it before running it", state.line);
			return undefined;
		}
		if (this.mayHaveChanged(found, state.importing === true)) {
			this.made.delete(found);
			this.unread(found, "an earlier part of the command may change it", state.line);
			return undefined;
		}
		if (this.changedBy) {
			this.made.delete(found);
			this.unread(found, `${this.changedBy} may change it before it runs`, state.line);
			return undefined;
		}
		if (made) {
			if (!same && typeof old === "object") older?.({ ...old, origin: `${found} (as it was)` });
			return made;
		}
		const file = this.load(found);
		if (typeof file !== "string") return file;
		if (mode !== "optional" || file !== NOT_THERE) this.unread(found, file, state.line);
		return undefined;
	}

	/** The file, or why it can't be read. */
	private load(abs: string): ResolvedTarget | string {
		this.opened.add(abs);
		const known = this.cache.get(abs);
		if (known !== undefined) return known;
		const result = this.loadFresh(abs);
		this.cache.set(abs, result);
		return result;
	}

	private loadFresh(abs: string): ResolvedTarget | string {
		const bytes = this.probe?.readFile(abs);
		if (bytes === undefined) return NOT_THERE;
		if (bytes.length > (this.options.maxFileBytes ?? MAX_FILE_BYTES)) return "file is over the size cap";
		if (bytes.includes(0)) return "file is binary";
		if (this.totalBytes + bytes.length > (this.options.maxTotalBytes ?? MAX_TOTAL_BYTES))
			return "total scan size cap reached";
		this.totalBytes += bytes.length;
		return {
			origin: abs,
			path: abs,
			source: bytes.toString("utf8"),
			hash: createHash("sha256").update(bytes).digest("hex"),
		};
	}
}

/** The code of a notebook. */
function cellsOf(source: string): string {
	try {
		const { cells } = JSON.parse(source) as { cells?: { cell_type?: string; source?: string | string[] }[] };
		const code = (cells ?? [])
			.filter((c) => c.cell_type === "code")
			.map((c) => [c.source ?? ""].flat().join(""));
		return code.length > 0 ? code.join("\n\n") : source;
	} catch {
		return source;
	}
}

/** The `RUN` lines of a Dockerfile, continued lines and heredocs joined. */
function dockerRuns(source: string): { line: number; text: string; argv?: string[] }[] {
	const out: { line: number; text: string; argv?: string[] }[] = [];
	const lines = source.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const at = i + 1;
		const run = /^\s*(?:ONBUILD\s+)?RUN\s+(.*)$/i.exec(lines[i]);
		if (!run) continue;
		let text = run[1];
		while (/\\\s*$/.test(text) && i + 1 < lines.length) {
			const next = lines[++i];
			text = `${text.replace(/\\\s*$/, "")} ${/^\s*#/.test(next) ? "\\" : next.trim()}`;
		}
		text = text.replace(/^(?:--\w[\w-]*(?:=\S+)?\s+)+/, "");
		const here = /^<<-?(["']?)(\w+)\1\s*$/.exec(text);
		if (here) {
			const body: string[] = [];
			while (++i < lines.length && lines[i].trim() !== here[2]) body.push(lines[i]);
			text = body.join("\n");
		}
		out.push({ line: at, text, argv: execForm(text) });
	}
	return out;
}

/** `RUN ["curl", "x"]` */
function execForm(text: string): string[] | undefined {
	if (!text.startsWith("[")) return undefined;
	try {
		const list = JSON.parse(text) as unknown;
		return Array.isArray(list) && list.every((x) => typeof x === "string") ? list : undefined;
	} catch {
		return undefined;
	}
}

/** The one folder a command runs in, or undefined. */
function cwdOf(state: State): string | undefined {
	return state.cwd.length === 1 && !hasMarker(state.cwd[0]) ? state.cwd[0] : undefined;
}

function viewOf(state: State, stdin: ShellCommand["stdin"]): View {
	const { at } = state;
	return {
		cwd: cwdOf(state),
		stdin: inputOf(stdin),
		origin: at.origin ?? "",
		file: at.file === true,
		line: at.line,
		depth: at.level,
		importRoot: at.importRoot,
		importing: at.importing,
		place: at.place,
		mounts: at.mounts,
		workdir: at.workdir,
		shell: state,
	};
}

function inputOf(stdin: ShellCommand["stdin"]): Input {
	if (!stdin) return { kind: "none" };
	if (stdin.files)
		return stdin.files.length === 1
			? { kind: "file", path: toArg(stdin.files) }
			: { kind: "unknown", files: stdin.files.map((f) => arg(toText(f))) };
	return stdin.text ? { kind: "text", text: stdin.text.map(toText).join("\n") } : { kind: "unknown" };
}

/** Every argument list a command can stand for; past the bound, a word that varies is unknown. */
function waysOf(cmd: ShellCommand): Arg[][] {
	let out: Arg[][] = [[toArg([cmd.path])]];
	for (const a of cmd.args) {
		const each = out.length * a.length > MAX_WAYS ? [arg(OPAQUE)] : a.map((v) => toArg([v]));
		out =
			each.length === 1
				? out.map((o) => (o.push(each[0]), o))
				: out.flatMap((o) => each.map((v) => [...o, v]));
	}
	return out;
}

function environmentOf(env: ShellCommand["env"]): Cmd["env"] {
	return Object.entries(env).flatMap(([name, values]) => values.map((v) => ({ name, value: toText(v) })));
}

const globOf = (pattern: string): RegExp =>
	new RegExp(`^${pattern.replace(/[^\w*]/g, "\\$&").replace(/\*+/g, ".*")}$`);
