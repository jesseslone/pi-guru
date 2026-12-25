/**
 * What each command a shell reading found would write, delete, read, or run, as resolved
 * paths. Paths may hold the walker's markers where part of them is only known at run time.
 */

import { statSync } from "node:fs";
import { toDisk } from "../disk-path.ts";
import { toArg, toValues } from "./argv.ts";
import { codeRunBy, type Run } from "./runs.ts";
import { SHELLS } from "./shell-args.ts";
import { baseName, cluster, hasMarker, resolveIn, UNKNOWN, type Values, words } from "./values.ts";
import type { ShellCommand } from "./walk.ts";
import { findRoots, unwrap } from "./wrappers.ts";

/**
 * How a path is touched. `tree` is a bulk copy or unpack into a folder, whose file names are not
 * known; `delete` covers moves away; `link` names the thing a new link points at.
 */
export type Touch = "write" | "delete" | "mode" | "link" | "tree";

export interface Target {
	path: string;
	touch: Touch;
	/** The delete is recursive. */
	recursive?: boolean;
	/** Worked out from a copy into a folder, not named by the command. */
	derived?: boolean;
	/** The word ended in a slash, so a link there is followed. */
	follows?: boolean;
}

/** Every operand is written. */
const WRITERS = words("tee truncate touch sponge ed ex");
/** Every operand is deleted. */
const DELETERS = words("rm rmdir unlink shred srm trash rimraf del-cli del trash-put trash-cli");
/** Deleters that take folders with all that is in them, without being told to. */
const DELETES_ALL = words("trash rimraf del-cli del trash-put trash-cli");
/** Every operand has its mode, owner or flags changed. */
const MODES = words("chmod chown chgrp chflags setfacl xattr");
/** The last operand (or `-t DIR`) is written; the rest are read. */
const COPIERS = words("cp mv install ln rsync ditto scp gcp gmv");

/** Options of those commands that take a value, which is then not a path operand. */
const VALUE_OPTIONS: Record<string, Set<string>> = {
	truncate: words("-s --size -r --reference"),
	touch: words("-t -d -r --date --reference"),
	shred: words("-n -s --iterations --size"),
	install: words("-m -o -g -S --mode --owner --group"),
	rsync: words("-e --rsh --exclude --include --exclude-from --include-from --files-from --filter -f"),
	scp: words("-i -P -F -o -c -l -S -J"),
	npm: words("--prefix -C -w --workspace --registry --loglevel --cache"),
	pnpm: words("--dir -C --filter -F --registry"),
	yarn: words("--cwd"),
	bun: words("--cwd"),
	sort: words("-o -k -t -S -T --output --key"),
};

const GIT_VALUE_OPTIONS = words("-C -c --git-dir --work-tree --namespace --exec-path --config-env");
const GIT_READ_ONLY = words(
	"status log diff show blame grep ls-files ls-tree ls-remote rev-parse describe cat-file shortlog reflog rev-list merge-base name-rev whatchanged help version fetch remote var count-objects",
);

/** The first value of each argument. */
export function firstValues(c: ShellCommand): string[] {
	return c.args.map((a) => a[0] ?? "");
}

/** The non-option arguments, skipping the values of options in `takesValue`. */
export function operands(args: Values[], takesValue?: Set<string>): Values[] {
	const out: Values[] = [];
	for (let i = 0; i < args.length; i++) {
		const v = args[i][0] ?? "";
		if (v === "--") return [...out, ...args.slice(i + 1)];
		if (v.startsWith("-") && v !== "-") {
			if (takesValue?.has(v)) i++;
			continue;
		}
		out.push(args[i]);
	}
	return out;
}

/** The value of an option given as `-o X`, `-oX` (short only), or `--opt=X`. */
export function optionValues(args: Values[], names: string[]): Values[] {
	const out: Values[] = [];
	args.forEach((a, i) => {
		const v = a[0] ?? "";
		for (const n of names) {
			if (v === n) {
				if (args[i + 1]) out.push(args[i + 1]);
			} else if (n.startsWith("--") ? v.startsWith(`${n}=`) : v.startsWith(n) && v.length > n.length)
				out.push(a.map((x) => x.slice(n.length + (n.startsWith("--") ? 1 : 0))));
		}
	});
	return out;
}

/** The folder a git or npm command works in, honouring `-C`, `--git-dir` and `--prefix`. */
function toolFolders(c: ShellCommand, home: string, options: string[]): string[] {
	const at = optionValues(c.args, options).flat();
	return at.length ? at.flatMap((v) => resolveIn(v, c.cwd, home)) : c.cwd;
}

/** Everything one command writes, deletes, re-modes, or links to. */
export function targets(c: ShellCommand, home: string): Target[] {
	const out: Target[] = [];
	const flat = firstValues(c);
	const add = (args: Values[], touch: Touch, recursive?: boolean, derived?: boolean): void => {
		for (const v of args.flat()) {
			if (v === "" || v === "-") continue;
			for (const path of resolveIn(v, c.cwd, home))
				out.push({
					path,
					touch,
					...(recursive ? { recursive } : {}),
					...(derived ? { derived } : {}),
					...(v.endsWith("/") ? { follows: true } : {}),
				});
		}
	};

	for (const r of c.redirects) if (r.operator.includes(">")) add([r.target], "write");

	const ops = operands(c.args, VALUE_OPTIONS[c.name]);
	if (WRITERS.has(c.name)) add(ops, "write");
	else if (DELETERS.has(c.name))
		add(
			ops,
			"delete",
			flat.some((a) => a === "--recursive" || cluster(a, "r") || cluster(a, "R")) || DELETES_ALL.has(c.name),
		);
	else if (MODES.has(c.name)) add(ops, "mode");
	else if (COPIERS.has(c.name)) {
		const into = optionValues(c.args, ["-t", "--target-directory"]);
		const useInto = into.length > 0 && c.name !== "rsync" && c.name !== "scp";
		const dest = useInto ? into : ops.slice(-1);
		const sources = (useInto ? ops.filter((o) => !into.includes(o)) : ops.slice(0, -1)).flat();
		if (ops.length > 1 || useInto) add(dest, "write");
		const inside = sources.map((s) => baseName(s)).filter((b) => b && b !== "." && b !== "..");
		if (ops.length > 1 || useInto)
			for (const d of dest.flat())
				if (useInto || ops.length > 2 || resolveIn(d, c.cwd, home).some(mayBeFolder) || d.endsWith("/"))
					for (const b of inside) add([[`${d}/${b}`]], "write", false, true);
		const bulk = c.name === "rsync" || c.name === "ditto" || sources.some((s) => /\/\.?$|(^|\/)\.$/.test(s));
		if (bulk && ops.length > 1) add(dest, "tree");
		if (c.name === "rsync" && flat.some((a) => a.startsWith("--del"))) add(dest, "delete", true);
		if (c.name === "mv") add([sources], "delete", true);
		if (c.name === "ln") add([ops.length > 1 || useInto ? sources : ops.flat()], "link");
	} else if (c.name === "dd") add([flat.filter((a) => a.startsWith("of=")).map((a) => a.slice(3))], "write");
	else if (c.name === "find") {
		if (flat.includes("-delete")) add(findRoots(c.args.map(toArg)).map(toValues), "delete", true);
		add(optionValues(c.args, ["-fprint", "-fprintf", "-fls"]), "write");
	} else if (/^(?:g?sed|perl|ruby|g?awk)$/.test(c.name)) {
		const inPlace = flat.some((a, i) =>
			c.name.endsWith("awk")
				? a === "inplace" && /^(?:-i|--include)$/.test(flat[i - 1] ?? "")
				: a.startsWith("--in-place") ||
					(c.name.endsWith("sed") ? /^-[a-zA-Z]{0,6}i/.test(a) : /^-[a-zA-Z0-9]{0,6}i/.test(a)),
		);
		// The script operand is included; it only matters when it is itself a protected path.
		if (inPlace) {
			const files = operands(c.args, words("-e -f --expression --file"));
			const scripted = flat.some((a) => /^-(?:e|f|-expression|-file)/.test(a) || cluster(a, "e"));
			add(scripted ? files : files.slice(files.length > 1 ? 1 : 0), "write");
		}
		// awk and sed scripts can name a file to write.
		const script = c.name.endsWith("awk")
			? /(?:>{1,2}|\|)\s{0,9}"([^"\n]{1,300})"/g
			: c.name.endsWith("sed")
				? /(?:^|[\s;{}/\dgpI])w\s{1,9}([^\s;}]{1,300})/g
				: undefined;
		if (script) for (const v of c.args.flat()) for (const m of v.matchAll(script)) add([[m[1]]], "write");
	} else if (c.name === "sort") add(optionValues(c.args, ["-o", "--output"]), "write");
	else if (c.name === "sd") add(ops.slice(2), "write");
	else if (c.name === "script")
		add(operands(c.args, words("-c -E -I -O -T -B -m -o -t --command")).slice(0, 1), "write");
	else if (c.name === "uniq" || c.name === "xxd") add(ops.slice(1, 2), "write");
	else if (c.name === "zip") add(ops.slice(0, 1), "write");
	else if (c.name === "patch") {
		add(ops.slice(0, 1), "write");
		add(optionValues(c.args, ["-d", "--directory"]), "tree");
	} else if (c.name === "curl") {
		const { output, remoteName } = curlOptions(c);
		add([...output, ...optionValues(c.args, ["--output", "--output-dir"])], "write");
		if (remoteName) add(urlNames(c.args), "write");
	} else if (c.name === "wget") {
		const named = optionValues(c.args, ["-O", "--output-document"]);
		add(named.length ? named : urlNames(c.args), "write");
		add(optionValues(c.args, ["-P", "--directory-prefix"]), "tree");
	} else if (c.name === "tar" || c.name === "gtar" || c.name === "bsdtar") {
		const extract = flat.some(
			(a, i) => a === "--extract" || (i === 0 ? /^-?[a-zA-Z]{0,8}x/.test(a) : cluster(a, "x")),
		);
		const folder = optionValues(c.args, ["-C", "--directory"]);
		if (extract) add(folder.length ? folder : [["."]], "tree");
		else add(archiveOf(c), "write");
	} else if (c.name === "unzip") {
		const folder = optionValues(c.args, ["-d"]);
		if (!flat.some((a) => cluster(a, "l") || cluster(a, "t") || cluster(a, "p")))
			add(folder.length ? folder : [["."]], "tree");
	} else if (
		c.name === "vim" ||
		c.name === "vi" ||
		c.name === "nvim" ||
		c.name === "nano" ||
		c.name === "emacs"
	)
		add(operands(c.args, words("-c --cmd -S -u")), "write");
	else if (c.name === "git") {
		const ops = operands(c.args, GIT_VALUE_OPTIONS);
		const sub = ops[0]?.[0] ?? "";
		if (sub === "config") {
			// `git config --file x a.b c` writes x, unless it only asks.
			const file = optionValues(c.args, ["-f", "--file"]);
			const named = operands(c.args, words("-C -c -f --file --type -t --default"));
			const asks = named.length < 3 || flat.some((a) => /^(?:--get.*|--list|-l|get|list)$/.test(a));
			if (!asks) add(file, "write");
			return out;
		}
		if (sub === "apply" || sub === "am") add(optionValues(c.args, ["--directory"]), "tree");
		if (sub === "init") add(ops.slice(1), "write");
		if (sub === "clean" && flat.some((a) => /^-[a-zA-Z]*f|^--force/.test(a)))
			for (const path of toolFolders(c, home, ["-C"])) out.push({ path, touch: "delete", recursive: true });
		if (sub && !GIT_READ_ONLY.has(sub)) {
			for (const path of toolFolders(c, home, ["-C", "--git-dir", "--work-tree"]))
				out.push({ path, touch: "tree" });
			if (/^(?:rm|mv|checkout|restore|clean|clone|worktree|archive)$/.test(sub)) {
				const paths = ops.slice(1).flat();
				const folders = toolFolders(c, home, ["-C"]);
				for (const v of paths)
					if (!v.includes(":"))
						for (const path of resolveIn(v, folders, home))
							out.push({ path, touch: sub === "rm" || sub === "mv" ? "delete" : "write" });
			}
		}
	} else if (/^(?:npm|pnpm|yarn|bun)$/.test(c.name)) {
		if (
			/^(?:i|install|add|ci|un|uninstall|remove|rm|update|up|upgrade|link|unlink|prune|dedupe)$/.test(
				ops[0]?.[0] ?? "",
			)
		)
			for (const path of toolFolders(c, home, ["--prefix", "--dir", "--cwd"]))
				out.push({ path, touch: "tree" });
	}
	return out;
}

/** An existing folder, or a path that cannot be looked up yet. */
function mayBeFolder(path: string): boolean {
	if (hasMarker(path)) return true;
	const disk = toDisk(path);
	if (disk === undefined) return true;
	try {
		return statSync(disk).isDirectory();
	} catch {
		return false;
	}
}

/** Commands that change nothing they are given, whatever their options, short of a redirect. */
const READ_ONLY = words(
	`: [ [[ test true false echo printf cat bat tac head tail less more grep egrep fgrep zgrep rg ag ack cut wc nl diff colordiff
	delta cmp comm ls ll eza exa stat file basename dirname realpath readlink which type whence whereis command md5 md5sum
	cygpath shasum sha1sum sha224sum sha256sum sha384sum sha512sum b2sum cksum sum hexdump od strings sleep kill wait export set unset
	shift read return exit break continue jobs fg bg cd pushd popd pwd date cal id whoami groups uname hostname env printenv
	shellcheck tsc mypy pyright flake8 pylint ps pgrep du df free uptime lsof open xdg-open code cursor subl man info help say
	pbcopy column fold fmt rev paste tr expand unexpand seq expr bc fx jless source . eval trap alias hash umask ulimit exec
	security ssh-keygen ssh-add ssh-keyscan otool nm ldd tree`,
);
/** Commands that only read unless an argument says otherwise. */
const READS_UNLESS: Record<string, RegExp> = {
	jq: /^(?:-i|--in-place)$/,
	yq: /^(?:-[a-zA-Z]*i[a-zA-Z]*|--inplace|--in-place)$/,
	prettier: /^(?:-w|--write)$/,
	eslint: /^--(?:fix|output-file|cache-location)/,
	biome: /^(?:--write|--fix|--apply.*|format|migrate)$/,
	ruff: /^(?:--fix|--unsafe-fixes|format|--output-file.*|-o)$/,
	gofmt: /^-w$/,
	shfmt: /^-w$/,
	rustfmt: /^(?!--check)/,
	black: /^(?!--check|--diff)/,
	xmllint: /^--output$/,
	tidy: /^-(?:m|modify|o)$/,
	base64: /^(?:-o|--output)/,
	sqlite3: /[\s\S]/,
	plutil: /^-(?:convert|insert|remove|replace|create|o)$/,
};
/** Commands {@link targets} knows in full. */
const KNOWN = words(
	`truncate touch tee sponge ed ex rm rmdir unlink shred srm trash rimraf del-cli del trash-put trash-cli chmod chown chgrp
	chflags setfacl xattr cp mv install ln rsync ditto scp dd find sed perl ruby awk sort patch curl wget tar gtar bsdtar unzip
	vim vi nvim nano emacs git npm pnpm yarn bun sd script zip uniq xxd mkdir`,
);

/** Can this command, as it is written, change a file it names? Known writers are {@link targets}' to say. */
export function onlyReads(c: ShellCommand): boolean {
	if (READ_ONLY.has(c.name)) return true;
	if (!Object.hasOwn(READS_UNLESS, c.name)) return false;
	return !firstValues(c).some((a) => READS_UNLESS[c.name].test(a));
}

/** Words that say a command writes: `-i`, `--output x`, `put`, `--set`. */
const SAYS_WRITE =
	/^(?:-[iIwo]|-o.+|-[dD]|--(?:in-?place|write|fix|save|overwrite|set|add|del|delete|unset|merge|update|dir|directory)(?:=.*)?|--(?:out|dest|target).*|put|set|add|write|edit|delete|del|merge|install|download|extract|x|e|init|create)$/;

const runsAnother = (c: ShellCommand): boolean => {
	const inner = unwrap(c.name, [toArg([c.path]), ...c.args.map(toArg)]);
	return (inner?.argvs?.length ?? 0) + (inner?.shell?.length ?? 0) > 0;
};

/** Options followed by text for a person or a model to read. */
const MESSAGE =
	/^(?:-[mbtnp]|--(?:message|body|title|notes|comment|description|subject|prompt|reason|text|query|command))$/;

/**
 * The paths a command names that it may change though nobody wrote down that it does: any
 * tool not known to only read. `says` is set when something on the line says it writes.
 */
export function mayChange(c: ShellCommand, home: string): { path: string; says: boolean }[] {
	if (c.name === "" || KNOWN.has(c.name) || runsAnother(c) || onlyReads(c)) return [];
	const flat = firstValues(c);
	const says = flat.some((a) => SAYS_WRITE.test(a));
	const own = new Set(runs(c, home));
	const out = new Map<string, { path: string; says: boolean }>();
	for (const [i, a] of c.args.entries())
		for (const v of a.filter((x) => !(/\s/.test(x) && MESSAGE.test(flat[i - 1] ?? ""))))
			for (const word of pathsNamed(v))
				for (const path of resolveIn(word, c.cwd, home))
					if (!own.has(path) && out.size < 2000) out.set(path, { path, says });
	return [...out.values()];
}

/** Every path-like piece of an argument: itself, after `=`, `@`, an option's letter or a `:`. */
function pathsNamed(v: string): string[] {
	if (v === "" || v.length > 4096) return [];
	const out = [v];
	const pieces = v.split(/[\s"'=,:;()|<>]+/).filter(Boolean);
	// Longer than a few words it is prose, or code with a check of its own.
	if (pieces.length > 1 && pieces.length < 8) out.push(...pieces.filter((p) => /[/.~]/.test(p)));
	const attached = /^-[A-Za-z]@?([~/$.].*)$/.exec(v);
	if (attached) out.push(attached[1]);
	return out
		.flatMap((p) => (p.startsWith("@") ? [p.slice(1)] : [p]))
		.filter((p) => p !== "" && !/^-/.test(p));
}

/** The archive a `tar`/`zip` command creates. */
function archiveOf(c: ShellCommand): Values[] {
	const flat = firstValues(c);
	const at = flat.findIndex((a, i) =>
		i === 0 ? /^-?[a-zA-Z]{1,10}$/.test(a) && a.includes("f") : cluster(a, "f"),
	);
	return at >= 0 && c.args[at + 1] ? [c.args[at + 1]] : optionValues(c.args, ["--file"]);
}

/** curl's short options that take a value, so the rest of their cluster is not options. */
const CURL_VALUES = "AbCcDdEeFHhKmoPQrTtUuwXxYyz";

/** What a curl command's options say: where it writes, and whether it skips certificate checks. */
export function curlOptions(c: ShellCommand): { output: Values[]; remoteName: boolean; insecure: boolean } {
	const found = { output: [] as Values[], remoteName: false, insecure: false };
	const flat = firstValues(c);
	for (let i = 0; i < flat.length; i++) {
		const a = flat[i];
		if (/^--(?:proxy-|doh-)?insec/.test(a)) found.insecure = true;
		if (/^--remote-name/.test(a)) found.remoteName = true;
		if (!/^-[^-]/.test(a)) continue;
		for (let j = 1; j < a.length; j++) {
			if (a[j] === "k") found.insecure = true;
			if (a[j] === "O") found.remoteName = true;
			if (!CURL_VALUES.includes(a[j])) continue;
			const attached = j < a.length - 1;
			if (a[j] === "o") {
				const value = attached ? c.args[i].map((v) => v.slice(j + 1)) : c.args[i + 1];
				if (value) found.output.push(value);
			}
			if (!attached) i++;
			break;
		}
	}
	return found;
}

/** The file names a downloader takes from its URLs. */
function urlNames(args: Values[]): Values[] {
	return args
		.filter((a) => /^https?:\/\//i.test(a[0] ?? ""))
		.map((a) => a.map((v) => v.split(/[?#]/)[0].split("/").slice(3).pop() || "index.html"));
}

// --- what runs --------------------------------------------------------------

/** What one command runs, from the one table of it (`runs.ts`). */
function runsOf(c: ShellCommand): Run[] {
	return codeRunBy(c.name, c.args.map(toArg)) ?? [];
}

const INTERPRETER =
	/^(?:python[\d.]*|pypy[\d.]*|node|nodejs|tsx|ts-node|bun|deno|ruby|perl|php|osascript|lua|luajit|julia|rscript|elixir|groovy)$/;

export function isInterpreter(name: string): boolean {
	return SHELLS.has(name) || INTERPRETER.test(name);
}

/** Code given on the command line or stdin to an interpreter that is not a shell. */
export function inlineCode(c: ShellCommand): Values | undefined {
	if (!INTERPRETER.test(c.name)) return undefined;
	const runs = runsOf(c);
	const inline = runs.flatMap((r) => (r.kind === "inline" ? toValues(r.code) : []));
	if (inline.length > 0) return inline;
	if (runs.some((r) => r.kind === "stdin") && c.stdin && !c.stdin.files) return c.stdin.text ?? [UNKNOWN];
	return undefined;
}

/** Test runners and tools whose file operands are code they execute. */
const FILE_RUNNERS = words("pytest vitest jest mocha ava tap rspec bats");

/** The files one command executes, as resolved paths. What those run in turn is the scan's to say. */
export function runs(c: ShellCommand, home: string): string[] {
	const out: string[] = [];
	const add = (a: Values | undefined): void => {
		for (const v of a ?? []) if (v) out.push(...resolveIn(v, c.cwd, home));
	};
	if (c.path.includes("/") || c.path.startsWith("~")) add([c.path]);
	if (c.name === "enable") add(optionValues(c.args, ["-f"])[0]);
	else if (c.name === "source" || c.name === ".") add(c.args[0]);
	else if (c.name === "make" || c.name === "gmake") {
		const named = optionValues(c.args, ["-f", "--file", "--makefile"]);
		if (named.length) for (const a of named) add(a);
		else
			for (const d of toolFolders(c, home, ["-C", "--directory"]))
				for (const f of ["GNUmakefile", "makefile", "Makefile"]) out.push(`${d}/${f}`);
	} else if (c.name === "just" || c.name === "task" || c.name === "rake") {
		for (const d of c.cwd)
			out.push(`${d}/${{ just: "justfile", task: "Taskfile.yml", rake: "Rakefile" }[c.name]}`);
	}
	for (const r of runsOf(c)) {
		if (r.kind === "file" && !r.optional) add(toValues(r.path));
		else if (r.kind === "stdin") out.push(...(c.stdin?.files ?? []));
		else if (r.kind === "module" && !hasMarker(r.name.text)) add([`${r.name.text.replaceAll(".", "/")}.py`]);
	}
	const tests = c.name.startsWith("python") && firstValues(c).includes("pytest");
	if (FILE_RUNNERS.has(c.name) || tests || (/^node/.test(c.name) && firstValues(c).includes("--test")))
		for (const a of operands(c.args))
			if (a.some((v) => /\.[a-z]{1,5}(?:::|$)/i.test(v))) add(a.map((v) => v.split("::")[0]));
	return [...new Set(out)];
}

/** Does it run a named script out of `package.json`? */
export function runsPackageScript(c: ShellCommand): boolean {
	return runsOf(c).some((r) => r.kind === "package-script" && r.names[1] !== "install" && !r.fallback);
}

/** `cat > file <<EOF`: the file and all it will hold. Undefined when either can't be told from the command. */
export function writtenText(c: ShellCommand): { path: string; text: string } | undefined {
	if (c.name !== "cat" || c.wrappers.length > 0 || c.redirects.length !== 1) return undefined;
	if (!c.args.every((a) => a.length === 1 && a[0] === "-")) return undefined;
	const [{ operator, target, fd }] = c.redirects;
	const { text, files, from } = c.stdin ?? {};
	if (!/^>\|?$/.test(operator) || (fd ?? 1) !== 1 || files || from) return undefined;
	if (target.length !== 1 || text?.length !== 1 || hasMarker(target[0]) || hasMarker(text[0]))
		return undefined;
	return { path: target[0], text: text[0] };
}
