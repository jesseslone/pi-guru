/**
 * Commands that run another command: `sudo`, `env`, `timeout`, `uv run`, `xargs`,
 * `find -exec`, `tmux` and the like. {@link unwrap} gives back what they run, so nothing hides behind a
 * wrapper. This is the only list of them: the hard denies, the floors, approvals and the site check all
 * see through a wrapper because the reader does.
 */

import { type Arg, arg, isOpaque, toArg, toValues } from "./argv.ts";
import { cmdRun, fromBatch } from "./batch.ts";
import { type FlagSpec, has, readFlags, valuesOf } from "./flags.ts";
import { fromPowerShell, powerShellRun } from "./powershell.ts";
import { joinWords, words } from "./values.ts";

export interface Unwrapped {
	/** Commands it runs. */
	argvs?: Arg[][];
	/** Shell text it runs. */
	shell?: Arg[];
	env?: { name: string; value: Arg }[];
	/** `env -C dir`, `sudo -D dir`. */
	cwd?: Arg;
	/** What it runs, or where that connects, can't be told. */
	unknown?: string;
	/** Commands it reads as input, so nothing on the line says what runs. */
	unreadable?: string;
	/** Something it puts into each command: the files it found, or the lines of its input. */
	fill?: {
		with: "input" | Arg[];
		mark?: string /** Things inside these folders, not the folders. */;
		under?: true;
	};
	/** The command runs in this shell, so a `cd` in it stays (`command cd x`). */
	inline?: boolean;
}

interface Wrapper extends FlagSpec {
	/** Operands before the command: `timeout 5 cmd`. */
	skip?: number;
	/** `NAME=value` operands before the command. */
	env?: boolean;
	/** The command given to a shell as one string: `nix-shell --run "…"`. */
	string?: string[];
	/** Options that are followed by two values. */
	pairs?: string[];
	inline?: boolean;
}

const list = (s: string): string[] => [...words(s)];

const WRAPPERS: Record<string, Wrapper> = {
	sudo: {
		short: "ughpCrtTUDRa",
		long: list(
			"user group host prompt close-from role type other-user chdir chroot command-timeout auth-type login-class",
		),
		env: true,
	},
	doas: { short: "uC", env: true },
	pkexec: { long: ["user"] },
	env: { short: "uCSP", long: ["unset", "chdir", "split-string"], env: true },
	nohup: {},
	winpty: { inline: true },
	setsid: {},
	nice: { short: "n", long: ["adjustment"] },
	ionice: { short: "cnpPu", long: ["class", "classdata"] },
	time: { short: "fo", long: ["format", "output"], inline: true },
	gtime: { short: "fo", long: ["format", "output"] },
	timeout: { short: "sk", long: ["signal", "kill-after"], skip: 1 },
	gtimeout: { short: "sk", long: ["signal", "kill-after"], skip: 1 },
	command: { inline: true },
	builtin: { inline: true },
	noglob: { inline: true },
	nocorrect: { inline: true },
	exec: { short: "a", inline: true },
	stdbuf: { short: "ioe", long: ["input", "output", "error"] },
	gstdbuf: { short: "ioe", long: ["input", "output", "error"] },
	unbuffer: {},
	chronic: {},
	busybox: {},
	toybox: {},
	corepack: {},
	nlx: {},
	na: {},
	coreutils: {},
	chroot: { long: ["userspec", "groups"], skip: 1 },
	unshare: {
		short: "SGRw",
		long: ["root", "wd", "setuid", "setgid", "propagation", "map-user", "map-group"],
	},
	nsenter: { short: "tSG", long: ["target", "setuid", "setgid"] },
	caffeinate: { short: "tw" },
	arch: { singleDash: true, long: ["arch", "e", "d"] },
	setarch: { skip: 1 },
	linux32: {},
	linux64: {},
	chrt: { short: "TPD", skip: 1 },
	numactl: {
		short: "NmCipP",
		long: list("cpunodebind physcpubind interleave preferred membind"),
	},
	taskset: {},
	prlimit: { short: "p" },
	"systemd-run": {
		short: "HMpEt",
		long: list(
			"host machine unit property description slice uid gid nice working-directory setenv on-active on-boot on-calendar service-type timer-property",
		),
	},
	"systemd-inhibit": { long: ["what", "who", "why", "mode"] },
	"start-stop-daemon": {},
	strace: { short: "aeEIoOpPsSuXb", long: ["output", "trace", "string-limit"] },
	ltrace: { short: "aeEDlnopsuxX" },
	dtruss: { short: "npbt" },
	valgrind: {},
	lldb: { short: "osSbkpnfaWl" },
	rr: {},
	gosu: { skip: 1 },
	"su-exec": { skip: 1 },
	setpriv: { long: list("reuid regid groups inh-caps ambient-caps bounding-set securebits") },
	fakeroot: { short: "lsbi" },
	faketime: { short: "f", skip: 1 },
	sshpass: { short: "pfdP" },
	autossh: { short: "M" },
	"dbus-run-session": { long: ["config-file", "dbus-daemon"] },
	"xvfb-run": {
		short: "enfspw",
		long: list("error-file server-num server-args xauth-protocol wait auth-file"),
	},
	"sandbox-exec": { short: "fpnD" },
	firejail: {},
	bwrap: {
		long: list(
			"proc dev tmpfs mqueue dir chdir unsetenv uid gid hostname cap-add cap-drop args seccomp add-seccomp-fd exec-label file-label block-fd userns pidns info-fd json-status-fd perms size sync-fd lock-file",
		),
		pairs: list(
			"--bind --ro-bind --dev-bind --bind-try --ro-bind-try --dev-bind-try --symlink --setenv --file --bind-data --ro-bind-data --chmod --bind-fd --ro-bind-fd --overlay-src",
		),
	},
	"cross-env": { env: true },
	"cross-env-shell": { env: true, string: ["*"] },
	"env-cmd": { short: "fre", long: ["file", "rc-file", "environments"] },
	dotenv: { short: "evpcf", long: ["file", "quote"] },
	"dotenv-cli": { short: "evpcf" },
	uvx: {
		short: "pw",
		long: ["from", "with", "python", "index-url", "extra-index-url", "default-index", "index"],
	},
	npx: { short: "pw", long: ["package", "workspace", "registry", "cache"] },
	pnpx: { short: "pw", long: ["package"] },
	bunx: { short: "p", long: ["package"] },
	"nix-shell": {
		short: "pAEI",
		long: ["run", "command", "arg", "argstr", "keep"],
		string: ["run", "command"],
	},
	torsocks: {},
	torify: {},
	proxychains: { short: "f" },
	proxychains4: { short: "f" },
	rlwrap: { short: "aAbcCDefFgHlmMnNoOpPqrRsSwWzZ" },
	sem: { short: "jS", long: ["id", "jobs"] },
};

/** `tool run CMD`: these hand over only for the named subcommands. */
const RUN_SUBCOMMANDS: Record<string, { subs: string[]; spec: FlagSpec; string?: string[]; skip?: number }> =
	{
		op: { subs: ["run"], spec: { long: ["env-file", "account"] } },
		doppler: {
			subs: ["run"],
			spec: { short: "pct", long: ["project", "config", "token", "command", "fallback", "mount"] },
			string: ["command"],
		},
		infisical: {
			subs: ["run"],
			spec: { long: ["env", "path", "command", "projectId", "token", "tags"] },
			string: ["command"],
		},
		"aws-vault": {
			subs: ["exec"],
			spec: { short: "dt", long: ["duration", "mfa-token", "region"] },
			skip: 1,
		},
		chamber: { subs: ["exec"], spec: {} },
		teller: { subs: ["run"], spec: { short: "c", long: ["config"] } },
		dotenvx: { subs: ["run"], spec: { short: "fe", long: ["env", "env-file"] } },
		bundle: { subs: ["exec"], spec: {} },
		bundler: { subs: ["exec"], spec: {} },
		rbenv: { subs: ["exec"], spec: {} },
		pyenv: { subs: ["exec"], spec: {} },
		nodenv: { subs: ["exec"], spec: {} },
		fnm: { subs: ["exec"], spec: { long: ["using"] } },
		nvm: { subs: ["exec", "run"], spec: {}, skip: 1 },
		volta: { subs: ["run"], spec: { long: ["node", "npm", "yarn"] } },
		rustup: { subs: ["run"], spec: {}, skip: 1 },
		pipx: { subs: ["run"], spec: { long: ["spec", "python", "pip-args", "index-url"] } },
		uv: {
			subs: ["run"],
			spec: {
				short: "pw",
				long: list(
					"with with-requirements with-editable python extra group only-group package project directory env-file index default-index index-url extra-index-url index-strategy no-group config-file cache-dir color",
				),
			},
		},
		poetry: { subs: ["run"], spec: { short: "CP", long: ["directory", "project"] } },
		pdm: { subs: ["run"], spec: { short: "p", long: ["project"] } },
		hatch: { subs: ["run"], spec: { short: "e", long: ["env"] } },
		rye: { subs: ["run"], spec: {} },
		pipenv: { subs: ["run"], spec: {} },
		pixi: {
			subs: ["run", "exec", "x"],
			spec: { short: "esc", long: list("environment manifest-path spec") },
		},
		conda: { subs: ["run"], spec: { short: "np", long: ["name", "prefix", "cwd"] } },
		mamba: { subs: ["run"], spec: { short: "np", long: ["name", "prefix"] } },
		micromamba: { subs: ["run"], spec: { short: "np", long: ["name", "prefix"] } },
		mise: {
			subs: ["exec", "x"],
			spec: { short: "Cc", long: ["cd", "command", "jobs"] },
			string: ["c", "command"],
		},
		rtx: { subs: ["exec", "x"], spec: { short: "Cc", long: ["cd", "command"] }, string: ["c", "command"] },
		asdf: { subs: ["exec"], spec: {} },
		devbox: { subs: ["run"], spec: { short: "ce", long: ["config", "env", "env-file"] } },
		nix: { subs: ["develop", "shell"], spec: { short: "c", long: ["command"] } },
		mix: { subs: ["cmd"], spec: {} },
		composer: { subs: ["exec"], spec: {} },
		coverage: {
			subs: ["run"],
			spec: { long: ["rcfile", "source", "omit", "include", "data-file", "context", "concurrency"] },
		},
		perf: {
			subs: ["record", "stat", "trace"],
			spec: { short: "eopFCacgmMrt", long: ["event", "output", "pid"] },
		},
		"py-spy": {
			subs: ["record", "top"],
			spec: { short: "opdrf", long: ["output", "pid", "duration", "rate"] },
		},
	};

/** Tools whose operands are each a whole command line. */
const COMMAND_LINES: Record<string, FlagSpec & { also?: string[] }> = {
	hyperfine: {
		short: "wrmMpcLDSnN",
		long: list(
			"warmup runs min-runs max-runs prepare cleanup conclude parameter-list parameter-scan parameter-step-size shell command-name export-json export-markdown export-csv export-asciidoc export-orgmode setup time-unit input output style",
		),
		also: ["prepare", "p", "setup", "s", "cleanup", "c", "conclude", "C"],
	},
	concurrently: {
		short: "nclpsr",
		long: list(
			"names prefix-colors prefix prefix-length max-processes success restart-tries restart-after kill-signal default-input-target timestamp-format hide name-separator teardown",
		),
		also: ["teardown"],
	},
	conc: { short: "nclpsr", long: ["names", "prefix-colors", "prefix"] },
};

const XARGS: FlagSpec = {
	short: "InPLsdEaJRS",
	long: list("replace max-args max-procs max-lines max-chars delimiter arg-file eof process-slot-var"),
	stop: true,
};
const PARALLEL: FlagSpec = {
	short: "jSaIdNnLP",
	long: list(
		"jobs sshlogin arg-file delay timeout colsep results joblog retries tmpdir halt load memfree nice",
	),
	stop: true,
};

/** Wrappers the approvals and the sandbox check look for by name. */
export const SANDBOXES = new Set(["sandbox-exec", "bwrap", "firejail"]);

/** Arguments put back together as shell text. */
export function joined(args: readonly Arg[]): Arg {
	return toArg(joinWords(args.map(toValues)));
}

/** The values of options that are a command to run, short or long, joined or not. */
const commandIn =
	(options: RegExp) =>
	(args: Arg[]): Arg[] =>
		args.flatMap((a, i) => {
			const m = options.exec(a.text);
			if (!m) return [];
			const rest = a.text.slice(m[0].length);
			return rest !== "" ? [arg(rest)] : args[i + 1] ? [args[i + 1]] : [];
		});

/** `:!cmd` and `+!cmd`, as vi, less and friends take them. */
const bang = (args: Arg[]): Arg[] =>
	args.flatMap((a) => {
		const m =
			/^\+?:?(?:silent!?\s+)?(?:!|(?:r|read|w|write|terminal|term)\s*!|call\s+system\(["'])(.+?)(?:["']\))?$/.exec(
				a.text,
			);
		return m ? [arg(m[1])] : [];
	});

/** Everyday tools with one option or a bit of script that runs a command. */
const HOOKS: Record<string, (args: Arg[]) => Arg[]> = {
	man: commandIn(/^(?:-P|--pager=?|-H|--html=)/),
	tar: commandIn(
		/^(?:--to-command=?|--checkpoint-action=exec=|--use-compress-program=?|-I|--rsh-command=?|--info-script=?|--new-volume-script=?)/,
	),
	gtar: commandIn(
		/^(?:--to-command=?|--checkpoint-action=exec=|--use-compress-program=?|-I|--rsh-command=?)/,
	),
	bsdtar: commandIn(/^--use-compress-program=?/),
	zip: commandIn(/^(?:-TT|--unzip-command=?)/),
	split: commandIn(/^--filter=?/),
	sort: commandIn(/^--compress-program=?/),
	rg: commandIn(/^(?:--pre=?|--hostname-bin=?)(?!-)/),
	fzf: commandIn(/^--(?:preview|bind=?\S*?execute[\w-]{0,20}\(|with-shell)=?/),
	rsync: commandIn(/^(?:-e|--rsh=?)/),
	vim: bang,
	vi: bang,
	nvim: bang,
	ex: bang,
	view: bang,
	less: bang,
	more: bang,
	expect: (args) =>
		args.flatMap((a) =>
			[...a.text.matchAll(/\b(?:spawn|exec|system)\s+(?:-\w+\s+)*([^;\n]+)/g)].map((m) => arg(m[1])),
		),
	emacs: (args) =>
		args.flatMap((a) =>
			[
				...a.text.matchAll(
					/\(\s*(?:async-)?(?:shell-command|shell-command-to-string|call-process-shell-command|compile)\s+"((?:[^"\\]|\\.)*)"/g,
				),
			].map((m) => arg(m[1].replace(/\\(.)/g, "$1"))),
		),
	// GNU sed: `1e cmd`, and `s/a/b/e`, which runs the result.
	sed: (args) =>
		args.flatMap((a) => {
			const own =
				/(?:^|[;{\n])[ \t]*(?:(?:\d+|\$|\/[^/]*\/)(?:,(?:\d+|\$|\/[^/]*\/))?[ \t]*)?e[ \t]+(\S.*)/.exec(
					a.text,
				);
			const made = /^s([/|#,])(?:(?!\1).)*\1((?:(?!\1).)*)\1[gimpI\d]*e/.exec(a.text);
			return [own?.[1], made?.[2]].flatMap((t) => (t ? [arg(t)] : []));
		}),
};

export const isWrapper = (name: string): boolean =>
	Object.hasOwn(SPECIAL, name) ||
	Object.hasOwn(COMMAND_LINES, name) ||
	Object.hasOwn(RUN_SUBCOMMANDS, name) ||
	Object.hasOwn(WRAPPERS, name);

/** What `argv` runs when it is a wrapper; undefined when it is an ordinary command. */
export function unwrap(name: string, argv: readonly Arg[]): Unwrapped | undefined {
	const args = argv.slice(1);
	const special = Object.hasOwn(SPECIAL, name) ? SPECIAL[name](args) : undefined;
	if (special) return special;
	const hook = Object.hasOwn(HOOKS, name) ? HOOKS[name](args).filter((a) => a.text.trim() !== "") : [];
	if (hook.length > 0) return { shell: hook };
	if (Object.hasOwn(COMMAND_LINES, name)) {
		const spec = COMMAND_LINES[name];
		const f = readFlags(args, spec);
		return {
			shell: [...f.operands.filter((o) => !/^npm:/.test(o.text)), ...valuesOf(f, ...(spec.also ?? []))],
		};
	}
	if (Object.hasOwn(RUN_SUBCOMMANDS, name)) {
		const run = fromSubcommand(name, args);
		if (run) return run;
	}
	if (!Object.hasOwn(WRAPPERS, name)) return undefined;
	const w = WRAPPERS[name];
	const f = readFlags(w.pairs ? withoutPairs(args, w.pairs) : args, { ...w, stop: true });
	if (name === "command" && has(f, "v", "V")) return {};
	const env: Unwrapped["env"] = [];
	let at = w.skip ?? 0;
	if (w.env)
		for (; at < f.operands.length; at++) {
			const pair = assignment(f.operands[at]);
			if (!pair) break;
			env.push(pair);
		}
	if (/^dotenv/.test(name))
		for (const v of valuesOf(f, "v")) {
			const pair = assignment(v);
			if (pair) env.push(pair);
		}
	const rest = f.operands.slice(at);
	const split = name === "env" ? valuesOf(f, "S", "split-string") : [];
	if (split.length > 0) return { shell: [joined([...split, ...rest])], env };
	const code = w.string ? valuesOf(f, ...w.string) : [];
	if (code.length > 0) return { shell: code, env };
	if (w.string?.includes("*") && rest.length > 0) return { shell: [joined(rest)], env };
	const out: Unwrapped = { argvs: rest.length > 0 ? [rest] : [], env, inline: w.inline };
	const moved =
		name === "env"
			? valuesOf(f, "C", "chdir")[0]
			: name === "sudo"
				? valuesOf(f, "D", "chdir")[0]
				: name === "bwrap"
					? valuesOf(f, "chdir")[0]
					: name === "systemd-run"
						? valuesOf(f, "working-directory")[0]
						: undefined;
	if (moved) out.cwd = moved;
	if (/^(?:tor|proxychains)/.test(name)) out.unknown = `${name} sends traffic through another host`;
	if (/^(?:npx|pnpx|bunx)$/.test(name)) {
		// `npx -c "…"` is a shell string.
		const call = args.findIndex((a) => a.text === "-c" || a.text === "--call");
		if (call !== -1 && args[call + 1]) return { shell: [args[call + 1]] };
	}
	return out;
}

function assignment(a: Arg): { name: string; value: Arg } | undefined {
	const m = /^([A-Za-z_]\w*)=/.exec(a.text);
	return m ? { name: m[1], value: toArg(toValues(a).map((v) => v.slice(m[0].length))) } : undefined;
}

/** Drop options that take two values, which the option reader has no notion of. */
function withoutPairs(args: Arg[], names: string[]): Arg[] {
	const out: Arg[] = [];
	for (let i = 0; i < args.length; i++) {
		if (names.includes(args[i].text)) i += 2;
		else out.push(args[i]);
	}
	return out;
}

function fromSubcommand(name: string, args: Arg[]): Unwrapped | undefined {
	const { subs, spec, string, skip = 0 } = RUN_SUBCOMMANDS[name];
	const outer = readFlags(args, { ...spec, stop: true });
	if (!subs.includes(outer.operands[0]?.text)) return undefined;
	const inside = outer.operands.slice(1);
	if (name === "nix") {
		// `nix develop -c cmd args`: everything after the option is the command.
		const at = inside.findIndex((a) => a.text === "-c" || a.text === "--command");
		return at === -1 ? undefined : { argvs: [inside.slice(at + 1)] };
	}
	const f = readFlags(inside, { ...spec, stop: true });
	const all = [...outer.flags, ...f.flags];
	const code = string ? valuesOf({ ...f, flags: all }, ...string) : [];
	if (code.length > 0) return { shell: code };
	const moved = valuesOf({ ...f, flags: all }, "directory", "cd", "cwd", "C")[0];
	let command = f.operands.slice(skip);
	// `mise x node@20 -- cmd`, `chamber exec service -- cmd`: tools come before the dashes.
	const dashes = command.findIndex((a) => a.text === "--");
	if (dashes !== -1) command = command.slice(dashes + 1);
	if (name === "coverage")
		return { argvs: [[arg("python3"), ...(has(f, "m", "module") ? [arg("-m")] : []), ...command]] };
	// `uv run x.py` and `pipx run x.py` hand a file to Python.
	if (/^(?:uv|pipx|pdm|hatch|rye)$/.test(name)) {
		if (has(f, "m", "module")) return { argvs: [[arg("python3"), arg("-m"), ...command]], cwd: moved };
		if (has(f, "s", "script") || /\.pyw?$/.test(command[0]?.text ?? "") || command[0]?.text === "-")
			return { argvs: [[arg("python3"), ...command]], cwd: moved };
	}
	return { argvs: command.length > 0 ? [command] : [], cwd: moved };
}

const FIND_RUNS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** The folders a `find` starts from. */
export function findRoots(args: readonly Arg[]): Arg[] {
	const roots: Arg[] = [];
	for (const a of args) {
		if (/^-[HLPEXdsx]{1,8}$/.test(a.text) && roots.length === 0) continue;
		if (a.text.startsWith("-") || a.text === "(" || a.text === "!") break;
		roots.push(a);
	}
	return roots.length ? roots : [arg(".")];
}

function fromFind(args: Arg[]): Unwrapped {
	const argvs: Arg[][] = [];
	for (let i = 0; i < args.length; i++) {
		if (!FIND_RUNS.has(args[i].text)) continue;
		const start = i + 1;
		while (i < args.length && args[i].text !== ";" && !(args[i].text === "+" && args[i - 1].text === "{}"))
			i++;
		argvs.push(args.slice(start, i));
	}
	return { argvs, fill: { with: findRoots(args), mark: "{}", under: true } };
}

function fromFd(args: Arg[]): Unwrapped {
	const at = args.findIndex((a) => /^(?:-x|-X|--exec|--exec-batch)$/.test(a.text));
	if (at === -1) return {};
	const end = args.findIndex((a, i) => i > at && a.text === ";");
	const command = args.slice(at + 1, end === -1 ? undefined : end);
	const before = readFlags(args.slice(0, at), {
		short: "tedESjcgo",
		long: list(
			"type extension max-depth min-depth exact-depth exclude size changed-within changed-before owner threads color base-directory search-path",
		),
	});
	const roots = [...before.operands.slice(1), ...valuesOf(before, "search-path", "base-directory")];
	const marked = command.some((a) => /\{[/.]*\}/.test(a.text));
	return {
		argvs:
			command.length > 0
				? [
						command.map((a) =>
							/\{[/.]+\}/.test(a.text) ? toArg(toValues(a).map((v) => v.replace(/\{[/.]+\}/g, "{}"))) : a,
						),
					]
				: [],
		fill: { with: roots.length > 0 ? roots : [arg(".")], mark: marked ? "{}" : undefined, under: true },
	};
}

function fromXargs(args: Arg[]): Unwrapped {
	const f = readFlags(args, XARGS);
	if (f.operands.length === 0) return {};
	const mark = valuesOf(f, "I", "replace", "J")[0]?.text ?? (has(f, "i", "replace") ? "{}" : undefined);
	return { argvs: [f.operands], fill: { with: "input", mark } };
}

function fromParallel(args: Arg[]): Unwrapped {
	const f = readFlags(args, PARALLEL);
	const end = f.operands.findIndex((a) => /^:{3,4}\+?$/.test(a.text));
	const command = end === -1 ? f.operands : f.operands.slice(0, end);
	const given = end === -1 || !/^:::/.test(f.operands[end].text) ? [] : f.operands.slice(end + 1);
	const remote = has(f, "S", "sshlogin") ? "parallel runs commands on other machines" : undefined;
	// With no command, each argument is one.
	if (command.length === 0)
		return given.length > 0 && !/^::::/.test(f.operands[end].text)
			? { shell: [joined(given), ...given.filter((g) => /\s/.test(g.text))], unknown: remote }
			: { unknown: remote, unreadable: "parallel runs commands it reads as input" };
	const marked = command.some((a) => /\{[^{}\s]*\}/.test(a.text));
	const items = given.length > 0 && !/^::::/.test(f.operands[end].text) ? given : undefined;
	const argv = command.map((a) =>
		/\{[^{}\s]*\}/.test(a.text) ? toArg(toValues(a).map((v) => v.replace(/\{[^{}\s]*\}/g, "{}"))) : a,
	);
	return {
		// One argument is a command line; several are a command and its arguments.
		...(argv.length === 1 && /\s/.test(argv[0].text) ? { shell: argv } : { argvs: [argv] }),
		unknown: remote,
		fill: items
			? { with: [toArg(items.flatMap(toValues))], mark: marked ? "{}" : undefined }
			: { with: "input", mark: marked ? "{}" : undefined },
	};
}

/** `-c "text"` or an argument list after some operands: `su`, `script`, `flock`. */
const textOr =
	(spec: FlagSpec, skip: number | undefined): Special =>
	(args) => {
		const f = readFlags(args, { ...spec, stop: skip !== undefined });
		const code = valuesOf(f, "c", "command", "session-command");
		if (code.length > 0) return { shell: code };
		if (skip === undefined) return undefined;
		const rest = f.operands.slice(skip);
		if (rest[0]?.text === "-c") return { shell: rest.slice(1, 2) };
		return { argvs: rest.length > 0 ? [rest] : [] };
	};

const TMUX_RUNS =
	/^(?:new(?:-session)?|neww|new-window|splitw|split-window|respawnp|respawn-pane|respawnw|respawn-window|popup|display-popup|run|run-shell|if|if-shell|pipep|pipe-pane|bind|bind-key|set-hook|confirm|confirm-before)$/;

/** Which options of each take a value. */
const TMUX_VALUES: [RegExp, string][] = [
	[/^new(?:-session)?$/, "ceFfnstxy"],
	[/^(?:neww|new-window|respawn)/, "ceFnt"],
	[/^split/, "ceFltp"],
	[/^(?:popup|display-popup)$/, "bcdehsSTtwxy"],
	[/^(?:bind|bind-key)$/, "NT"],
	[/./, "dtcp"],
];

/** tmux: sessions, windows and keys typed into a pane all end up as shell text. */
function fromTmux(args: Arg[]): Unwrapped | undefined {
	const top = readFlags(args, { short: "cfLST", stop: true });
	const shell: Arg[] = [...valuesOf(top, "c")];
	// `\;` separates tmux commands.
	const parts: Arg[][] = [[]];
	for (const a of top.operands) {
		if (a.text === ";" || a.text === "\\;") parts.push([]);
		else parts[parts.length - 1].push(a);
	}
	for (const [sub, ...rest] of parts) {
		if (!sub) continue;
		if (/^send(?:-keys)?$/.test(sub.text)) {
			const f = readFlags(rest, { short: "Nt" });
			const typed = f.operands.filter((a) => !/^(?:Enter|C-[a-z]|Escape|Tab|Space|BSpace)$/.test(a.text));
			if (typed.length > 0) shell.push(joined(typed));
		} else if (TMUX_RUNS.test(sub.text)) {
			const f = readFlags(rest, { short: TMUX_VALUES.find(([re]) => re.test(sub.text))?.[1], stop: true });
			if (f.operands.length > 0) shell.push(joined(f.operands));
		}
	}
	return shell.length > 0 ? { shell } : undefined;
}

function fromScreen(args: Arg[]): Unwrapped | undefined {
	const f = readFlags(args, { short: "cehpstST", stop: true });
	const at = f.operands.findIndex((a) => /^(?:stuff|exec|screen)$/.test(a.text));
	if (has(f, "X") && at !== -1)
		return {
			shell: [
				joined(
					f.operands.slice(at + 1).map((a) => toArg(toValues(a).map((v) => v.replace(/\\n|\^M/g, "\n")))),
				),
			],
		};
	return f.operands.length > 0 && !has(f, "X", "r", "ls", "list") ? { argvs: [f.operands] } : undefined;
}

/** `git -c alias.x='!cmd' x`, `rebase -x`, `submodule foreach`, `bisect run`: git running a command. */
function fromGit(args: Arg[]): Unwrapped | undefined {
	const top = readFlags(args, {
		short: "Cc",
		long: ["git-dir", "work-tree", "namespace", "super-prefix", "config-env", "exec-path"],
		stop: true,
	});
	const shell: Arg[] = [];
	const argvs: Arg[][] = [];
	const setting = (key: string, value: Arg): void => {
		const k = key.toLowerCase();
		if (!GIT_COMMAND_KEY.test(k)) return;
		if (k.startsWith("alias.") && !value.text.startsWith("!")) {
			argvs.push([arg("git"), ...value.text.split(/\s+/).map(arg)]);
			return;
		}
		if (k === "core.fsmonitor" && /^(?:true|false)$/.test(value.text)) return;
		if (k.startsWith("credential.") && !/^[!/]/.test(value.text)) return;
		shell.push(toArg(toValues(value).map((v) => v.replace(/^!/, ""))));
	};
	const pair = (v: Arg): void => {
		const eq = v.text.indexOf("=");
		if (eq > 0) setting(v.text.slice(0, eq), toArg(toValues(v).map((x) => x.slice(x.indexOf("=") + 1))));
	};
	for (const v of valuesOf(top, "c")) pair(v);
	const [sub, ...rest] = top.operands;
	const options = (spec: FlagSpec, ...names: string[]): Arg[] =>
		valuesOf(readFlags(rest, { ...spec, abbreviates: true }), ...names);
	switch (sub?.text) {
		case "submodule": {
			const f = readFlags(rest, { stop: true });
			if (f.operands[0]?.text === "foreach") {
				const line = readFlags(f.operands.slice(1), { stop: true }).operands;
				if (line.length > 0) shell.push(joined(line));
			}
			break;
		}
		case "rebase":
			shell.push(
				...options({ short: "xsX", long: ["exec", "onto", "strategy", "strategy-option"] }, "x", "exec"),
			);
			break;
		case "bisect":
			if (rest[0]?.text === "run") argvs.push(rest.slice(1));
			break;
		case "difftool":
			shell.push(...options({ short: "xt", long: ["extcmd", "tool"] }, "x", "extcmd"));
			break;
		case "filter-branch":
			for (const [i, a] of rest.entries())
				if (/-filter$/.test(a.text) && rest[i + 1]) shell.push(rest[i + 1]);
			break;
		case "grep":
			for (const a of rest) {
				const pager = /^(?:-[a-zA-Z]*?O|--op[a-z-]*=)([\s\S]+)$/.exec(a.text);
				if (pager) shell.push(arg(pager[1]));
			}
			break;
		case "clone":
			for (const v of options(
				{ short: "bcjou", long: ["branch", "origin", "config", "depth", "jobs"] },
				"c",
				"config",
			))
				pair(v);
			shell.push(...options({ short: "bcjou", long: ["upload-pack"] }, "u", "upload-pack"));
			break;
		case "fetch":
		case "push":
		case "pull":
		case "ls-remote":
		case "archive":
			shell.push(
				...options(
					{ short: "ojX", long: ["upload-pack", "receive-pack", "exec", "repo", "remote"] },
					"upload-pack",
					"receive-pack",
					"exec",
				),
			);
			break;
		case "config": {
			const f = readFlags(rest, {
				short: "ft",
				long: ["file", "blob", "type", "default", "comment", "value", "url"],
			});
			const ops = f.operands[0]?.text === "set" ? f.operands.slice(1) : f.operands;
			if (ops.length >= 2 && !/^(?:get|unset|list)$/.test(ops[0].text)) setting(ops[0].text, ops[1]);
			break;
		}
	}
	for (const a of top.operands) {
		const helper = /^ext::([\s\S]*)$/.exec(a.text);
		if (helper) shell.push(arg(helper[1].replace(/%[sSGVu]/g, "").replace(/% /g, " ")));
	}
	return shell.length > 0 || argvs.length > 0 ? { shell, argvs } : undefined;
}

/** git settings whose value is a command git runs. */
export const GIT_COMMAND_KEY =
	/^(?:core\.(?:sshcommand|editor|pager|fsmonitor|askpass|gitproxy)|sequence\.editor|gpg\.(?:.*\.)?program|credential\.(?:.*\.)?helper|diff\.(?:.*\.)?(?:external|command|textconv)|merge\..*\.driver|mergetool\..*\.cmd|difftool\..*\.cmd|filter\..*\.(?:clean|smudge|process)|alias\..*|remote\..*\.(?:uploadpack|receivepack|vcs)|pager\..*|interactive\.difffilter|trailer\..*\.(?:command|cmd)|browser\..*\.cmd|man\..*\.cmd)$/;

/** `npm exec`, `pnpm dlx`, `yarn dlx`, `bun x`. */
function fromPackageManager(args: Arg[]): Unwrapped | undefined {
	const spec = {
		short: "CFwp",
		long: list("prefix dir cwd filter workspace registry package loglevel cache"),
	};
	const top = readFlags(args, { ...spec, stop: true });
	const [sub, ...rest] = top.operands;
	// `yarn node x.js` is node with yarn's module lookup.
	if (sub?.text === "node") return { argvs: [top.operands] };
	if (sub?.text === "explore") {
		const at = rest.findIndex((a) => a.text === "--");
		return at === -1 ? undefined : { argvs: [rest.slice(at + 1)] };
	}
	if (!/^(?:exec|x|dlx)$/.test(sub?.text ?? "")) return undefined;
	const call = args.findIndex((a) => a.text === "-c" || a.text === "--call" || a.text === "--shell-mode");
	if (call !== -1 && args[call + 1]) return { shell: [args[call + 1]] };
	const inner = readFlags(rest, { ...spec, stop: true });
	const dir = valuesOf({ ...top, flags: [...top.flags, ...inner.flags] }, "prefix", "dir", "cwd", "C")[0];
	return { argvs: inner.operands.length > 0 ? [inner.operands] : [], cwd: dir };
}

type Special = (args: Arg[]) => Unwrapped | undefined;

/** Code of another shell, once it reads as this one's. */
const translated = (code: string, text: string | undefined): Unwrapped | undefined =>
	text === undefined
		? undefined
		: {
				shell: [arg(text)],
				...(isOpaque(code) ? { unreadable: "the command runs text that is only known at run time" } : {}),
			};
const fromPwsh =
	(name: string): Special =>
	(args) => {
		const code = powerShellRun(name, args)?.code;
		return code && translated(code.text, fromPowerShell(code.text));
	};

const SPECIAL: Record<string, Special> = {
	powershell: fromPwsh("powershell"),
	pwsh: fromPwsh("pwsh"),
	cmd: (args) => {
		const { code } = cmdRun(args);
		return code && translated(code.text, fromBatch(code.text));
	},
	find: fromFind,
	gfind: fromFind,
	fd: fromFd,
	fdfind: fromFd,
	xargs: fromXargs,
	gxargs: fromXargs,
	parallel: fromParallel,
	watch: (args) => {
		const f = readFlags(args, { short: "nq", long: ["interval", "equexit"], stop: true });
		if (f.operands.length === 0) return {};
		return has(f, "x", "exec") ? { argvs: [f.operands] } : { shell: [joined(f.operands)] };
	},
	su: textOr(
		{ short: "cgGsw", long: ["command", "session-command", "group", "shell", "whitelist-environment"] },
		undefined,
	),
	runuser: (args) => {
		const spec = { short: "cgGswu", long: list("command session-command group shell user") };
		const f = readFlags(args, { ...spec, stop: true });
		return textOr(spec, has(f, "u", "user") ? 0 : 1)(args);
	},
	script: textOr(
		{ short: "cEItTmoOB", long: ["command", "echo", "log-in", "log-out", "log-io", "log-timing"] },
		1,
	),
	flock: textOr({ short: "wEc", long: ["timeout", "conflict-exit-code", "command"] }, 1),
	direnv: (args) => (args[0]?.text === "exec" ? { argvs: [args.slice(2)] } : undefined),
	entr: (args) => {
		const f = readFlags(args, { stop: true });
		if (f.operands.length === 0) return {};
		return has(f, "s")
			? { shell: [joined(f.operands)] }
			: { argvs: [f.operands], fill: { with: [arg(".")], mark: "/_", under: true } };
	},
	watchexec: (args) => {
		const f = readFlags(args, {
			short: "wefdisSN",
			long: list("watch exts filter debounce ignore shell signal"),
			stop: true,
		});
		return f.operands.length > 0 ? { shell: [joined(f.operands)] } : {};
	},
	taskset: (args) => {
		const f = readFlags(args, { short: "", stop: true });
		// `taskset -c 0,1 cmd` and `taskset 0x3 cmd`: the mask is the first operand either way.
		return { argvs: f.operands.length > 1 ? [f.operands.slice(1)] : [] };
	},
	"start-stop-daemon": (args) => {
		const spec = {
			short: "xapnucgds",
			long: list("exec startas pidfile name user chuid group chdir signal retry"),
		};
		const f = readFlags(args, spec);
		const program = valuesOf(f, "startas", "a", "exec", "x")[0];
		return program ? { argvs: [[program, ...f.operands]] } : undefined;
	},
	nodemon: (args) => {
		const f = readFlags(args, {
			short: "wexid",
			long: list("watch ext exec ignore delay signal config"),
			stop: true,
		});
		const exec = valuesOf(f, "x", "exec");
		if (exec.length === 0) return undefined;
		return { shell: exec.map((e) => joined([e, ...f.operands])) };
	},
	tmux: fromTmux,
	screen: fromScreen,
	git: fromGit,
	npm: fromPackageManager,
	pnpm: fromPackageManager,
	yarn: fromPackageManager,
	bun: fromPackageManager,
	gdb: (args) => {
		const at = args.findIndex((a) => a.text === "--args" || a.text === "-args");
		return at === -1 ? undefined : { argvs: [args.slice(at + 1)] };
	},
	osascript: (args) => {
		const shell = args.flatMap((a) =>
			[...a.text.matchAll(/do shell script\s{1,9}"((?:[^"\\]|\\.){1,5000})"/gi)].map((m) =>
				arg(m[1].replace(/\\(.)/g, "$1")),
			),
		);
		return shell.length > 0 ? { shell } : undefined;
	},
};
