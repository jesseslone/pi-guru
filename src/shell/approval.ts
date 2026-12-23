/**
 * What a session approval of a bash command covers. By default the exact line the person
 * saw, in the folder it ran in. Two exceptions, both short:
 *   - the bare word for tools that can't write, delete, send or run anything whatever they are given
 *     ({@link BARE}: `ls`, `cat`, `wc`);
 *   - a narrow key for git's reading subcommands together, and for a test runner, each only with options
 *     known to be harmless.
 *
 * A script gets whatever its runner passes on, so `npm run deploy -- --dry-run` covers that line and not
 * `npm run deploy` (slice 40).
 *
 * All of that is only for a plain line of literal commands (`plain-line.ts`). One with a loop, an expansion,
 * a redirect to a file or a builtin that changes the shell is remembered whole and covers only itself.
 *
 * A command that cannot be read in full has no key, so it is neither remembered nor let through: a
 * substitution, an unknown variable, a `NAME=value` in front, a function, input piped in from elsewhere.
 */

import { readCommand } from "../picture.ts";
import { firstValues } from "./effects.ts";
import { changesShell, isPlainLine, startsWithPattern } from "./plain-line.ts";
import { plain, UNKNOWN, words } from "./values.ts";
import type { ShellCommand, ShellContext } from "./walk.ts";

/** Wrappers that change nothing about what the inner command does. */
const TRANSPARENT = words(
	"nohup time nice ionice timeout command builtin caffeinate stdbuf setsid noglob nocorrect",
);
/** No option or argument of these makes them write a file, delete, connect, or run another program. */
const BARE = words(
	`ls pwd wc cat head tail tac nl cut tr fold paste rev expand unexpand basename dirname realpath readlink stat which type
	whence whereis echo printf true false sleep seq expr du df cmp comm diff grep egrep fgrep md5 md5sum shasum sha1sum
	sha256sum sha512sum cksum od hexdump strings ps pgrep uptime uname whoami id groups nproc`,
);
/** Builtins that only move, test or set shell options. */
const HARMLESS = words("cd pushd popd : true false test [ exit set shopt wait");
const NEVER = words("eval trap alias enable hash source .");
/** Long options of git's reading subcommands that run a command or write a file. */
const GIT_RUNS = words("--ext-diff --textconv --filters --output --output-directory --exec");
/** Git takes any shortened spelling of a long option, `--outp` for `--output`. */
const runsInGit = (a: string): boolean =>
	a.startsWith("--") && a.length > 2 && [...GIT_RUNS].some((o) => o.startsWith(a.split("=", 1)[0]));
/**
 * git subcommands that only read, approved together. `grep` and `ls-remote` are not here: both start a
 * program given in an option (`-nO'cmd'`, `--upload-pack`), so they are approved line by line.
 */
const GIT_READS = words(
	"status log diff show blame ls-files ls-tree rev-parse rev-list describe shortlog cat-file merge-base name-rev count-objects check-ignore --version version",
);
/**
 * Where bash works out arithmetic. It runs a `$(…)` in an index there even out of a quoted text or a
 * variable: `[[ 1 -eq 'a[$(cmd)]' ]]`.
 */
const EVALUATES = /\[\[|\(\(|\$\[|\$\{[^}]{0,200}[[:]/;
const ASSIGNS = words("let declare typeset local readonly export unset read mapfile readarray wait");
/** Where a shell finds the tools it knows by name. */
const STANDARD_FOLDERS = /^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\/[^/]+$/;

/** Test runners, and the arguments that leave them running this project's tests and nothing else. */
const TESTS: { start: string[]; safe: RegExp; values: RegExp }[] = [
	{
		start: ["pytest"],
		safe: /^(?:-[qvxsl]+|--(?:lf|ff|sw|last-failed|failed-first|exitfirst|verbose|quiet|no-header|co|collect-only|maxfail=\d+|tb=\w+|durations=\d+|color=\w+)|-r\w+)$/,
		values: /^(?:-[kmn]|--maxfail|--tb|--durations)$/,
	},
	{
		start: ["cargo", "test"],
		safe: /^(?:-[qvr]+|--(?:release|lib|bins|tests|doc|all|workspace|all-features|no-default-features|no-run|no-fail-fast|quiet|verbose|locked|offline))$/,
		values: /^(?:-[pjF]|--(?:package|bin|test|features|jobs))$/,
	},
	{
		start: ["go", "test"],
		safe: /^--?(?:v|race|short|cover|failfast|json|x|benchmem|(?:run|bench|count|timeout|p|parallel|cpu|skip)=\S+)$/,
		values: /^--?(?:run|bench|count|timeout|p|parallel|cpu|skip)$/,
	},
];
/** A test's name or a path below this folder. */
const LOCAL_NAME = /^(?!\/|~|@|.*(?:^|\/)\.\.(?:\/|$))[\w@%+=:,./[\] -]+$/;

/** The approval keys of a command, or undefined when it cannot be read in full. */
export function approvalKeys(command: string, ctx: ShellContext): string[] | undefined {
	const reading = readCommand(command, ctx);
	if (reading.unresolved.length > 0 || reading.indirect) return undefined;
	const names = reading.commands.map((c) => c.name);
	if (/[$`]/.test(command) && (EVALUATES.test(command) || names.some((n) => ASSIGNS.has(n))))
		return undefined;
	const keys = new Set<string>();
	for (const c of reading.commands) {
		// `test -v 'a[$(cmd)]'` and `printf -v` work out the index, which runs the command.
		if (/^(?:test|\[|printf)$/.test(c.name) && c.args.some((a) => a.some((v) => v.startsWith("-v"))))
			return undefined;
		// The line of an outer `sudo` or `xargs` already covers what it runs.
		if (c.wrappers.some((w) => !TRANSPARENT.has(w)) || c.at.place !== "here" || c.at.level > 0) continue;
		if (Object.keys(c.env).length > 0) return undefined;
		if (c.args.some((a) => a.some((v) => v.includes(UNKNOWN)))) return undefined;
		const moved = c.redirects.filter((r) => !r.target.every((t) => t === "/dev/null"));
		if (c.name === "") {
			if (moved.length > 0) return undefined;
			continue;
		}
		if (NEVER.has(c.name)) return undefined;
		// `time -o file` writes the file.
		const timed = c.name === "time" && c.args.some((a) => a.some((v) => /^-(?!p$)/.test(v)));
		if (!timed && (TRANSPARENT.has(c.name) || HARMLESS.has(c.name)) && moved.length === 0) continue;
		const plainName = !c.path.includes("/") || STANDARD_FOLDERS.test(c.path);
		if (plainName && BARE.has(c.name) && !moved.some((r) => r.operator.includes(">"))) {
			keys.add(c.name);
			continue;
		}
		// What a pipe or a heredoc brings in decides what `mysql` or `sh` does as much as its arguments.
		if (c.stdin?.from || (c.stdin && !c.stdin.files && !c.stdin.text)) return undefined;
		const narrow = moved.length === 0 && plainName ? narrowKey(c) : undefined;
		const where =
			c.cwd.length === 1 && c.cwd[0] === ctx.cwd ? "" : ` (in ${c.cwd.map((d) => plain(d)).join("|")})`;
		keys.add(`${narrow ?? exactLine(c, moved)}${where}`);
	}
	if (keys.size === 0) return [];
	const special =
		!isPlainLine(command) ||
		names.some(changesShell) ||
		(startsWithPattern(command) && [...keys].some((k) => !BARE.has(k)));
	return special ? [`this line: ${command.trim()} (in ${ctx.cwd})`] : [...keys];
}

function exactLine(c: ShellCommand, moved: ShellCommand["redirects"]): string {
	return [
		c.path,
		...c.args.map((a) => quote(a.map((v) => plain(v)).join("|"))),
		...moved.map((r) => `${r.operator} ${quote(r.target.map((v) => plain(v)).join("|"))}`),
		...(c.stdin?.text ? [`<<< ${quote(c.stdin.text.map((v) => plain(v)).join("|"))}`] : []),
	].join(" ");
}

/** The key of git reading or the project's tests; undefined for anything else. */
function narrowKey(c: ShellCommand): string | undefined {
	if (c.args.some((a) => a.length !== 1)) return undefined;
	const flat = firstValues(c);
	if (c.name === "git") {
		const rest = flat[0] === "--no-pager" ? flat.slice(1) : flat;
		return GIT_READS.has(rest[0] ?? "") && !rest.some(runsInGit) ? "git (reading)" : undefined;
	}
	const line = [c.name, ...flat];
	const runner = TESTS.find((t) => t.start.every((w, i) => line[i] === w));
	if (!runner) return undefined;
	const args = line.slice(runner.start.length);
	for (let i = 0; i < args.length; i++) {
		// What follows goes to the tests themselves, which can do anything with it.
		if (args[i] === "--") return undefined;
		if (runner.values.test(args[i])) {
			if (/^[-@]/.test(args[++i] ?? "-")) return undefined;
		} else if (!runner.safe.test(args[i]) && (args[i].startsWith("-") || !LOCAL_NAME.test(args[i])))
			return undefined;
	}
	return runner.start.join(" ");
}

const quote = (v: string): string => (/^[\w@%+=:,./~^-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\\''")}'`);
