/**
 * Which code a command runs: a script file, inline code, whatever arrives on stdin, a
 * module, or a package script. Only arguments are read here; `scan/engine.ts` opens the files.
 */

import { type Arg, arg } from "./argv.ts";
import { cmdRun } from "./batch.ts";
import { type FlagSpec, has, readFlags, valuesOf } from "./flags.ts";
import { powerShellRun } from "./powershell.ts";
import { SHELLS, shellRun } from "./shell-args.ts";
import { words } from "./values.ts";

export type Language = "shell" | "python" | "javascript" | "powershell" | "batch" | "other";

export type Run =
	| { kind: "inline"; lang: Language; code: Arg; args: Arg[]; roots?: Arg[] }
	/** `optional`: nothing is wrong when the file isn't there. `roots`: folders it loads modules from. */
	| { kind: "file"; lang: Language; path: Arg; args: Arg[]; optional?: boolean; roots?: Arg[] }
	/** Code on stdin; nothing runs when there is none. */
	| { kind: "stdin"; lang: Language; args: Arg[] }
	| { kind: "module"; name: Arg; args: Arg[] }
	| {
			kind: "package-script";
			names: string[];
			/** Added to the script's command line. */
			args?: Arg[];
			dir?: Arg;
			optional?: boolean;
			/** The script belongs to other packages of the workspace. */
			elsewhere?: boolean;
			/** What runs when there is no such script. */
			fallback?: Arg[];
	  }
	| { kind: "unknown"; reason: string }
	/** Every file of a kind in a folder; just a note when the folder can't be listed. */
	| { kind: "folder"; path: Arg; pattern: RegExp; lang: Language; what: string }
	/** Code nobody read, with no sign that it connects anywhere: tests, builds, installed programs. */
	| {
			kind: "unread";
			what: string /** Files it loads by their name, unasked: `conftest.py`. */;
			loads?: RegExp;
	  };

const PYTHON = /^(?:i?python|pypy)(?:\d(?:\.\d+)?t?)?$/;

/** What `argv` runs, for the interpreters and package managers; undefined for any other command. */
export function codeRunBy(name: string, args: Arg[]): Run[] | undefined {
	if (SHELLS.has(name)) return shellFiles(args);
	if (PYTHON.test(name)) return pythonRun(args);
	switch (name) {
		case "coverage":
		case "memray":
		case "scalene":
		case "kernprof":
		case "viztracer":
			return pythonUnder(name, args) ?? [];
		case "node":
		case "nodejs":
			return nodeRun(args);
		case "tsx":
		case "ts-node":
		case "ts-node-esm":
		case "vite-node":
		case "babel-node":
		case "esno":
		case "jiti":
			return args[0]?.text === "watch" ? nodeRun(args.slice(1)) : nodeRun(args);
		case "nr":
		case "nrun":
			return args[0] ? packageManagerRun("npm", [arg("run"), ...args]) : [];
		case "ni":
		case "nci":
			return packageManagerRun("npm", [arg("install"), ...args]);
		case "run-s":
		case "run-p":
		case "npm-run-all":
		case "npm-run-all2": {
			// Script names, some with patterns: `run-s clean "build:*"`.
			const f = readFlags(args, { short: "n", long: ["max-parallel", "npm-path"] });
			return f.operands.map((o) => ({
				kind: "package-script",
				names: lifecycle(o.text.split(/\s/, 1)[0]),
			}));
		}
		case "concurrently":
		case "conc":
			return args
				.filter((a) => /^npm:/.test(a.text))
				.map((a) => ({ kind: "package-script", names: lifecycle(a.text.slice(4).split(/\s/, 1)[0]) }));
		case "turbo":
		case "lerna":
		case "nx":
		case "wsrun":
			return taskRun(name, args);
		case "nodemon": {
			const f = readFlags(args, {
				short: "wexid",
				long: ["watch", "ext", "exec", "ignore", "delay"],
				stop: true,
			});
			return f.operands[0] ? [fileRun(f.operands)] : [];
		}
		case "bun":
			return bunRun(args);
		case "deno":
			return denoRun(args);
		case "npm":
		case "pnpm":
		case "yarn":
			return packageManagerRun(name, args);
		case "awk":
		case "gawk":
		case "mawk":
		case "nawk":
			return awkRun(args);
		case "ruby":
		case "irb":
			return otherRun(args, { short: "eIrCEFKxWT", long: [] }, ["e"], ["r"]);
		case "perl":
			return perlRun(args);
		case "php":
			return otherRun(
				args,
				{ short: "rBREFcdfzSt", long: ["run"] },
				["r", "B", "R", "E", "run"],
				[],
				["S", "v", "i", "m", "l"],
			);
		case "lua":
		case "luajit":
			return otherRun(args, { short: "elj" }, ["e"], []);
		case "Rscript":
		case "rscript":
			return otherRun(args, { short: "e" }, ["e"], []);
		case "osascript":
			return otherRun(args, { short: "els" }, ["e"], []);
		case "tclsh":
		case "expect":
			return otherRun(args, { short: "c" }, ["c"], []);
		case "julia":
			return otherRun(
				args,
				{ short: "eEpJtL", long: ["eval", "print", "project"] },
				["e", "E", "eval", "print"],
				["L"],
			);
		case "elixir":
			return otherRun(args, { short: "er" }, ["e"], []);
		case "groovy":
			return otherRun(args, { short: "ec" }, ["e"], []);
		case "pwsh":
		case "powershell":
			return powerShellFile(name, args);
		case "cmd":
			// Text that could be read is the reader's own, as with a shell.
			return cmdRun(args).input
				? [{ kind: "stdin", lang: "batch", args: [] }]
				: [{ kind: "unknown", reason: "what cmd is given to run could not be followed" }];
		case "go":
			return goRun(args);
		case "cargo":
			return cargoRun(args);
		case "at":
		case "batch":
		case "crontab":
			if (args.some((a) => /^-[lrqcd]$/.test(a.text)) || (name === "crontab" && args.length === 0)) return [];
			return [{ kind: "unknown", reason: `${name} schedules commands that are not read` }];
		case "rake":
		case "task":
		case "invoke":
		case "inv":
		case "fab":
		case "mage":
		case "scons":
			if (args.length > 0 && args.every((a) => /^(?:-[TlPV]|--list|--tasks|--version|--help)$/.test(a.text)))
				return [];
			return [{ kind: "unread", what: `the tasks ${name} runs` }];
		case "java":
		case "kotlin":
		case "swift":
		case "dart":
		case "crystal":
		case "nim":
		case "scala":
			return sourceRun(name, args);
		case "zx":
			return nodeRun(args);
		case "hurl":
			return args
				.filter((a) => /\.hurl$/.test(a.text))
				.map((path) => ({ kind: "file", lang: "other", path, args: [] }));
		case "k6":
			return args[0]?.text === "run" ? nodeRun(args.slice(1)) : [];
		case "streamlit":
		case "chainlit":
		case "marimo":
		case "fastapi": {
			const f = readFlags(args, { long: ["host", "port", "server.port", "server.address"] });
			const file = f.operands.find((o) => /\.py$/.test(o.text));
			return file ? [{ kind: "file", lang: "python", path: file, args: [] }] : [];
		}
		default: {
			const what = unreadBy(name, args);
			return what ? [{ kind: "unread", what, loads: loadsOf(name) }] : undefined;
		}
	}
}

function powerShellFile(name: string, args: Arg[]): Run[] {
	if (args.length === 1 && /^-(?:h|help|\?|version)$/i.test(args[0].text)) return [];
	const file = powerShellRun(name, args);
	return file?.file
		? [{ kind: "file", lang: "powershell", path: file.file, args: file.args }]
		: [{ kind: "unknown", reason: "this PowerShell code could not be followed" }];
}

/** Compiled languages that can be handed one source file to run: `java Main.java`, `swift x.swift`. */
function sourceRun(name: string, args: Arg[]): Run[] {
	if (args.every((a) => /^(?:--?(?:version|help|showversion)|-V)$/.test(a.text))) return [];
	const at = args.findIndex((a) => /\.(?:java|kts?|swift|dart|cr|nim|scala|sc)$/.test(a.text));
	if (at !== -1 && !args.slice(0, at).some((a) => /^(?:-jar|-cp|compile|build)$/.test(a.text)))
		return [{ kind: "file", lang: "other", path: args[at], args: args.slice(at + 1) }];
	return [{ kind: "unread", what: `the program ${name} builds or runs` }];
}

const TEST_RUNNERS = words(
	"pytest py.test unittest doctest vitest jest mocha ava tap tape playwright cypress karma rspec phpunit bats tox nox ctest wdio codecept",
);
const BUILDERS = words(
	`cmake ninja meson bazel bazelisk buck2 gradle gradlew mvn mvnw ant sbt mill lein dotnet msbuild xcodebuild webpack vite
	rollup esbuild parcel next nuxt astro remix gatsby ng vue-cli-service turbo nx lerna rush gulp grunt storybook electron-builder
	electron-forge tauri expo react-native metro hugo jekyll eleventy docusaurus mkdocs sphinx-build tsup unbuild`,
);
const SERVERS = words("uvicorn gunicorn hypercorn daphne flask celery alembic rails puma unicorn sidekiq");
const HOOKS = words("pre-commit lefthook husky");

/** Settings that are code, which these tools run on their own. */
function loadsOf(name: string): RegExp {
	if (/^py\.?test$|^unittest$|^doctest$|^tox$|^nox$/.test(name))
		return /(?:^|\/)(?:conftest\.py|noxfile\.py|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml)$/;
	if (/^(?:gradlew?|mvnw?|ant|sbt)$/.test(name))
		return /(?:^|\/)(?:[\w.-]+\.gradle(?:\.kts)?|pom\.xml|build\.(?:xml|sbt))$/;
	if (name === "cmake") return /(?:^|\/)(?:CMakeLists\.txt|[\w.-]+\.cmake)$/;
	return /(?:^|\/)(?:[\w.-]+\.(?:config|setup|conf)\.[cm]?[jt]s|(?:gulpfile|Gruntfile)\.[cm]?[jt]s|\.babelrc(?:\.js)?|\.pre-commit-config\.yaml|\.mocharc\.[cm]?js|mkdocs\.yml)$/;
}

/** What runs without being read when one of these does. */
function unreadBy(name: string, args: Arg[]): string | undefined {
	if (args.length === 1 && /^(?:--version|-[vVh]|--help|version|help)$/.test(args[0].text)) return undefined;
	if (TEST_RUNNERS.has(name)) return `the tests ${name} runs`;
	if (BUILDERS.has(name)) return `the project's build and plugin code that ${name} runs`;
	if (SERVERS.has(name)) return `the application ${name} starts`;
	return HOOKS.has(name) ? `the hooks ${name} runs` : undefined;
}

function langOf(path: string): Language {
	if (/\.(?:py|pyw)$/i.test(path)) return "python";
	if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) return "javascript";
	if (/\.(?:sh|bash|zsh|ksh|command)$/i.test(path)) return "shell";
	if (/\.ps1$/i.test(path)) return "powershell";
	if (/\.(?:bat|cmd)$/i.test(path)) return "batch";
	return "other";
}

function fileRun(operands: Arg[]): Run {
	return { kind: "file", lang: "javascript", path: operands[0], args: operands.slice(1) };
}

/** The language of a file run directly: its `#!` line, else its name, else shell. */
export function languageOfFile(path: string, source: string): Language {
	const bang = /^#!\s*(\S+)(?:\s+(?:-S\s+)?(\S+))?/.exec(source);
	if (bang) {
		const program = (bang[1].endsWith("/env") ? bang[2] : bang[1])?.split("/").pop() ?? "";
		if (SHELLS.has(program)) return "shell";
		if (PYTHON.test(program) || program === "uv") return "python";
		if (/^(?:node|nodejs|bun|deno|tsx|ts-node|zx)$/.test(program)) return "javascript";
		return "other";
	}
	const named = langOf(path);
	return named === "other" && !/\.\w+$/.test(path) ? "shell" : named;
}

/** The files a shell reads. Text given on the line or on its input is the reader's own (`walk.ts`). */
function shellFiles(args: Arg[]): Run[] {
	const run = shellRun(args);
	if (!run) return [];
	const file = (path: Arg, rest: Arg[]): Run => ({ kind: "file", lang: "shell", path, args: rest });
	const out = run.startup.map((p) => file(p, []));
	if (run.file) out.push(file(run.file, run.args));
	else if (run.input) out.push({ kind: "stdin", lang: "shell", args: run.args });
	return out;
}

function pythonRun(args: Arg[]): Run[] {
	for (let i = 0; i < args.length; i++) {
		const t = args[i].text;
		if (t === "-") return [{ kind: "stdin", lang: "python", args: args.slice(i + 1) }];
		if (!t.startsWith("-")) return [{ kind: "file", lang: "python", path: args[i], args: args.slice(i + 1) }];
		if (/^--(?:version|help)/.test(t)) return [];
		if (t.startsWith("--")) {
			if (t === "--check-hash-based-pycs") i++;
			continue;
		}
		for (let at = 1; at < t.length; at++) {
			const letter = t[at];
			if (letter === "V" || letter === "h") return [];
			if (letter !== "c" && letter !== "m" && letter !== "W" && letter !== "X") continue;
			const rest = t.slice(at + 1);
			const value = rest !== "" ? arg(rest) : args[++i];
			if (letter === "W" || letter === "X") break;
			const after = args.slice(i + 1);
			if (!value) return [];
			return [
				letter === "c"
					? { kind: "inline", lang: "python", code: value, args: after }
					: { kind: "module", name: value, args: after },
			];
		}
	}
	return [{ kind: "stdin", lang: "python", args: [] }];
}

/** A Python program run by a tool given as a module or a command: `cProfile -o x main.py`, `coverage run -m app`. */
export function pythonUnder(tool: string, args: Arg[]): Run[] | undefined {
	if (!/^(?:c?[pP]rofile|pdb|trace|coverage|memray|scalene|kernprof|viztracer|debugpy)$/.test(tool))
		return undefined;
	const rest = /^(?:coverage|memray)$/.test(tool)
		? args.slice(args.findIndex((a) => a.text === "run") + 1 || args.length)
		: args;
	const f = readFlags(rest, {
		short: "oscCfm",
		long: [
			"outfile",
			"sort",
			"source",
			"rcfile",
			"include",
			"omit",
			"output",
			"listen",
			"context",
			"data-file",
		],
		stop: true,
	});
	const module = valuesOf(f, "m")[0];
	if (module) return [{ kind: "module", name: module, args: f.operands }];
	const [path, ...more] = f.operands;
	return path ? [{ kind: "file", lang: "python", path, args: more }] : [];
}

const NODE_FLAGS: FlagSpec = {
	short: "rCepT",
	long: [
		"require",
		"import",
		"loader",
		"experimental-loader",
		"conditions",
		"eval",
		"print",
		"env-file",
		"env-file-if-exists",
		"title",
		"input-type",
		"test-name-pattern",
		"test-reporter",
		"test-reporter-destination",
		"run",
		"watch-path",
		"tsconfig",
		"project",
	],
	stop: true,
};

function nodeRun(args: Arg[]): Run[] {
	// `-pe` is print and eval together; the code is the next argument.
	const plain = args.map((a) => (/^-(?:pe|ep)$/.test(a.text) ? arg("-e") : a));
	const f = readFlags(plain, NODE_FLAGS);
	const out: Run[] = [];
	for (const path of valuesOf(f, "r", "require", "import", "loader", "experimental-loader")) {
		if (/^(?:\.|\/|~|\uE000)/.test(path.text)) out.push({ kind: "file", lang: "javascript", path, args: [] });
		else if (/^(?:data|https?):/.test(path.text))
			out.push({ kind: "unknown", reason: "node loads code from a URL" });
	}
	if (has(f, "v", "version", "h", "help", "c", "check", "test", "watch-path") && !has(f, "e", "eval"))
		return out;
	const script = valuesOf(f, "run")[0];
	if (script) return [...out, { kind: "package-script", names: [script.text] }];
	const code = valuesOf(f, "e", "eval", "p", "print");
	if (code.length > 0)
		return [
			...out,
			...code.map((c): Run => ({ kind: "inline", lang: "javascript", code: c, args: f.operands })),
		];
	if (f.operands[0] && f.operands[0].text !== "-") return [...out, fileRun(f.operands)];
	return [...out, { kind: "stdin", lang: "javascript", args: [] }];
}

/** Subcommands of bun that run none of the repository's code (its lifecycle scripts aside). */
const BUN_QUIET =
	/^(?:test|build|pm|create|c|init|upgrade|outdated|publish|link|unlink|patch|why|info|audit|repl)$/;

function bunRun(args: Arg[]): Run[] {
	const f = readFlags(args, {
		short: "ercp",
		long: ["eval", "print", "preload", "require", "config", "cwd", "env-file", "filter"],
		stop: true,
	});
	const code = valuesOf(f, "e", "eval", "p", "print");
	if (code.length > 0) return code.map((c) => ({ kind: "inline", lang: "javascript", code: c, args: [] }));
	const dir = valuesOf(f, "cwd")[0];
	const preload: Run[] = valuesOf(f, "r", "preload", "require").map((path) => ({
		kind: "file",
		lang: "javascript",
		path,
		args: [],
	}));
	let [sub, ...rest] = f.operands;
	if (!sub || BUN_QUIET.test(sub.text)) return preload;
	if (/^(?:install|i|add|a|remove|rm|update|ci)$/.test(sub.text))
		return [...preload, ...installRun(rest, dir)];
	if (sub.text === "run") {
		const inner = readFlags(rest, { long: ["filter", "cwd"], stop: true });
		[sub, ...rest] = inner.operands;
		if (!sub) return preload;
	}
	if (sub.text === "-") return [...preload, { kind: "stdin", lang: "javascript", args: rest }];
	if (/[./]/.test(sub.text) || sub.text.startsWith("\uE000"))
		return [...preload, { kind: "file", lang: "javascript", path: sub, args: rest }];
	return [
		...preload,
		{
			kind: "package-script",
			names: lifecycle(sub.text),
			args: rest,
			dir,
			optional: true,
			fallback: [sub, ...rest],
		},
	];
}

function denoRun(args: Arg[]): Run[] {
	const f = readFlags(args, {
		short: "cLr",
		long: ["config", "import-map", "log-level", "lock", "env-file", "cert", "seed", "location"],
		stop: true,
	});
	const [sub, ...rest] = f.operands;
	if (!sub) return [];
	if (sub.text === "eval") {
		const code = readFlags(rest, { stop: true }).operands[0];
		return code ? [{ kind: "inline", lang: "javascript", code, args: [] }] : [];
	}
	if (sub.text === "task") {
		const name = readFlags(rest, { long: ["cwd", "config"], stop: true }).operands[0];
		return name ? [{ kind: "package-script", names: [name.text], optional: true }] : [];
	}
	const direct = /[./]/.test(sub.text);
	if (sub.text !== "run" && sub.text !== "serve" && !direct) return [];
	const target = direct
		? sub
		: readFlags(rest, { short: "cL", long: ["config", "import-map", "env-file", "port", "host"], stop: true })
				.operands[0];
	if (!target) return [];
	if (/^https?:/i.test(target.text)) return [{ kind: "unknown", reason: "deno runs code from a URL" }];
	if (/^(?:npm|jsr):/.test(target.text)) return [];
	return [{ kind: "file", lang: "javascript", path: target, args: [] }];
}

/** `turbo run build`, `nx build web`: the root's own script of that name, and other packages' unread. */
function taskRun(tool: string, args: Arg[]): Run[] {
	const f = readFlags(args, {
		short: "Fct",
		long: ["filter", "scope", "concurrency", "cwd", "targets", "target", "projects"],
	});
	const [sub, ...rest] = f.operands.map((o) => o.text);
	if (
		!sub ||
		/^(?:ls|list|graph|login|link|init|daemon|prune|version|changed|bootstrap|add|report|show|reset)$/.test(
			sub,
		)
	)
		return [];
	const names = sub === "run" ? rest : tool === "turbo" ? [sub, ...rest] : [sub];
	return [
		{ kind: "unread", what: `the tasks of other packages that ${tool} runs` },
		...names.map(
			(n): Run => ({
				kind: "package-script",
				names: lifecycle(n.replace(/^.*[#:]/, "")),
				optional: true,
			}),
		),
	];
}

const lifecycle = (name: string): string[] => [`pre${name}`, name, `post${name}`];
const INSTALL = [
	"preinstall",
	"install",
	"postinstall",
	"prepublish",
	"preprepare",
	"prepare",
	"postprepare",
];

/** An install without package names also runs the project's own lifecycle scripts. */
function installRun(operands: Arg[], dir: Arg | undefined): Run[] {
	const theirs: Run = { kind: "unread", what: "the install scripts of the packages it installs" };
	if (operands.some((o) => !o.text.startsWith("-"))) return [theirs];
	return [theirs, { kind: "package-script", names: INSTALL, dir, optional: true }];
}

const PACKAGE_FLAGS: FlagSpec = {
	short: "CFw",
	long: [
		"prefix",
		"dir",
		"cwd",
		"filter",
		"workspace",
		"registry",
		"userconfig",
		"globalconfig",
		"loglevel",
		"cache",
		"script-shell",
		"omit",
		"include",
		"tag",
		"access",
		"otp",
	],
};

const NOT_YARN_SCRIPTS =
	/^(?:add|audit|bin|cache|config|constraints|create|dedupe|explain|global|help|import|info|init|install|licenses|link|list|login|logout|node|npm|outdated|owner|pack|patch|patch-commit|plugin|policies|publish|rebuild|remove|search|set|stage|tag|team|unlink|unplug|up|upgrade|upgrade-interactive|version|versions|why|workspace|workspaces)$/;
const NOT_PNPM_SCRIPTS =
	/^(?:add|approve-builds|audit|bin|cat-file|config|create|deploy|doctor|env|fetch|help|i|import|info|init|install|it|licenses|link|list|ln|login|ls|m|multi|outdated|pack|patch|patch-commit|prune|publish|rb|rebuild|recursive|remove|rm|root|server|setup|store|un|uninstall|unlink|up|update|upgrade|view|why)$/;

function packageManagerRun(tool: string, args: Arg[]): Run[] {
	// Options after the script's name belong to the script, so stop there.
	const top = readFlags(args, { ...PACKAGE_FLAGS, stop: true });
	let [sub, ...rest] = top.operands;
	// npm reads its own options anywhere before `--`; the others stop at the script's name.
	const end = rest.findIndex((a) => a.text === "--");
	const own = tool === "npm" && end !== -1 ? rest.slice(0, end) : rest;
	const inner = readFlags(own, { ...PACKAGE_FLAGS, stop: tool !== "npm" });
	if (own !== rest) inner.operands.push(...rest.slice(end + 1));
	const all = [...top.flags, ...inner.flags];
	const dir = all.find((x) => x.value && /^(?:prefix|dir|cwd|C)$/.test(x.name))?.value;
	const elsewhere =
		all.some((x) => /^(?:filter|F|workspaces?|w|ws|recursive|r)$/.test(x.name) && x.name !== "w") ||
		all.some((x) => x.name === "w" && x.value !== undefined && tool === "npm");
	if (!sub) return tool === "yarn" ? [{ kind: "package-script", names: INSTALL, dir, optional: true }] : [];
	const script = (name: string, optional: boolean, extra: Arg[], fallback?: Arg[]): Run[] => [
		{
			kind: "package-script",
			names: lifecycle(name),
			args: extra.filter((a) => a.text !== "--"),
			fallback,
			dir,
			optional: optional || all.some((x) => x.name === "if-present"),
			elsewhere,
		},
	];
	// The reader follows these itself (`wrappers.ts`).
	if (/^(?:exec|x|dlx|node|explore)$/.test(sub.text)) return [];
	if (/^(?:rebuild|rb)$/.test(sub.text)) return installRun([], dir);
	if (/^(?:uninstall|un|unlink|remove|rm|r)$/.test(sub.text)) {
		const names = ["uninstall", "postuninstall"].flatMap((n) => [`pre${n}`, n]);
		return [{ kind: "package-script", names, dir, optional: true }];
	}
	// `yarn workspaces run x` and `yarn workspaces foreach run x`: every workspace, the root's among them.
	if (tool === "yarn" && sub.text === "workspaces") {
		const at = rest.findIndex((a) => a.text === "run");
		return at === -1 || !rest[at + 1]
			? []
			: [{ kind: "package-script", names: lifecycle(rest[at + 1].text), dir, elsewhere: true }];
	}
	if (tool === "yarn" && sub.text === "workspace") {
		[sub, ...rest] = rest.slice(1);
		if (!sub) return [];
		return [
			{
				kind: "package-script",
				names: lifecycle(sub.text === "run" ? (rest[0]?.text ?? "") : sub.text),
				elsewhere: true,
			},
		];
	}
	if (/^(?:run|run-script|rum|urn)$/.test(sub.text)) {
		const [name, ...extra] = inner.operands;
		return name ? script(name.text, false, extra) : [];
	}
	if (/^(?:test|t|tst)$/.test(sub.text)) return script("test", true, rest);
	if (/^(?:start|stop)$/.test(sub.text)) return script(sub.text, true, rest);
	// Without a script of its own, `npm restart` stops and starts.
	if (sub.text === "restart") return ["restart", "stop", "start"].flatMap((name) => script(name, true, rest));
	if (/^(?:install-test|it|cit|install-ci-test|sit|clean-install-test)$/.test(sub.text))
		return [...installRun(rest, dir), ...script("test", true, [])];
	if (/^(?:install|i|in|ins|inst|ci|clean-install|add|link)$/.test(sub.text)) return installRun(rest, dir);
	if (sub.text === "publish")
		return [
			{
				kind: "package-script",
				names: ["prepublishOnly", "prepack", "prepare", "postpack", "publish", "postpublish"],
				dir,
				optional: true,
			},
		];
	if (sub.text === "pack")
		return [{ kind: "package-script", names: ["prepack", "prepare", "postpack"], dir, optional: true }];
	if (sub.text === "version")
		return [{ kind: "package-script", names: lifecycle("version"), dir, optional: true }];
	if (
		(tool === "yarn" && !NOT_YARN_SCRIPTS.test(sub.text)) ||
		(tool === "pnpm" && !NOT_PNPM_SCRIPTS.test(sub.text))
	) {
		// Without such a script, both run an installed command of that name.
		return script(sub.text, true, rest, [sub, ...rest]);
	}
	return [];
}

function awkRun(args: Arg[]): Run[] {
	const f = readFlags(args, {
		short: "fFve",
		long: ["file", "field-separator", "assign", "source"],
		stop: true,
	});
	const files = valuesOf(f, "f", "file");
	if (files.length > 0) return files.map((path) => ({ kind: "file", lang: "other", path, args: [] }));
	const code = valuesOf(f, "e", "source")[0] ?? f.operands[0];
	return code ? [{ kind: "inline", lang: "other", code, args: [] }] : [];
}

/** Interpreters of languages with no parser here; `other.ts` reads their code by its text. */
function otherRun(
	args: Arg[],
	spec: FlagSpec,
	inline: string[],
	preload: string[],
	quiet: string[] = ["v", "version"],
): Run[] {
	// `perl -pi -e`, `-ne`: letters before the code flag are switches.
	const f = readFlags(args, { ...spec, short: spec.short?.replace(/[il0]/g, ""), stop: true });
	const out: Run[] = valuesOf(f, ...preload)
		.filter((p) => /[./]/.test(p.text) && !/^net\/|^[a-z]+\/[a-z]+$/.test(p.text))
		.map((path) => ({ kind: "file", lang: "other", path, args: [] }));
	const code = valuesOf(f, ...inline);
	if (code.length > 0)
		return [...out, ...code.map((c): Run => ({ kind: "inline", lang: "other", code: c, args: [] }))];
	if (has(f, ...quiet)) return out;
	if (f.operands[0] && f.operands[0].text !== "-")
		return [
			...out,
			{
				kind: "file",
				lang: "other",
				path: f.operands[0],
				args: f.operands.slice(1),
				roots: valuesOf(f, "I"),
			},
		];
	return [...out, { kind: "stdin", lang: "other", args: [] }];
}

/** `-MAcme::Push` loads a module, as `use Acme::Push;` does. */
function perlRun(args: Arg[]): Run[] {
	const spec = { short: "eEIMmFlCi0xD", long: [] };
	const f = readFlags(args, { ...spec, short: "eEIMmFCxD", stop: true });
	const roots = valuesOf(f, "I");
	const modules = valuesOf(f, "M", "m").filter((m) => /^[A-Z][\w:]*/.test(m.text));
	return [
		...modules.map(
			(m): Run => ({
				kind: "inline",
				lang: "other",
				code: arg(`use ${m.text.split("=", 1)[0]};`),
				args: [],
				roots,
			}),
		),
		...otherRun(args, spec, ["e", "E"], []),
	];
}

const CARGO_RUNS =
	/^(?:b|build|c|check|t|test|r|run|bench|clippy|doc|install|nextest|rustc|expand|watch|leptos|tauri)$/;

function cargoRun(args: Arg[]): Run[] {
	const sub = args.find((a) => CARGO_RUNS.test(a.text))?.text;
	if (!sub) return [];
	const read = ["build.rs", ...(sub === "run" || sub === "r" ? ["src/main.rs"] : [])];
	return [
		{
			kind: "unread",
			what: "the Rust code, build scripts and macros cargo compiles or runs",
			loads: /(?:^|\/)(?:build\.rs|\.cargo\/config(?:\.toml)?)$/,
		},
		...read.map((p): Run => ({ kind: "file", lang: "other", path: arg(p), args: [], optional: true })),
	];
}

function goRun(args: Arg[]): Run[] {
	const f = readFlags(args, {
		singleDash: true,
		long: ["o", "ldflags", "gcflags", "tags", "exec", "C", "mod", "modfile"],
		stop: true,
	});
	if (/^(?:build|test|install|vet)$/.test(f.operands[0]?.text ?? ""))
		return [{ kind: "unread", what: `the Go code that go ${f.operands[0].text} compiles or runs` }];
	if (f.operands[0]?.text !== "run" && f.operands[0]?.text !== "generate") return [];
	const inner = readFlags(f.operands.slice(1), {
		singleDash: true,
		long: ["o", "ldflags", "gcflags", "tags", "exec", "C", "mod", "modfile"],
		stop: true,
	});
	const target = inner.operands[0];
	if (f.operands[0].text === "generate") return [{ kind: "unread", what: "the commands go generate runs" }];
	if (!target) return [];
	if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/.*@/i.test(target.text))
		return [{ kind: "unread", what: "the Go program it downloads" }];
	const files = inner.operands.filter((o) => o.text.endsWith(".go"));
	if (files.length > 0) return files.map((path) => ({ kind: "file", lang: "other", path, args: [] }));
	const what = `the Go program in ${target.text}`;
	return [{ kind: "folder", path: target, pattern: /\.go$/, lang: "other", what }];
}

/** Python modules run with `-m` that don't run the repository's own code as a script. */
export const PYTHON_TOOLS = new Set(
	`venv virtualenv ensurepip http.server json.tool pytest unittest pip black ruff mypy flake8 isort pylint pyright build
	compileall py_compile timeit cProfile profile pdb pydoc doctest zipfile tarfile gzip base64 calendar this site sysconfig
	platform pre_commit coverage tox nox sphinx mkdocs jupyter notebook ipykernel IPython twine uvicorn gunicorn flask
	hypercorn celery alembic django streamlit spacy nltk bandit pyflakes pycodestyle autopep8 yapf cython pipx poetry uv
	pip_audit piptools vulture radon interrogate pyupgrade ast tokenize dis inspect trace webbrowser smtpd`.split(
		/\s+/,
	),
);
