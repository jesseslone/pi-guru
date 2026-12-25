/**
 * The one shell reader. It walks parsed shell text in the order it runs and hands
 * on every simple command, with its words resolved as far as they can be without running anything. It
 * follows `cd`, assignments, loops, functions, traps, substitutions, pipes, heredocs, and commands that
 * run other commands (`wrappers.ts`). Every check reads its result: the hard denies, self-protection, the
 * floors, the site check, the script scan, the same-message check, approvals and reconsider.
 *
 * A {@link ReaderHost} is told about each command as it is reached. The scan engine is the one there is:
 * it opens the files a command runs and has them read here too, so a script means what it would mean typed.
 *
 * Text that cannot be known is a marker inside the word rather than a failure (`values.ts`). Whatever
 * cannot be read at all (a parse error, a command name built at run time, text past the limits) lands in
 * `unresolved`, and so does running out of the {@link Budget}: it never hangs and never reads as clean.
 */

import type { AssignmentPrefix, Command, Node, Redirect, Statement, Word, WordPart } from "unbash";
import { onWindows } from "../disk-path.ts";
import { Budget } from "../scan/budget.ts";
import { fromText, toArg, toText, toValues } from "./argv.ts";
import { outputOf } from "./outputs.ts";
import { parseShell } from "./parse.ts";
import { SHELLS, shellRun } from "./shell-args.ts";
import {
	balanced,
	baseName,
	cap,
	cross,
	expandBraces,
	GLOB_STAR,
	globs,
	hasMarker,
	joinWords,
	MAX_ALTS,
	resolveIn,
	SPLIT,
	splitFields,
	strip,
	TOKEN,
	trimNewlines,
	UNKNOWN,
	union,
	type Values,
	words,
} from "./values.ts";
import { isWrapper, type Unwrapped, unwrap } from "./wrappers.ts";

export interface ShellRedirect {
	operator: string;
	target: Values;
	/** The number in `2> file`. */
	fd?: number;
}

/** What a command reads on stdin: known text, or named files; neither when it can't be told. */
export interface Stdin {
	text?: Values;
	files?: string[];
	/** Names of the commands it comes from. */
	from?: ReadonlySet<string>;
}

/** Where in the call a command is. */
export interface At {
	/** The file or label its text came from; undefined for the typed command itself. */
	origin?: string;
	/** That text is a file or a recipe in one, rather than text on the command line. */
	file?: boolean;
	/** 1-based line in that text. */
	line: number;
	/** How many scripts deep. */
	level: number;
	/** A remote or containerised command doesn't touch this machine's files. */
	place: "here" | "remote" | "container";
	/** `docker run -v host:inside` mounts. */
	mounts?: { from: string; to: string }[];
	/** The folder a command in a container starts in (`docker run -w`), and the one here it stands for. */
	workdir?: { here: string; inside?: string };
	/** The running script's own path, for `$0`. */
	script?: string;
	/** Directory of the program that started, where Python looks for modules. */
	importRoot?: string;
	/** Set while opening a module for a program that is already running. */
	importing?: boolean;
	lineOf?: (pos: number) => number;
}

export interface ShellCommand {
	/** Lower-cased base name (`/bin/RM` is `rm`); empty for a bare redirect. */
	name: string;
	/** The name as resolved, with any folder. */
	path: string;
	args: Values[];
	/** `NAME=value` in front of this command, or given to `env`. */
	env: Record<string, Values>;
	redirects: ShellRedirect[];
	/** Folders the command may run in; may hold markers. */
	cwd: string[];
	/** Outer commands that run this one (`sudo`, `env`, `xargs`, …). */
	wrappers: string[];
	stdin?: Stdin;
	at: At;
	/** Names of the commands in its own substitutions: `sh -c "$(curl …)"`, `bash <(curl …)`. */
	fed?: ReadonlySet<string>;
	/** The first command its output is piped to. */
	to?: ShellCommand;
	/** In a function nothing was seen to call. */
	maybe?: boolean;
}

/** Something that could not be read, and where. */
export interface Unresolved {
	reason: string;
	at: At;
}

export interface ShellReading {
	commands: ShellCommand[];
	/** Why part of it could not be read. Empty when all of it could. */
	unresolved: Unresolved[];
	/** Every variable assignment seen, exported or not. */
	assigned: { name: string; value: Values; at: At }[];
	/** Holds a substitution, an assignment or a function, so its words are not the whole story. */
	indirect: boolean;
}

export interface ShellContext {
	cwd: string;
	home: string;
	tmp?: string;
}

/** Told about each thing the reader reaches, in order. */
export interface ReaderHost {
	command(cmd: ShellCommand, state: State): void;
	/** A wrapper, before what it runs is read. */
	wrapper(cmd: ShellCommand, inner: Unwrapped, state: State): void;
	/** Shell text on the command line of a shell, or on its input. */
	inline(origin: string, text: string, state: State): void;
	assigned(name: string, value: Values, state: State): void;
	/** A redirect to a `/dev/tcp/host/port` path. */
	connects(host: string, state: State): void;
	wrote(path: string, state: State): void;
	unreadable(reason: string, text: string, state: State): void;
}

/** Bounds on one reading. With the time in {@link Budget} they are the only ones. */
const MAX_STEPS = 100_000;
const MAX_DEPTH = 24;
/** Characters of shell text parsed, in all. */
const MAX_SOURCE = 4_000_000;
/** Characters put together out of variables and substitutions, in all. */
const MAX_MADE = 16_000_000;
/** Longest value a variable is followed through. */
const MAX_VALUE = 65_536;
/** Most words in one command or array. */
const MAX_WORDS = 50_000;
const NOTHING_ABSENT: ReadonlySet<string> = new Set();
/** Most words in all commands together: every one of them is looked at by several checks. */
const MAX_ARGUMENTS = 150_000;
/** How often one function may be inside itself before its arguments are taken as unknown. */
const MAX_RECURSION = 3;

interface Func {
	body: Node;
	at: At;
}

export interface State {
	vars: Map<string, Values>;
	/** Arrays, kept element by element for `"${a[@]}"`. */
	arrays: Map<string, Values[]>;
	/** `declare -n R=H`: R stands for H. */
	refs: Map<string, string>;
	cwd: string[];
	oldCwd: string[];
	dirs: string[][];
	/** Every body a name may have; null when it may also not be a function. */
	funcs: Map<string, (Func | null)[]>;
	aliases: Map<string, Values>;
	positional: Values[] | undefined;
	/** Variables of a script that hold an argument it was not given. */
	absent: ReadonlySet<string>;
	stdin: Stdin | undefined;
	at: At;
}

export const clone = (s: State): State => ({
	...s,
	vars: new Map(s.vars),
	arrays: new Map(s.arrays),
	refs: new Map(s.refs),
	funcs: new Map(s.funcs),
	aliases: new Map(s.aliases),
	dirs: [...s.dirs],
});

/** After a point only one of two ways may have reached: anything either way left behind. */
function mergeInto(target: State, other: State): void {
	for (const [k, v] of other.vars) {
		const own = target.vars.get(k);
		if (own !== v) target.vars.set(k, own ? union(own, v) : v);
	}
	for (const [k, v] of other.arrays) if (!target.arrays.has(k)) target.arrays.set(k, v);
	for (const name of new Set([...target.funcs.keys(), ...other.funcs.keys()])) {
		const all = [...(target.funcs.get(name) ?? [null]), ...(other.funcs.get(name) ?? [null])];
		target.funcs.set(name, [...new Set(all)]);
	}
	if (target.cwd !== other.cwd) target.cwd = union(target.cwd, other.cwd);
}

/** Names that must not be hidden behind a variable on the command line, even one that can be read. */
const HIDDEN_RISK = words(
	"rm mv dd shred unlink truncate chmod chown sudo doas su curl wget nc ncat ssh scp rsync tee ln eval source launchctl crontab pi find xargs",
);
/** What a runner nobody listed may be handed: enough to look at the rest of its line as a command. */
const RUNNABLE = words(
	`rm mv cp ln tee dd shred chmod chown truncate sudo doas eval find xargs env pi curl wget ssh scp sftp rsync nc ncat netcat
	telnet socat dig nslookup host ping git gh docker psql mysql redis-cli mongosh aws gcloud gsutil az node bun deno npm npx pnpm
	yarn ruby perl php python python3 sh bash zsh dash ksh`,
);
/** Tools with subcommands of their own that share a name with one of those. */
const OWN_WORDS =
	/^(?:docker|podman|nerdctl|git|gh|glab|npm|pnpm|yarn|bun|kubectl|oc|helm|brew|apt|apt-get|dnf|yum|pacman|port|pip3?|gem|cargo|go|rustup|conda|mamba|aws|gcloud|gsutil|az|s3cmd|mc|dvc|hg|svn|jj|pm2|vercel|netlify|heroku|fly|flyctl|supabase|firebase|railway|doctl|terraform|ansible|vagrant|multipass|limactl|colima|orb|asdf|mise|nvm|volta|which|type|whence|man|tldr|echo|printf|grep|rg|test|kill|killall|pkill|pgrep|alias|unalias|hash|help|info|say|touch|mkdir|cat|ls|basename|dirname|command|export|declare|local|readonly|typeset|unset|set|return|exit|read|cd|for|function|logger|op|pass|hyperfine|systemctl|service|launchctl|defaults|open|code|vim?|nvim|nano|emacs|less|more|head|tail|sort|uniq|wc|cut|tr|sed|g?awk|jq|yq|diff|cmp|file|stat|du|df|tar|zip|unzip|make|just|task|rake|tmux|screen|crontab|at|batch)$/;

export class Reader {
	readonly commands: ShellCommand[] = [];
	private readonly unresolved: Unresolved[] = [];
	readonly assigned: { name: string; value: Values; at: At }[] = [];
	indirect = false;
	private steps = 0;
	private sourced = 0;
	private made = 0;
	private argued = 0;
	/** {@link ShellCommand.fed} of the command being put together. */
	private fed: ReadonlySet<string> | undefined;
	private over = false;
	private maybe = false;
	private readonly called = new Set<Node>();
	private readonly defined: { func: Func; state: State; from: number }[] = [];
	/** Traps set in the text being read; they run at its end, or at any point before it. */
	private traps: { text: Values; state: State; from: number; w: string[]; depth: number }[] = [];
	private readonly active: Node[] = [];

	constructor(
		readonly ctx: ShellContext,
		private readonly host?: ReaderHost,
		readonly budget: Budget = new Budget(),
	) {}

	/** Read the typed command, and then the functions nothing called. */
	typed(command: string): void {
		const state = this.initial();
		try {
			this.source(command, state, 0);
			this.uncalledFunctions(state);
		} catch {
			this.stop("the command could not be read", state.at);
		}
	}

	/** The commands, without the ones a loop or a function called twice repeats to the letter. */
	private distinct(): ShellCommand[] {
		if (this.commands.length < 200) return this.commands;
		const seen = new Set<string>();
		return this.commands.filter((c) => {
			const { stdin, at } = c;
			const input = stdin && [stdin.files, stdin.text, stdin.from && [...stdin.from]];
			const key = JSON.stringify([
				[c.path, c.args, c.env, c.redirects, c.cwd, c.wrappers, input],
				[at.origin, at.line, at.place, c.maybe, c.to?.path, c.to?.args, c.fed && [...c.fed]],
			]);
			return !seen.has(key) && seen.add(key);
		});
	}

	reading(): ShellReading {
		const seen = new Set<string>();
		return {
			commands: this.distinct(),
			unresolved: this.unresolved.filter((u) => {
				const key = `${u.reason}\0${u.at.origin ?? ""}`;
				return !seen.has(key) && seen.add(key);
			}),
			assigned: this.assigned,
			indirect: this.indirect,
		};
	}

	fail(reason: string, at: At): void {
		// A function in a file that nothing calls does not run, so what it leaves open is no question.
		if (!(this.maybe && at.file)) this.unresolved.push({ reason, at });
	}

	/** Give up on the rest, saying so once. */
	private stop(reason: string, at: At): void {
		if (this.over) return;
		this.over = true;
		this.unresolved.push({ reason, at });
		this.budget.exhaust();
	}

	private spent(at: At): boolean {
		if (this.over) return true;
		if (++this.steps > MAX_STEPS || this.budget.spent()) this.stop("the command is too long to read", at);
		return this.over;
	}

	private initial(): State {
		return {
			vars: new Map(),
			arrays: new Map(),
			refs: new Map(),
			cwd: [this.ctx.cwd],
			oldCwd: [UNKNOWN],
			dirs: [],
			funcs: new Map(),
			aliases: new Map(),
			positional: [],
			absent: NOTHING_ABSENT,
			stdin: undefined,
			at: { line: 1, level: 0, place: "here" },
		};
	}

	/** Parse and walk shell source. Returns what it prints, when that can be known. */
	source(text: string, state: State, depth: number, wrappers: string[] = []): Values | undefined {
		if (this.spent(state.at)) return undefined;
		if (depth > MAX_DEPTH) {
			this.fail("the command is nested too deeply to read", state.at);
			this.host?.unreadable("is nested too deeply to read", "", state);
			return undefined;
		}
		this.sourced += text.length;
		if (this.sourced > MAX_SOURCE) {
			this.stop("the command is too long to read", state.at);
			return undefined;
		}
		const script = parseShell(text);
		if (script.errors && script.errors.length > 0) {
			this.fail("the command could not be parsed", state.at);
			this.host?.unreadable("could not be parsed", text, state);
		}
		const outer = this.traps;
		this.traps = [];
		const out = this.list(script.commands, state, depth, wrappers);
		for (const t of this.traps) {
			// It may fire at any point after it is set, so a variable has any value it was given since.
			this.text(t.text, this.later(t.state, t.from, state), t.depth, t.w);
		}
		this.traps = outer;
		return out;
	}

	/** `then`, with whatever was assigned since. A variable not yet set back then was empty, so harmless. */
	private later(then: State, from: number, end: State): State {
		const s = clone(then);
		const fresh = new Set<string>();
		for (const { name, value } of this.assigned.slice(from)) {
			const own = s.vars.get(name);
			s.vars.set(name, own && (then.vars.has(name) || fresh.has(name)) ? union(own, value) : value);
			fresh.add(name);
		}
		for (const [k, v] of end.arrays) s.arrays.set(k, v);
		for (const [k, v] of end.funcs) if (!s.funcs.has(k)) s.funcs.set(k, v);
		s.cwd = union(then.cwd, end.cwd);
		return s;
	}

	/** Functions that were defined but never called by name still get read, with unknown arguments. */
	private uncalledFunctions(end: State): void {
		this.maybe = true;
		for (const { func, state, from } of [...this.defined]) {
			if (this.called.has(func.body)) continue;
			this.called.add(func.body);
			this.node(func.body, { ...this.later(state, from, end), positional: undefined, at: func.at }, 1, []);
		}
		this.maybe = false;
	}

	private set(state: State, name: string, value: Values, quiet = false): void {
		if (!quiet) this.indirect = true;
		const to = state.refs.get(name) ?? name;
		const kept = value.some((v) => v.length > MAX_VALUE)
			? cap([...new Set(value.map((v) => (v.length > MAX_VALUE ? UNKNOWN : v)))])
			: value;
		state.vars.set(to, kept);
		if (!quiet) this.assigned.push({ name: to, value: kept, at: state.at });
	}

	private list(nodes: Node[], state: State, depth: number, w: string[]): Values | undefined {
		let out: Values | undefined = [""];
		for (const n of nodes) {
			const o = this.node(n, state, depth, w);
			out = out && o ? this.cross(out, o) : undefined;
		}
		return out;
	}

	private node(node: Node, state: State, depth: number, w: string[]): Values | undefined {
		if (this.spent(state.at)) return undefined;
		switch (node.type) {
			case "Statement":
				return this.redirected(
					node.redirects,
					node.command,
					node.background ? clone(state) : state,
					depth,
					w,
				);
			case "Command":
				return this.command(node, state, depth, w);
			case "Pipeline":
				return this.pipeline(node.commands, state, depth, w);
			case "AndOr":
				return this.andOr(node.commands, node.operators, state, depth, w);
			case "Subshell":
				return this.node(node.body, clone(state), depth, w);
			case "BraceGroup":
				return this.node(node.body, state, depth, w);
			case "CompoundList":
				return this.list(node.commands, state, depth, w);
			case "If": {
				this.node(node.clause, state, depth, w);
				const other = clone(state);
				this.node(node.then, state, depth, w);
				if (node.else) this.node(node.else, other, depth, w);
				if (exits(node.then)) replace(state, other);
				else if (!node.else || !exits(node.else)) mergeInto(state, other);
				return undefined;
			}
			case "For":
			case "Select": {
				const values = node.wordlist.length
					? node.wordlist.flatMap((x) => this.word(x, state, depth)).flat()
					: (state.positional?.flat() ?? []);
				this.set(state, node.name.value, values.length ? cap([...new Set(values)]) : [UNKNOWN], true);
				this.loop(() => this.node(node.body, state, depth + 1, w), state, depth);
				return undefined;
			}
			case "While":
				this.loop(
					() => {
						this.node(node.clause, state, depth + 1, w);
						this.node(node.body, state, depth + 1, w);
					},
					state,
					depth,
				);
				return undefined;
			case "ArithmeticFor":
				this.substitutions([node.initialize, node.test, node.update], state, depth);
				this.loop(() => this.node(node.body, state, depth + 1, w), state, depth);
				return undefined;
			case "Case": {
				this.word(node.word, state, depth);
				const before = clone(state);
				let all = false;
				let first = true;
				for (const item of node.items) {
					for (const p of item.pattern) this.word(p, state, depth);
					all ||= item.pattern.some((p) => p.text === "*");
					const branch = clone(before);
					this.node(item.body, branch, depth, w);
					if (exits(item.body)) continue;
					// With a `*` branch one of them always runs, so what was there before is gone.
					if (first && node.items.some((i) => i.pattern.some((p) => p.text === "*"))) replace(state, branch);
					else mergeInto(state, branch);
					first = false;
				}
				if (!all) mergeInto(state, before);
				return undefined;
			}
			case "Function": {
				this.indirect = true;
				const func: Func = { body: node.body, at: state.at };
				state.funcs.set(node.name.value, [func]);
				this.defined.push({ func, state: clone(state), from: this.assigned.length });
				if (node.redirects.length) this.redirected(node.redirects, undefined, state, depth, w);
				return [""];
			}
			case "Coproc":
				return this.redirected(node.redirects, node.body, clone(state), depth, w);
			default:
				// The parser takes an unclosed `((` as arithmetic without complaint.
				if (node.type === "ArithmeticCommand" && (node.body === "" || !balanced(node.body)))
					this.fail("the command could not be parsed", state.at);
				this.substitutions(node, state, depth);
				return [""];
		}
	}

	private pipeline(stages: Node[], state: State, depth: number, w: string[]): Values | undefined {
		if (stages.length === 1) return this.node(stages[0], state, depth, w);
		let { stdin } = state;
		let out: Values | undefined;
		let last = state;
		const starts: number[] = [];
		for (const stage of stages) {
			last = clone(state);
			last.stdin = stdin;
			const from = this.commands.length;
			starts.push(from);
			out = this.node(stage, last, depth, w);
			const names = new Set(stdin?.from);
			for (let i = from; i < this.commands.length; i++) names.add(this.commands[i].name);
			stdin = { text: out, files: this.catFiles(stage, last), from: names };
		}
		for (let i = 0; i + 1 < starts.length; i++) {
			const to = this.commands[starts[i + 1]];
			for (let j = starts[i]; j < starts[i + 1]; j++) this.commands[j].to ??= to;
		}
		// zsh runs the last stage in the shell itself, so `… | read x` sets x there.
		for (const [k, v] of last.vars) {
			const own = state.vars.get(k);
			if (own !== v) state.vars.set(k, own ? union(own, v) : v);
		}
		return out;
	}

	private andOr(
		nodes: Node[],
		operators: string[],
		state: State,
		depth: number,
		w: string[],
	): Values | undefined {
		let before = clone(state);
		let out = this.node(nodes[0], state, depth, w);
		operators.forEach((op, i) => {
			const previous = nodes[i];
			const next = nodes[i + 1];
			if (op === "&&") {
				const skipped = succeeds(previous) ? undefined : clone(state);
				before = clone(state);
				const o = this.node(next, state, depth, w);
				out = out && o ? this.cross(out, o) : undefined;
				if (skipped) mergeInto(state, skipped);
				return;
			}
			// The right side runs when the left failed, so without the folder the left would have entered.
			const failed = clone(state);
			failed.cwd = before.cwd;
			const o = this.node(next, failed, depth, w);
			out = out && o ? this.cross(out, o) : undefined;
			if (!leaves(next)) mergeInto(state, failed);
		});
		return out;
	}

	/** Walk a loop body twice, so a value set late in one round is seen early in the next. */
	private loop(body: () => void, state: State, depth: number): void {
		const before = clone(state);
		const from = this.assigned.length;
		body();
		mergeInto(state, before);
		if (depth < 4 && (this.assigned.length > from || state.cwd !== before.cwd)) {
			body();
			// It may also not have run at all.
			mergeInto(state, before);
		}
	}

	/** A compound command with its own redirects: record them as a command with no name. */
	private redirected(
		redirects: Redirect[],
		body: Node | undefined,
		state: State,
		depth: number,
		w: string[],
	): Values | undefined {
		if (redirects.length === 0) return body ? this.node(body, state, depth, w) : [""];
		const { list, stdin } = this.redirects(redirects, state, depth);
		if (list.length) this.push("", [], {}, list, state, w);
		if (!body) return [""];
		const saved = state.stdin;
		if (stdin) state.stdin = stdin;
		const out = this.node(body, state, depth, w);
		state.stdin = saved;
		return out;
	}

	private redirects(
		redirects: Redirect[],
		state: State,
		depth: number,
	): { list: ShellRedirect[]; stdin: Stdin | undefined } {
		const list: ShellRedirect[] = [];
		let stdin: Stdin | undefined;
		for (const r of redirects) {
			if (r.operator === "<<" || r.operator === "<<-") {
				const text =
					r.body && !r.heredocQuoted ? this.word(r.body, state, depth, true)[0] : [r.content ?? ""];
				stdin = { text };
				continue;
			}
			const process = r.target?.parts?.find((p) => p.type === "ProcessSubstitution");
			if (process?.type === "ProcessSubstitution") {
				this.indirect = true;
				const from = this.commands.length;
				const inner = clone(state);
				const out = process.script ? this.list(process.script.commands, inner, depth + 1, []) : undefined;
				if (r.operator === "<")
					stdin = {
						text: out,
						files: process.script ? this.catFiles(process.script.commands.at(-1), inner) : undefined,
						from: new Set(this.commands.slice(from).map((c) => c.name)),
					};
				continue;
			}
			const target = r.target ? (this.word(r.target, state, depth, r.operator === "<<<")[0] ?? [""]) : [""];
			if (r.operator === "<<<") {
				stdin = { text: target };
				continue;
			}
			if ((r.operator === ">&" || r.operator === "<&") && target.every((t) => /^(?:\d{1,4}-?|-)$/.test(t)))
				continue;
			if (r.operator === "<")
				stdin = { files: target.flatMap((t) => resolveIn(t, state.cwd, this.ctx.home)) };
			if (this.host)
				for (const t of target) {
					const net = /^\/dev\/(?:tcp|udp)\/([^/]*)/.exec(t);
					if (net) this.host.connects(toText(net[1]), state);
					else if (r.operator !== "<" && !t.startsWith("/dev/")) this.host.wrote(toText(t), state);
				}
			list.push({ operator: r.operator, target, fd: r.fileDescriptor });
		}
		return { list, stdin };
	}

	private command(cmd: Command, state: State, depth: number, w: string[]): Values | undefined {
		if (state.at.lineOf) state.at = { ...state.at, line: state.at.lineOf(cmd.pos) };
		const env: Record<string, Values> = {};
		for (const p of cmd.prefix) this.assignment(p, state, depth, cmd.name ? env : undefined);
		if (!cmd.name) {
			const { list, stdin } = this.redirects(cmd.redirects, state, depth);
			if (list.length) this.push("", [], {}, list, state, w, stdin);
			// `$(< file)` prints the file.
			return stdin ? undefined : [""];
		}
		const argv: Values[] = [];
		const start = this.commands.length;
		for (const x of [cmd.name, ...cmd.suffix]) {
			for (const field of this.word(x, state, depth)) argv.push(field);
			if (argv.length > MAX_WORDS) {
				this.stop("the command is too long to read", state.at);
				return undefined;
			}
		}
		const { list, stdin } = this.redirects(cmd.redirects, state, depth);
		if (
			!state.at.file &&
			cmd.name.parts?.some(hasExpansion) &&
			!/^"?\$\{?(?:SHELL|BASH)\}?"?$/.test(cmd.name.text) &&
			argv[0]?.some((n) => HIDDEN_RISK.has(baseName(n)) || SHELLS.has(baseName(n)))
		)
			this.fail("the command name is hidden behind a variable or substitution", state.at);
		const outer = this.fed;
		this.fed =
			this.commands.length > start ? new Set(this.commands.slice(start).map((c) => c.name)) : undefined;
		const out = this.run(argv, env, list, stdin ?? state.stdin, state, depth, w);
		this.fed = outer;
		return out;
	}

	private assignment(p: AssignmentPrefix, state: State, depth: number, env?: Record<string, Values>): void {
		this.indirect = true;
		if (p.indexParts) this.parts(p.indexParts, state, depth, true);
		const items = p.array?.flatMap((x) => this.word(x, state, depth));
		if (p.name && items) {
			const all = p.append ? [...(state.arrays.get(p.name) ?? []), ...items] : items;
			if (all.length > MAX_WORDS) {
				this.stop("the command is too long to read", state.at);
				return;
			}
			state.arrays.set(p.name, all);
		} else if (p.name && !env && p.index === undefined) state.arrays.delete(p.name);
		const value = items
			? cap([...new Set(items.flat())])
			: p.value
				? (this.word(p.value, state, depth, true)[0] ?? [""])
				: [""];
		if (!p.name) return;
		if (env) {
			env[p.name] = value;
			this.assigned.push({ name: p.name, value, at: state.at });
			return;
		}
		if (p.append && !p.array) {
			const own = state.vars.get(p.name) ?? [UNKNOWN];
			this.set(state, p.name, this.cross(own, value));
		} else if (p.append || p.index !== undefined)
			this.set(state, p.name, union(state.vars.get(p.name) ?? [], value));
		else this.set(state, p.name, value);
		const absent =
			!p.array && !p.append && p.value?.parts?.length === 1 && this.isAbsent(p.value.parts[0], state);
		if (absent !== state.absent.has(p.name)) {
			const names = new Set(state.absent);
			if (absent) names.add(p.name);
			else names.delete(p.name);
			state.absent = names;
		}
		this.host?.assigned(p.name, value, state);
	}

	private push(
		path: string,
		args: Values[],
		env: Record<string, Values>,
		redirects: ShellRedirect[],
		state: State,
		wrappers: string[],
		stdin?: Stdin,
	): ShellCommand {
		const c: ShellCommand = {
			name: baseName(path),
			path,
			args,
			env,
			redirects,
			cwd: state.cwd,
			wrappers,
			stdin: stdin ?? state.stdin,
			at: state.at,
			...(this.fed ? { fed: this.fed } : {}),
			...(this.maybe ? { maybe: true } : {}),
		};
		this.commands.push(c);
		this.argued += args.length;
		if (this.argued > MAX_ARGUMENTS) this.stop("the command is too long to read", state.at);
		return c;
	}

	/** Run one resolved argument list: every name it may have, one after the other. */
	run(
		argv: Values[],
		env: Record<string, Values>,
		redirects: ShellRedirect[],
		stdin: Stdin | undefined,
		state: State,
		depth: number,
		w: string[],
	): Values | undefined {
		if (this.spent(state.at)) return undefined;
		if (depth > MAX_DEPTH) {
			this.fail("the command is nested too deeply to read", state.at);
			this.host?.unreadable("is nested too deeply to read", "", state);
			return undefined;
		}
		const [first, ...args] = argv;
		if (!first) return [""];
		let out: Values | undefined;
		for (const path of first) {
			if (path === "") continue;
			if (hasMarker(baseName(path))) {
				this.fail("the command name is only known at run time", state.at);
				const self = this.push(path, args, env, redirects, state, w, stdin);
				this.host?.command(self, state);
				return undefined;
			}
			out = this.runNamed(path, args, env, redirects, stdin, state, depth, w);
		}
		return first.length === 1 ? out : undefined;
	}

	private runNamed(
		path: string,
		args: Values[],
		env: Record<string, Values>,
		redirects: ShellRedirect[],
		stdin: Stdin | undefined,
		state: State,
		depth: number,
		w: string[],
	): Values | undefined {
		// zsh reads `=rm` as the path of rm.
		if (/^=\w/.test(path)) path = path.slice(1);
		const name = baseName(path);
		if (!w.includes("command") && !w.includes("builtin")) {
			const bodies = state.funcs.get(path);
			if (bodies) {
				let out: Values | undefined;
				for (const f of bodies) if (f) out = this.call(f, args, env, redirects, stdin, state, depth, w);
				if (!bodies.includes(null)) return bodies.length === 1 ? out : undefined;
			}
			// Scripts and `bash -c` ignore aliases unless told otherwise, so the real command is read as well.
			for (const v of state.aliases.get(path) ?? []) {
				const inner = clone(state);
				inner.aliases.delete(path);
				this.text([`${toText(v)} ${args.map((a) => quote(toText(a[0] ?? ""))).join(" ")}`], inner, depth, w);
			}
		}

		// A wrapper's own options decide what it runs, so each way they may read is taken on its own.
		const ways = args.reduce((n, a) => n * a.length, 1);
		if (ways > 1 && ways <= 16 && (SHELLS.has(name) || isWrapper(name))) {
			let all: Values[][] = [[]];
			for (const a of args) all = all.flatMap((o) => a.map((v) => [...o, [v]]));
			for (const one of all) this.runNamed(path, one, env, redirects, stdin, state, depth, w);
			return undefined;
		}

		const self = this.push(path, args, env, redirects, state, w, stdin);
		const argv = [toArg([path]), ...args.map(toArg)];
		const inner = unwrap(name, argv);
		if (inner) {
			this.host?.wrapper(self, inner, state);
			const out = this.wrapped(name, inner, env, stdin, state, depth, w);
			return outputOf(self, this.ctx) ?? out;
		}

		if (SHELLS.has(name)) {
			this.host?.command(self, state);
			return this.shell(name, args, env, stdin, state, depth, w);
		}
		const done = this.builtin(name, args, stdin, state, depth, w);
		if (done) return done.out;
		this.host?.command(self, state);
		if (!OWN_WORDS.test(name) && !isWrapper(name)) {
			// `some-runner rm -rf x`: a command nobody listed that is handed another one to run.
			const at = args.findIndex((a) => !(a[0] ?? "").startsWith("-") && !/^\w+=/.test(a[0] ?? ""));
			if (at !== -1 && args.length > at + 1 && args[at].some((v) => RUNNABLE.has(baseName(v))))
				this.run(args.slice(at), env, [], stdin, clone(state), depth + 1, [...w, name]);
		}
		return outputOf(self, this.ctx);
	}

	private call(
		f: Func,
		args: Values[],
		env: Record<string, Values>,
		redirects: ShellRedirect[],
		stdin: Stdin | undefined,
		state: State,
		depth: number,
		w: string[],
	): Values | undefined {
		const inside = this.active.filter((b) => b === f.body).length;
		if (inside > MAX_RECURSION) return undefined;
		if (redirects.length) this.push("", [], {}, redirects, state, w);
		this.called.add(f.body);
		const saved = { positional: state.positional, stdin: state.stdin, at: state.at };
		state.positional = inside === MAX_RECURSION ? undefined : args;
		state.stdin = stdin;
		state.at = {
			...f.at,
			place: state.at.place,
			mounts: state.at.mounts,
			workdir: state.at.workdir,
			level: state.at.level,
		};
		for (const [k, v] of Object.entries(env)) state.vars.set(k, v);
		this.active.push(f.body);
		const o = this.node(f.body, state, depth + 1, w);
		this.active.pop();
		Object.assign(state, saved);
		return o;
	}

	/** Read what a wrapper runs. */
	private wrapped(
		name: string,
		u: Unwrapped,
		env: Record<string, Values>,
		stdin: Stdin | undefined,
		state: State,
		depth: number,
		w: string[],
	): Values | undefined {
		if (u.unreadable) this.fail(u.unreadable, state.at);
		const innerEnv = { ...env };
		for (const e of u.env ?? []) {
			const value = toValues(e.value);
			innerEnv[e.name] = value;
			this.assigned.push({ name: e.name, value, at: state.at });
		}
		const s = u.inline ? state : clone(state);
		if (u.cwd) this.cd("cd", [toValues(u.cwd)], s);
		const via = [...w, name];
		const argvs = (u.argvs ?? []).filter((a) => a.length > 0);
		const texts = u.shell ?? [];
		let out: Values | undefined;
		if (u.fill) {
			const items = this.filled(u.fill, stdin);
			for (const a of argvs) {
				const argv = a.map(toValues);
				const { mark } = u.fill;
				const full = mark
					? argv.map((x) =>
							cap(x.flatMap((v) => (v.includes(mark) ? items.map((y) => v.split(mark).join(y)) : [v]))),
						)
					: [...argv, items];
				out = this.run(full, innerEnv, [], undefined, clone(s), depth + 1, via);
			}
			for (const t of texts) {
				const { mark } = u.fill;
				const all = toValues(t);
				const full = mark
					? all.flatMap((v) => items.map((y) => v.split(mark).join(y)))
					: all.flatMap((v) => items.map((y) => `${v} ${y}`));
				this.text(cap(full), this.withEnv(s, innerEnv), depth, via);
			}
			return undefined;
		}
		for (const a of argvs) out = this.run(a.map(toValues), innerEnv, [], stdin, s, depth + 1, via);
		for (const t of texts) {
			const inner = this.withEnv(s, innerEnv);
			inner.stdin = stdin;
			out = this.text(toValues(t), inner, depth, via);
		}
		if (argvs.length + texts.length === 0) return [""];
		return argvs.length + texts.length === 1 ? out : undefined;
	}

	/** What another shell process starts with: a function reaches it only when exported. */
	child(state: State): State {
		const s = clone(state);
		for (const [name, bodies] of s.funcs) if (!bodies.includes(null)) s.funcs.set(name, [...bodies, null]);
		return s;
	}

	private withEnv(state: State, env: Record<string, Values>): State {
		const s = clone(state);
		for (const [k, v] of Object.entries(env)) s.vars.set(k, v);
		return s;
	}

	/** What a wrapper puts into the command it runs. */
	private filled(fill: NonNullable<Unwrapped["fill"]>, stdin: Stdin | undefined): Values {
		if (fill.with !== "input") {
			const all = fill.with.flatMap(toValues);
			return cap(fill.under ? all.map((v) => `${v}/${UNKNOWN}`) : all);
		}
		const items = stdin?.text?.flatMap((t) => t.split(/\s+/)).filter((t) => t !== "") ?? [];
		return cap(items.length ? [...new Set(items)] : [UNKNOWN]);
	}

	/** `bash -c text`, or a shell reading commands from its input. A script file is the host's to open. */
	private shell(
		name: string,
		args: Values[],
		env: Record<string, Values>,
		stdin: Stdin | undefined,
		state: State,
		depth: number,
		w: string[],
	): Values | undefined {
		const run = shellRun(args.map(toArg));
		if (!run || run.file) return undefined;
		const text = run.code ? toValues(run.code) : stdin?.text;
		if (!text) {
			if (stdin && !stdin.files) this.fail("a shell runs text that is only known at run time", state.at);
			return undefined;
		}
		const origin = run.code ? "<inline shell>" : "<inline heredoc>";
		let out: Values | undefined;
		for (const v of text) {
			const inner = this.withEnv(this.child(state), env);
			inner.positional = run.args.map(toValues);
			inner.stdin = run.code ? stdin : undefined;
			const source = this.textOf(v, state.at);
			inner.at = {
				...state.at,
				origin: state.at.file ? state.at.origin : origin,
				line: state.at.file ? state.at.line : 1,
				level: state.at.level + 1,
				lineOf: state.at.file ? undefined : lineCounter(source),
			};
			if (run.zero) inner.at.script = toValues(run.zero)[0];
			this.host?.inline(origin, source, inner);
			out = this.source(source, inner, depth + 1, [...w, name]);
		}
		return text.length === 1 ? out : undefined;
	}

	/** Commands that change the shell itself. Undefined when `name` isn't one. */
	private builtin(
		name: string,
		args: Values[],
		stdin: Stdin | undefined,
		state: State,
		depth: number,
		w: string[],
	): { out: Values | undefined } | undefined {
		const flat = args.map((a) => a[0] ?? "");
		const quiet = { out: [""] };
		switch (name) {
			case "eval":
				return { out: this.text(this.joinWords(args), state, depth, [...w, name]) };
			case "trap":
				if (args.length > 1 && flat[0] !== "-" && !/^-[lp]/.test(flat[0]))
					this.traps.push({ text: args[0], state: clone(state), from: this.assigned.length, w, depth });
				return quiet;
			case "alias":
				for (const v of args.flat()) {
					const eq = v.indexOf("=");
					if (eq <= 0) continue;
					this.indirect = true;
					state.aliases.set(v.slice(0, eq), [v.slice(eq + 1)]);
					this.text([v.slice(eq + 1)], clone(state), depth, w);
				}
				return quiet;
			case "unalias":
				for (const a of flat) state.aliases.delete(a);
				return quiet;
			case "printf":
				if (flat[0] !== "-v" || !args[1]) return undefined;
				this.set(
					state,
					flat[1],
					(args.length > 2 &&
						outputOf(
							{
								name,
								path: name,
								args: args.slice(2),
								env: {},
								redirects: [],
								cwd: state.cwd,
								wrappers: [],
								at: state.at,
							},
							this.ctx,
						)) || [UNKNOWN],
				);
				return quiet;
			case "cd":
			case "chdir":
			case "pushd":
				this.cd(name, args, state);
				return quiet;
			case "popd":
				state.cwd = state.dirs.pop() ?? state.oldCwd;
				return quiet;
			case "export":
			case "declare":
			case "typeset":
			case "local":
			case "readonly": {
				const ref = flat.some((a) => /^-[a-zA-Z]*n/.test(a)) && name !== "export" && name !== "readonly";
				for (const v of args.flat()) {
					const m = /^([A-Za-z_]\w{0,200})(\+?)=/.exec(v);
					if (!m) continue;
					const value = [v.slice(m[0].length)];
					if (ref) state.refs.set(m[1], value[0]);
					else {
						this.set(state, m[1], m[2] ? this.cross(state.vars.get(m[1]) ?? [UNKNOWN], value) : value);
						this.host?.assigned(m[1], value, state);
					}
				}
				return quiet;
			}
			case "unset":
				for (const a of flat) {
					state.vars.delete(a);
					state.arrays.delete(a);
					if (flat.includes("-f")) state.funcs.delete(a);
				}
				return quiet;
			case "set": {
				const dd = flat.indexOf("--");
				if (dd >= 0) state.positional = args.slice(dd + 1);
				else if (args.length > 0 && !/^[-+]/.test(flat[0])) state.positional = args;
				return quiet;
			}
			case "shift": {
				const by = args[0] ? Number(flat[0]) : 1;
				state.positional = Number.isInteger(by) ? state.positional?.slice(by) : undefined;
				return quiet;
			}
			case "read":
			case "mapfile":
			case "readarray": {
				const lines = stdin?.text?.flatMap((t) => t.split("\n")).filter((t) => t !== "") ?? [];
				const ifs = state.vars.get("IFS");
				const parts = lines.flatMap((l) => [l, ...splitFields(l, ifs).split(SPLIT).filter(Boolean)]);
				for (const [i, a] of flat.entries())
					if (
						/^[A-Za-z_]\w{0,200}$/.test(a) &&
						!(name === "read" ? /^-[dinNptu]$/ : /^-[dnOsuCc]$/).test(flat[i - 1] ?? "")
					)
						this.set(state, a, parts.length ? cap([...new Set(parts)]) : [UNKNOWN]);
				if (!flat.some((a) => /^[A-Za-z_]\w*$/.test(a)))
					this.set(
						state,
						name === "read" ? "REPLY" : "MAPFILE",
						parts.length ? cap([...new Set(parts)]) : [UNKNOWN],
					);
				return quiet;
			}
			case "getopts":
				if (flat[1]) this.set(state, flat[1], [TOKEN]);
				this.set(state, "OPTARG", [UNKNOWN]);
				return quiet;
		}
		return undefined;
	}

	/** Shell text out of a value, with what is unknown kept as a mark the reader knows again. */
	private textOf(v: string, at: At): string {
		if (v.trim() === UNKNOWN || /^\0/.test(v.trimStart()))
			this.fail("the command runs text that is only known at run time", at);
		else if (v.includes(UNKNOWN) && !at.file)
			this.fail("the command runs text that is only known at run time", at);
		return toText(v).replaceAll(SPLIT, " ");
	}

	/** Read text that a command runs as shell source, in the given state. */
	text(value: Values | undefined, state: State, depth: number, w: string[]): Values | undefined {
		if (!value) return undefined;
		let out: Values | undefined;
		const { lineOf } = state.at;
		if (lineOf) state.at = { ...state.at, lineOf: undefined };
		for (const v of value) out = this.source(this.textOf(v, state.at), state, depth + 1, w);
		if (lineOf) state.at = { ...state.at, lineOf };
		return value.length === 1 ? out : undefined;
	}

	private cd(name: string, args: Values[], state: State): void {
		const target = args.find((a) => !/^-[A-Za-z@-]/.test(a[0] ?? ""));
		const before = state.cwd;
		if (name === "pushd") state.dirs.push(before);
		if (!target) state.cwd = [this.ctx.home];
		else if (target[0] === "-") state.cwd = state.oldCwd;
		else state.cwd = cap([...new Set(target.flatMap((t) => resolveIn(t, before, this.ctx.home)))]);
		if (state.vars.has("CDPATH") && target && !/^[./~]/.test(target[0] ?? "")) state.cwd = [UNKNOWN];
		state.oldCwd = before;
	}

	/** The files a `cat a b` pipeline stage prints, so `cat x.sh | sh` counts as running x.sh. */
	private catFiles(stage: Node | undefined, state: State): string[] | undefined {
		const cmd = stage?.type === "Statement" ? stage.command : stage;
		const last = this.commands.at(-1);
		if (cmd?.type !== "Command" || last?.name !== "cat") return undefined;
		const files = last.args.flat().filter((a) => !a.startsWith("-"));
		return files.length ? files.flatMap((a) => resolveIn(a, state.cwd, this.ctx.home)) : last.stdin?.files;
	}

	// --- words -----------------------------------------------------------

	/** {@link cross}, counting what it makes. */
	private cross(a: Values, b: Values): Values {
		const out = cross(a, b);
		if (out !== a && out !== b) for (const v of b) this.made += v.length * a.length;
		return this.made > MAX_MADE ? [UNKNOWN] : out;
	}

	private joinWords(args: Values[]): Values {
		for (const a of args) for (const v of a) this.made += v.length;
		return this.made > MAX_MADE ? [UNKNOWN] : joinWords(args);
	}

	/** The fields one word expands to. `whole` keeps it as a single field (assignments, heredocs). */
	private word(word: Word, state: State, depth: number, whole = false): Values[] {
		if (this.over) return [[UNKNOWN]];
		const list = whole ? undefined : this.listExpansion(word, state);
		if (list) return list;
		if (!word.parts) return [[fromText(whole ? word.value : globs(word.text, word.value))]];
		if (!whole && word.parts.some((p) => p.type === "BraceExpansion")) {
			const texts = expandBraces(word.text);
			if (texts.length > MAX_ALTS) return [[UNKNOWN]];
			if (texts.length !== 1 || texts[0] !== word.text)
				return texts.flatMap((t) => {
					const cmd = parseShell(`: ${t}`).commands[0]?.command;
					return cmd?.type === "Command"
						? cmd.suffix.flatMap((x) => this.word(x, state, depth))
						: [[UNKNOWN]];
				});
		}
		let joined = this.parts(word.parts, state, depth, whole);
		// `rm -rf "$1"/*` in a script given no argument would come out as the root of the disk, which its author
		// did not write: which folder it means can't be told from here.
		if (
			joined.length === 1 &&
			(joined[0] === "/" || joined[0] === `/${GLOB_STAR}`) &&
			this.isAbsent(word.parts[0], state)
		)
			joined = [UNKNOWN + joined[0]];
		if (this.made > MAX_MADE) {
			this.stop("the command is too long to read", state.at);
			return [[UNKNOWN]];
		}
		if (whole || !joined.some((v) => v.includes(SPLIT))) return [joined];
		const fields: Values[] = [];
		for (const v of joined)
			v.split(SPLIT)
				.filter((f) => f !== "")
				.forEach((f, i) => {
					if (i < MAX_WORDS) fields[i] = joined.length === 1 ? [f] : union(fields[i] ?? [], [f]);
				});
		return fields;
	}

	/** `"$@"` and `"${a[@]}"` standing alone: one field for each element. */
	private listExpansion(word: Word, state: State): Values[] | undefined {
		if (word.parts?.length !== 1) return undefined;
		const outer = word.parts[0];
		const p = outer.type === "DoubleQuoted" && outer.parts.length === 1 ? outer.parts[0] : outer;
		if (p.type === "SimpleExpansion" && (p.text === "$@" || p.text === "$*")) return state.positional;
		if (p.type !== "ParameterExpansion" || p.operator || p.slice || p.replace || p.length || p.indirect)
			return undefined;
		if (p.parameter === "@") return state.positional;
		return p.index === "@" || p.index === "*" ? state.arrays.get(p.parameter) : undefined;
	}

	private parts(parts: WordPart[], state: State, depth: number, quoted: boolean): Values {
		let out: Values = [""];
		for (const p of parts) {
			out = this.cross(out, this.part(p, state, depth, quoted));
			if (this.over) return [UNKNOWN];
		}
		return out;
	}

	private part(p: WordPart, state: State, depth: number, quoted: boolean): Values {
		const field = (a: Values): Values => {
			if (quoted) return a;
			for (const v of a) this.made += v.length;
			return a.map((v) => splitFields(v, state.vars.get("IFS")));
		};
		switch (p.type) {
			case "Literal":
				return [fromText(quoted ? p.value : globs(p.text, p.value))];
			case "SingleQuoted":
			case "AnsiCQuoted":
				return [fromText(p.value)];
			case "DoubleQuoted":
			case "LocaleString":
				return this.parts(p.parts, state, depth, true);
			case "SimpleExpansion":
				return field(this.variable(p.text.slice(1), state));
			case "ParameterExpansion": {
				if (p.indexParts) this.parts(p.indexParts, state, depth, true);
				const operand = p.operand ? (this.word(p.operand, state, depth, true)[0] ?? [""]) : undefined;
				this.substitutions([p.slice, p.replace], state, depth);
				// `${${…}}` and `${(e)x}` are zsh's.
				if (/^\$\{(?:\$\{|\()/.test(p.text)) return [UNKNOWN];
				if (p.length) return [TOKEN];
				if (p.indirect)
					return field(
						cap(
							this.variable(p.parameter, state).flatMap((n) =>
								/^[A-Za-z_]\w*$/.test(n) ? this.variable(n, state) : [UNKNOWN],
							),
						),
					);
				return field(this.parameter(p, operand, state));
			}
			case "CommandExpansion": {
				this.indirect = true;
				if (!p.script) {
					this.fail("a substitution could not be parsed", state.at);
					this.host?.unreadable("has a substitution that could not be parsed", p.inner ?? "", state);
					return [UNKNOWN];
				}
				if (p.script.errors?.length) {
					this.fail("a substitution could not be parsed", state.at);
					this.host?.unreadable("has a substitution that could not be parsed", "", state);
				}
				const inner = clone(state);
				inner.stdin = undefined;
				if (depth > MAX_DEPTH) {
					this.fail("the command is nested too deeply to read", state.at);
					this.host?.unreadable("is nested too deeply to read", "", state);
					return [UNKNOWN];
				}
				const out = this.list(p.script.commands, inner, depth + 1, []);
				return field(out ? out.map(trimNewlines) : [UNKNOWN]);
			}
			case "ProcessSubstitution":
				this.indirect = true;
				if (p.script) this.list(p.script.commands, clone(state), depth + 1, []);
				return ["/dev/fd/63"];
			case "ArithmeticExpansion":
				this.substitutions(p.expression, state, depth);
				return [TOKEN];
			case "ExtendedGlob":
				if (p.parts) this.parts(p.parts, state, depth, quoted);
				return ["\u0001"];
			case "BraceExpansion":
				if (p.parts) this.parts(p.parts, state, depth, quoted);
				return [p.text];
		}
	}

	/** `$1`, `"${1%/}"` or a copy of it, in a script that was given no such argument. */
	private isAbsent(p: WordPart | undefined, state: State): boolean {
		if (!p || !state.at.file) return false;
		if (p.type === "DoubleQuoted") return this.isAbsent(p.parts[0], state);
		const name =
			p.type === "SimpleExpansion"
				? p.text.slice(1)
				: p.type === "ParameterExpansion" &&
						(!p.operator ||
							/^(?:[%#]|:?\?)/.test(p.operator) ||
							(/^:?-$/.test(p.operator) && !p.operand?.value))
					? p.parameter
					: "";
		if (/^[1-9]\d{0,3}$/.test(name))
			return state.positional !== undefined && !state.positional[Number(name) - 1];
		return state.absent.has(name);
	}

	/** Every value a variable may have; undefined when nothing here sets it. */
	valuesOf(name: string, state: State): Values | undefined {
		return state.vars.get(state.refs.get(name) ?? name);
	}

	private variable(name: string, state: State): Values {
		const set = this.valuesOf(name, state);
		if (set) return set;
		// Nested expansions and flags are zsh's; bash has no such name.
		if (!/^(?:\w+|[@*#?$!-])$/.test(name)) return [UNKNOWN];
		if (/^\d{1,4}$/.test(name)) {
			if (name === "0") return [state.at.script ?? TOKEN];
			return state.positional?.[Number(name) - 1] ?? [state.positional ? "" : UNKNOWN];
		}
		switch (name) {
			case "@":
			case "*":
				return state.positional ? this.joinWords(state.positional) : [UNKNOWN];
			case "HOME":
				return [this.ctx.home];
			case "USER":
			case "LOGNAME":
				return [this.ctx.home.slice(this.ctx.home.lastIndexOf("/") + 1)];
			case "PWD":
				return state.cwd;
			case "OLDPWD":
				return state.oldCwd;
			case "TMPDIR":
				return [this.ctx.tmp ?? "/tmp"];
			case "IFS":
				return [" "];
			case "SHELL":
			case "BASH":
				return ["/bin/sh"];
			case "BASH_SOURCE":
				return [state.at.file && state.at.origin ? (state.at.script ?? state.at.origin) : TOKEN];
		}
		const folder = onWindows() ? WINDOWS_FOLDERS[name.toUpperCase()] : undefined;
		if (folder) return [folder(this.ctx)];
		const known = Object.hasOwn(TOOL_FOLDERS, name) ? TOOL_FOLDERS[name] : undefined;
		if (known) return [`${this.ctx.home}/${known}`];
		return TOKEN_VARIABLES.has(name) ? [TOKEN] : [UNKNOWN];
	}

	private parameter(
		p: Extract<WordPart, { type: "ParameterExpansion" }>,
		operand: Values | undefined,
		state: State,
	): Values {
		const value =
			p.parameter === "BASH_SOURCE" && p.index === "0" && state.at.file && state.at.origin
				? [state.at.origin]
				: this.variable(p.parameter, state);
		const known = this.valuesOf(p.parameter, state) !== undefined || !value.includes(UNKNOWN);
		const op = p.operator;
		if (p.slice) {
			const from = Number(p.slice.offset.value);
			const len = p.slice.length ? Number(p.slice.length.value) : undefined;
			if (!(from >= 0) || (len !== undefined && !(len >= 0)) || value.some(hasMarker)) return [UNKNOWN];
			return value.map((v) => v.slice(from, len === undefined ? undefined : from + len));
		}
		if (p.replace) return [UNKNOWN];
		if (!op) return value;
		if (/^:?[-=]$/.test(op)) {
			const fallback = operand ?? [""];
			// Empty counts as unset after a colon, and an argument that was not given is unset.
			const missing = /^\d+$/.test(p.parameter) || op.startsWith(":");
			if (missing && value.every((v) => v === "")) return fallback;
			if (op.endsWith("=") && !known) this.set(state, p.parameter, fallback);
			return known ? union(value, fallback) : fallback;
		}
		if (/^:?\+$/.test(op)) return union([""], operand ?? [""]);
		if (/^:?\?$/.test(op)) return value;
		if (/^(?:%%?|##?)$/.test(op) && operand?.length === 1) return value.map((v) => strip(v, op, operand[0]));
		return value.some((v) => v.includes("/") || v.includes(UNKNOWN)) ? [UNKNOWN] : [TOKEN];
	}

	/** Walk any other parsed shape (tests, arithmetic) for substitutions that would run. */
	private substitutions(node: unknown, state: State, depth: number): void {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) {
			for (const n of node) this.substitutions(n, state, depth);
			return;
		}
		const o = node as Record<string, unknown> & { type?: string };
		if (typeof o.text === "string" && typeof o.value === "string" && o.type === undefined) {
			this.word(o as unknown as Word, state, depth, true);
			return;
		}
		if (o.script && typeof o.script === "object") {
			this.indirect = true;
			this.list((o.script as { commands: Statement[] }).commands, clone(state), depth + 1, []);
			return;
		}
		if (Array.isArray(o.parts)) this.parts(o.parts as WordPart[], state, depth, true);
		// Named one by one: the parser computes some of these on access, so listing keys misses them.
		for (const k of NESTED) this.substitutions(o[k], state, depth);
	}
}

/** The properties of tests, arithmetic and expansions that can hold further words. */
const NESTED =
	"expression left right operand test consequent alternate offset length pattern replacement".split(" ");

/** Variables that hold a short word with no slash in it. */
const TOKEN_VARIABLES = words("? $ ! # - RANDOM SECONDS LINENO UID EUID HOSTNAME PPID EPOCHSECONDS");

/** Folders Windows itself names, wherever this machine keeps them. */
const WINDOWS_FOLDERS: Record<string, ((ctx: ShellContext) => string) | undefined> = {
	TEMP: (c) => c.tmp ?? "/tmp",
	TMP: (c) => c.tmp ?? "/tmp",
	USERPROFILE: (c) => c.home,
	APPDATA: (c) => `${c.home}/AppData/Roaming`,
	LOCALAPPDATA: (c) => `${c.home}/AppData/Local`,
	PROGRAMFILES: () => "/c/Program Files",
	PROGRAMDATA: () => "/c/ProgramData",
	SYSTEMROOT: () => "/c/Windows",
	WINDIR: () => "/c/Windows",
	CD: () => ".",
};

/** Variables a version manager sets to its own folder under home. */
const TOOL_FOLDERS: Record<string, string> = {
	NVM_DIR: ".nvm",
	PYENV_ROOT: ".pyenv",
	RBENV_ROOT: ".rbenv",
	SDKMAN_DIR: ".sdkman",
	CARGO_HOME: ".cargo",
	RUSTUP_HOME: ".rustup",
	BUN_INSTALL: ".bun",
	PNPM_HOME: ".local/share/pnpm",
	XDG_CONFIG_HOME: ".config",
	XDG_CACHE_HOME: ".cache",
	XDG_DATA_HOME: ".local/share",
	XDG_STATE_HOME: ".local/state",
};

// --- helpers --------------------------------------------------------------

function hasExpansion(p: WordPart): boolean {
	if (p.type === "DoubleQuoted" || p.type === "LocaleString") return p.parts.some(hasExpansion);
	return p.type !== "Literal" && p.type !== "SingleQuoted" && p.type !== "AnsiCQuoted";
}

/** Carry on as if only `other` had happened. */
function replace(state: State, other: State): void {
	Object.assign(state, other, { at: state.at, stdin: state.stdin });
}

const quote = (v: string): string => (/^[\w@%+=:,./~*?-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\\''")}'`);

/** Commands before `&&` that can be taken to work, so a `cd` after them counts as done. */
const RELIABLE = words("cd mkdir echo printf true : set export git pwd source . pushd umask touch");
/** After these the next command here isn't reached; after `exit`, nothing is. */
const LEAVES = words("exit return die fail false break continue");
const EXITS = words("exit");

function succeeds(n: Node): boolean {
	return n.type === "Command" && (n.name === undefined || RELIABLE.has(n.name.value));
}

/** Does it end in one of these: `exit`, `{ echo …; exit 1; }` and the like? */
function endsIn(n: Node, names: Set<string>): boolean {
	if (n.type === "Statement") return endsIn(n.command, names);
	if (n.type === "Command") return names.has(n.name?.value ?? "");
	if (n.type === "BraceGroup") return endsIn(n.body, names);
	if (n.type === "CompoundList")
		return n.commands.length > 0 && endsIn(n.commands[n.commands.length - 1], names);
	return false;
}
const leaves = (n: Node): boolean => endsIn(n, LEAVES);
const exits = (n: Node): boolean => endsIn(n, EXITS);

/** Position to 1-based line. */
export function lineCounter(text: string): (pos: number) => number {
	const starts = [0];
	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
	return (pos) => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid] <= pos) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};
}
