/** What a command prints, when that can be known without running it. */

import { existsSync } from "node:fs";
import { posix } from "node:path";
import { toDisk } from "../disk-path.ts";
import { isAutomounted } from "../real-path.ts";
import {
	cap,
	cluster,
	hasMarker,
	joinWords,
	resolveIn,
	TOKEN,
	UNKNOWN,
	type Values,
	words,
} from "./values.ts";
import type { ShellCommand, ShellContext } from "./walk.ts";

const { basename, dirname, join } = posix;

const TOKEN_PRINTERS = words("date gdate uname whoami hostname nproc id wc uuidgen arch tput stat");
const FILTERS = words("grep egrep rg head tail sort uniq tee cat");
/** Tools whose whole purpose is to print shell setup for `eval "$(…)"`. */
const ENV_PRINTERS =
	/^(?:ssh-agent|keychain|brew shellenv|direnv (?:hook|export)|(?:pyenv|rbenv|nodenv|goenv|jenv|starship|zoxide|atuin|thefuck|mcfly) (?:init|hook)|(?:pyenv|rbenv) virtualenv-init|(?:fnm|opam|mise|rtx|devbox) (?:env|activate|shellenv)|conda shell\.|dircolors|gdircolors|resize|minikube (?:\S+ )*docker-env|docker-machine env|register-python-argcomplete|npm completion|uv generate-shell-completion)\b/;

export function outputOf(c: ShellCommand, ctx: ShellContext): Values | undefined {
	const flat = c.args.map((a) => a[0] ?? "");
	const operands = c.args.filter((_, i) => !flat[i].startsWith("-"));
	const under = (roots: Values[]): Values => cap(roots.flatMap((r) => r.map((v) => `${v}/${UNKNOWN}`)));
	switch (c.name) {
		case "echo":
			return joinWords(c.args.filter((_, i) => !/^-[neE]{1,3}$/.test(flat[i]))).map((v) =>
				/^-[ne]*e/.test(flat[0] ?? "") ? v.replace(/\\n/g, "\n") : v,
			);
		case "printf":
			return printed(flat[0] === "--" ? c.args.slice(1) : c.args);
		case "pwd":
			return c.cwd;
		case "dirname":
			return operands[0]?.map((v) => (v[0] === UNKNOWN ? UNKNOWN : dirname(v)));
		case "basename":
			return operands[0]?.map((v) => {
				const base = basename(v).replaceAll(UNKNOWN, TOKEN);
				const suffix = operands[1]?.[0];
				return suffix && base.endsWith(suffix) ? base.slice(0, base.length - suffix.length) : base;
			});
		case "realpath":
		case "grealpath":
		case "readlink":
		case "greadlink":
			return operands[0]?.flatMap((v) => resolveIn(v, c.cwd, ctx.home));
		case "cygpath":
			return operands.length === 1 ? operands[0] : undefined;
		case "mktemp":
		case "gmktemp":
			return [`${ctx.tmp ?? "/tmp"}/${TOKEN}`];
		case "command":
		case "type":
		case "which":
		case "whence":
			// A tool is known by its name, wherever it is installed.
			return operands.length === 1 && (c.name === "which" || flat.some((a) => /^-[vpP]$/.test(a)))
				? operands[0]
				: undefined;
		case "npm":
			if (flat[0] === "bin") return c.cwd.map((d) => `${d}/node_modules/.bin`);
			if (flat[0] === "root") return c.cwd.map((d) => `${d}/node_modules`);
			return flat[0] === "prefix" ? c.cwd : undefined;
		case "brew":
			return flat[0] === "--prefix"
				? operands.length > 0
					? operands[0].map((v) => `/opt/homebrew/opt/${v}`)
					: ["/opt/homebrew"]
				: ENV_PRINTERS.test(`brew ${flat.join(" ")}`)
					? [""]
					: undefined;
		case "find":
		case "gfind":
			return under(findStart(c.args));
		case "ls":
			// Files named on the line are printed as named; a folder prints the names inside it.
			return cap([`./${UNKNOWN}`, ...operands.flat()]);
		case "fd":
			return [`./${UNKNOWN}`];
		case "git": {
			const sub = flat.find((a) => !a.startsWith("-"));
			if (flat.includes("--show-toplevel")) return c.cwd.map(repoRoot);
			if (flat.includes("--name-only") || sub === "ls-files") return [`./${UNKNOWN}`];
			if (sub && /^(?:rev-parse|describe|branch|rev-list|merge-base)$/.test(sub)) return [TOKEN];
			return undefined;
		}
	}
	if (ENV_PRINTERS.test([c.name, ...flat].join(" "))) return [""];
	if (TOKEN_PRINTERS.has(c.name)) return [TOKEN];
	const lists = flat.some((a) => cluster(a, "l") || a.startsWith("--files"));
	if ((c.name === "grep" || c.name === "rg") && lists) {
		const roots = operands.slice(flat.includes("--files") ? 0 : 1);
		return under(roots.length ? roots : [["."]]);
	}
	// A filter prints some of the lines it was given.
	if (FILTERS.has(c.name) && c.stdin?.text && !(c.name === "cat" && operands.length)) return c.stdin.text;
	return undefined;
}

function findStart(args: Values[]): Values[] {
	const at = args.findIndex((a) => /^-[a-z]{2}|^[(!]$/.test(a[0] ?? ""));
	const roots = (at === -1 ? args : args.slice(0, at)).filter((a) => !a[0]?.startsWith("-"));
	return roots.length ? roots : [["."]];
}

/** `printf` with a format of plain text and `%s`. */
function printed([format, ...rest]: Values[]): Values | undefined {
	if (!format) return [""];
	if (format.length !== 1) return format.every((f) => !/[%\\]/.test(f)) ? format : undefined;
	const f = format[0];
	// An escaped character could be anything, and `%d`, `%q` and the like change their argument.
	if (/\\[0-7xuUabefrv]/.test(f) || /%(?![s%])/.test(f)) return undefined;
	const text = f.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\\\/g, "\\");
	const pieces = text.split("%s").map((p) => p.replace(/%%/g, "%"));
	if (pieces.length === 1) return pieces;
	const perRound = pieces.length - 1;
	const out: Values[] = [];
	for (let i = 0; i === 0 || i < rest.length; i += perRound)
		for (let j = 0; j < perRound; j++)
			out.push([pieces[j]], rest[i + j] ?? [""], j === perRound - 1 ? [pieces[perRound]] : [""]);
	return concat(out);
}

function concat(parts: Values[]): Values {
	if (parts.every((p) => p.length === 1)) return [parts.map((p) => p[0]).join("")];
	let out: Values = [""];
	for (const p of parts)
		out = out.length * p.length > 48 ? out.map((o) => o + UNKNOWN) : out.flatMap((o) => p.map((v) => o + v));
	return out;
}

/** The repository root above a folder, or the folder itself. */
function repoRoot(cwd: string): string {
	if (hasMarker(cwd) || isAutomounted(cwd)) return cwd;
	for (let d = cwd; d !== dirname(d); d = dirname(d)) {
		const git = toDisk(join(d, ".git"));
		if (git !== undefined && existsSync(git)) return d;
	}
	return cwd;
}
