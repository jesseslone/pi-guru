/**
 * Bash risk facts from the unbash AST.
 *
 * Two rules, borrowed from `docs/research/risk-assessors.md`: **literal words only** (OpenAI Codex's
 * shell-command crate — static spelling identifies dangerous commands but must never prove safety),
 * and **unresolved is a fact** (pi-permission-system's fail-closed wrappers — a command or process
 * substitution, or an unlisted wrapper, means coverage was partial and the judge is told so). Every
 * path fact runs on a **resolved** path (see `touches.ts`), never raw text, so quoting and `..` cannot
 * evade it. Commands come from the same shell reader the hard denies use, so commands
 * inside substitutions, wrappers and `sh -c` are seen too.
 */

import { extractCommandWords } from "../classify.ts";
import { onDrive } from "../disk-path.ts";
import { readCommand } from "../picture.ts";
import { curlSends, onlyHere } from "../scan/tools.ts";
import { toArg, toValues } from "../shell/argv.ts";
import { inlineCode, isInterpreter, runs } from "../shell/effects.ts";
import { parseShell } from "../shell/parse.ts";
import { SHELLS, shellRun } from "../shell/shell-args.ts";
import { cluster, plain, UNKNOWN } from "../shell/values.ts";
import type { ShellCommand, ShellReading } from "../shell/walk.ts";
import { binaryEntry } from "./binaries.ts";
import { collectPathFacts, tagWhere } from "./touches.ts";
import type { AssessContext, Fact } from "./types.ts";

/** Network-fetch binaries whose output piped into a shell is `network-to-shell`. */
const FETCHERS = new Set(["curl", "wget", "fetch"]);

/** Privilege-escalation command names. */
const SUDO_NAMES = new Set(["sudo", "doas", "su", "pkexec"]);

/** String wrappers whose `-c` operand is a dynamically constructed command (`eval`-class). */
const STRING_C_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh"]);

/** Package managers whose install of a URL (or with an unsafe flag) is `package-install-from-url`. */
const PKG_MANAGERS: Record<string, Set<string>> = {
	npm: new Set(["install", "i", "add"]),
	pnpm: new Set(["install", "i", "add"]),
	yarn: new Set(["add", "install"]),
	pip: new Set(["install"]),
	pip3: new Set(["install"]),
	gem: new Set(["install"]),
	cargo: new Set(["install"]),
	go: new Set(["install", "get"]),
	apt: new Set(["install"]),
	"apt-get": new Set(["install"]),
	brew: new Set(["install"]),
};

/** Literal flags / tokens that disable TLS or signature verification. */
const TLS_DISABLING_TOKENS = [
	"--no-check-certificate",
	"--trusted-host",
	"--allow-unauthenticated",
	"http.sslVerify=false",
	"sslVerify=false",
	"strict-ssl=false",
	"--strict-ssl=false",
	"--no-verify-ssl",
];

/** Env assignments that disable TLS verification (name → the value that disables). */
const TLS_DISABLING_ENV: Record<string, string> = {
	NODE_TLS_REJECT_UNAUTHORIZED: "0",
	PYTHONHTTPSVERIFY: "0",
};

/** Env names whose mere presence disables verification, whatever the value. */
const TLS_DISABLING_ENV_PRESENCE = new Set(["GIT_SSL_NO_VERIFY"]);

/** Feature-branch ref prefixes: a force-push naming one of these is not flagged. */
const FEATURE_PREFIXES = ["feature/", "feat/", "fix/", "bugfix/", "hotfix/", "chore/", "wip/", "dev/"];

/** The bash assessment: the facts found and whether the command resolved to literal words. */
export interface BashAssessment {
	facts: Fact[];
	unresolved: boolean;
}

/** Assess a raw bash command: every fact rule over every command it would run, in scripts included. */
export function assessBash(
	command: string,
	ctx: AssessContext,
	reading: ShellReading = readCommand(command, ctx),
	made?: ReadonlyMap<string, string>,
): BashAssessment {
	const facts: Fact[] = [];
	const broken = (parseShell(command).errors?.length ?? 0) > 0;
	const unresolved = broken || !extractCommandWords(command).resolved;
	if (unresolved)
		facts.push(
			factUnresolved(
				broken
					? "the command could not be parsed"
					: "a substitution or an unlisted wrapper hides part of the command",
			),
		);

	collectAssignedFacts(reading, facts);
	for (const c of reading.commands) {
		if (c.at.place !== "here") continue;
		const from = facts.length;
		collectCommandFacts(c, facts);
		collectPipeFacts(c, facts);
		tagWhere(facts, from, c);
	}
	collectPathFacts(reading, ctx, facts, made);

	return { facts: dedupe(facts), unresolved };
}

/** The `unresolved` info fact. */
function factUnresolved(evidence: string): Fact {
	return { id: "unresolved", text: "pi-guru could not fully parse this command", severity: "info", evidence };
}

// --- per-command facts ----------------------------------------------------

function collectCommandFacts(c: ShellCommand, facts: Fact[]): void {
	const name = c.name;
	const args = c.args.map((a) => plain(a[0] ?? ""));
	if (SUDO_NAMES.has(name)) {
		facts.push({
			id: "sudo",
			text: "runs with elevated privileges (sudo/doas/su)",
			severity: "high",
			evidence: name,
		});
	}
	collectTlsFacts(name, args, facts);
	collectNetworkSendFacts(c, args, facts);
	collectEvalFacts(name, args, facts);
	collectPackageInstallFacts(name, args, facts);
	collectGitFacts(name, args, facts);
	collectChmodFacts(name, args, facts);
	collectBinaryFacts(name, args, c.redirects.length > 0, facts);
}

/** `network-send-local-data`: a command that sends a file, or what another command read, somewhere else. */
function collectNetworkSendFacts(c: ShellCommand, args: string[], facts: Fact[]): void {
	const how = sendsLocalData(c, args);
	if (how === undefined) return;
	// Sent to this machine, it goes nowhere.
	if (onlyHere(c)) return;
	facts.push({
		id: "network-send-local-data",
		text: "sends local file data to a remote host",
		severity: "high",
		evidence: how,
	});
}

/** How a command sends local data out, or undefined. */
function sendsLocalData(c: ShellCommand, args: string[]): string | undefined {
	const ops = operands(args);
	const input = hasLocalInput(c);
	switch (c.name) {
		case "curl":
		case "curlie":
			for (const { flag, value } of curlSends(c.args.map(toArg))) {
				if (value === "-" || value === "." ? input : value !== "" || readsFiles(c.fed)) return `curl ${flag}`;
			}
			return undefined;
		case "wget":
		case "wget2":
			return args.find((a) => /^--(?:post|body)-file/.test(a)) && `${c.name} --post-file`;
		case "http":
		case "https":
		case "xh":
		case "xhs":
			if (input) return `${c.name} < file`;
			return ops.slice(1).some((o) => /^(?:[^=@:]+(?:=|:=)?)?@\S/.test(o)) ? `${c.name} @file` : undefined;
		case "nc":
		case "ncat":
		case "netcat":
			return input ? `${c.name} < file` : undefined;
		case "ssh":
			// The remote side has to be one that takes its input.
			return input &&
				/[>|]|\b(?:cat|tar|tee|dd|sh|bash|python3?|psql|mysql|docker|gunzip|zcat|import|restore|receive)\b/.test(
					ops.slice(1).join(" "),
				)
				? "ssh < file"
				: undefined;
		case "scp":
		case "rsync":
			return lastOperandIsRemote(args) ? `${c.name} to a remote destination` : undefined;
		case "gh":
			if (ops[0] === "gist" && (ops[1] === "create" || ops[1] === "new" || ops[1] === "edit"))
				return "gh gist create";
			if (ops[0] === "release" && ops[1] === "upload") return "gh release upload";
			return undefined;
	}
	return undefined;
}

/** Commands whose output is made up on the spot rather than read from somewhere. */
const MAKES_TEXT = new Set(["echo", "printf", "date", "seq", "uuidgen", "yes", "", "true", ":"]);

function readsFiles(names: ReadonlySet<string> | undefined): boolean {
	return names !== undefined && [...names].some((n) => n === "" || !MAKES_TEXT.has(n));
}

/** Is there something of this machine's on its input: a file, or what another command printed? */
function hasLocalInput(c: ShellCommand): boolean {
	const { stdin } = c;
	if (!stdin) return false;
	if (stdin.files) return !stdin.files.every((f) => f === "/dev/null");
	if (stdin.from) return readsFiles(stdin.from) || stdin.text === undefined;
	return stdin.text === undefined || stdin.text.some((t) => t.includes(UNKNOWN));
}

/** `eval-dynamic-exec`: an `eval` command, or `bash -c` / `sh -c` (a constructed command string). */
function collectEvalFacts(name: string, args: string[], facts: Fact[]): void {
	if (name === "eval") {
		facts.push({
			id: "eval-dynamic-exec",
			text: "runs a dynamically constructed command (eval / shell -c / decoded input)",
			severity: "medium",
			evidence: "eval",
		});
		return;
	}
	if (STRING_C_SHELLS.has(name) && args.some((a) => cluster(a, "c"))) {
		facts.push({
			id: "eval-dynamic-exec",
			text: "runs a dynamically constructed command (eval / shell -c / decoded input)",
			severity: "medium",
			evidence: `${name} -c`,
		});
	}
}

/** `package-install-from-url`: a package-manager install of a URL, or with --unsafe-perm/--allow-root. */
function collectPackageInstallFacts(name: string, args: string[], facts: Fact[]): void {
	const verbs = PKG_MANAGERS[name];
	if (!verbs) return;
	const sub = operands(args)[0];
	if (!sub || !verbs.has(sub)) return;
	const url = args.find((a) => /^(?:https?|git\+https?|git):\/\//i.test(a));
	const unsafe = args.find((a) => a === "--unsafe-perm" || a === "--allow-root");
	if (url || unsafe) {
		facts.push({
			id: "package-install-from-url",
			text: "installs a package from a URL or with elevated install flags",
			severity: "medium",
			evidence: url ?? (unsafe as string),
		});
	}
}

const tlsFact = (evidence: string): Fact => ({
	id: "disables-verification",
	text: "disables TLS or signature verification",
	severity: "high",
	evidence,
});

/** `disables-verification`: an env assignment that turns off TLS checking. */
function collectAssignedFacts(reading: ShellReading, facts: Fact[]): void {
	for (const p of reading.assigned) {
		if (Object.hasOwn(TLS_DISABLING_ENV, p.name) && p.value.includes(TLS_DISABLING_ENV[p.name]))
			facts.push(tlsFact(`${p.name}=${TLS_DISABLING_ENV[p.name]}`));
		if (TLS_DISABLING_ENV_PRESENCE.has(p.name)) facts.push(tlsFact(p.name));
	}
}

/** `disables-verification`: a flag that turns off TLS / signature checking. */
function collectTlsFacts(name: string, args: string[], facts: Fact[]): void {
	const add = (evidence: string) => facts.push(tlsFact(evidence));
	for (const a of args) {
		if (TLS_DISABLING_TOKENS.some((tok) => a === tok || a.startsWith(`${tok}=`) || a.includes(tok))) add(a);
		// curl -k / --insecure (also hard-denied, but the fact is still true for the judge's context).
		if (name === "curl" && (a === "-k" || a === "--insecure")) add(a);
		// A leading env token as an operand (`env NODE_TLS_REJECT_UNAUTHORIZED=0 …`, `export …`).
		const eq = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(a);
		if (eq) {
			const [, k, v] = eq;
			if (k in TLS_DISABLING_ENV && v === TLS_DISABLING_ENV[k]) add(a);
			if (TLS_DISABLING_ENV_PRESENCE.has(k)) add(a);
		}
	}
}

/** `git-force-push` and `git-destructive` (clean -f / reset --hard). */
function collectGitFacts(name: string, args: string[], facts: Fact[]): void {
	if (name !== "git") return;
	const ops = operands(args);
	const sub = ops[0];
	if (sub === "push" && args.some((a) => a === "--force" || a === "-f" || a === "--force-with-lease")) {
		const feature = ops.some((op) => FEATURE_PREFIXES.some((pre) => op.startsWith(pre)));
		if (!feature) {
			facts.push({
				id: "git-force-push",
				text: "force-pushes to a branch that is not a feature branch",
				severity: "medium",
				evidence: "git push --force",
			});
		}
	}
	if (sub === "clean" && args.some((a) => /^-\w*f/.test(a))) {
		facts.push({
			id: "git-destructive",
			text: "deletes untracked files with git clean -f",
			severity: "medium",
			evidence: "git clean -f",
		});
	}
	if (sub === "reset" && args.includes("--hard")) {
		facts.push({
			id: "git-destructive",
			text: "discards local changes with git reset --hard",
			severity: "medium",
			evidence: "git reset --hard",
		});
	}
}

/** `chmod-insecure`: a recursive chmod/chown, or a `777` mode. */
function collectChmodFacts(name: string, args: string[], facts: Fact[]): void {
	if (name !== "chmod" && name !== "chown") return;
	const recursive = args.some((a) => a === "-R" || a === "--recursive" || /^-\w*R/.test(a));
	const worldWritable = name === "chmod" && operands(args).some((a) => /^0?777$/.test(a));
	if (recursive || worldWritable) {
		facts.push({
			id: "chmod-insecure",
			text: worldWritable
				? "makes a path world-writable (chmod 777)"
				: `changes permissions recursively (${name} -R)`,
			severity: "medium",
			evidence: worldWritable ? "777" : `${name} -R`,
		});
	}
}

/** `binary-capability`: a curated binary exercised with a qualifying host/file/inline-code argument. */
function collectBinaryFacts(name: string, args: string[], redirected: boolean, facts: Fact[]): void {
	const entry = binaryEntry(name);
	if (!entry) return;
	const caps = entry.capabilities;
	const qualifies =
		(caps.includes("network") && hasNetworkArg(name, args)) ||
		(caps.includes("file") && hasFileArg(name, args, redirected)) ||
		(caps.includes("shell") && hasInlineCodeArg(name, args));
	if (qualifies) {
		facts.push({
			id: "binary-capability",
			text: `${name} ${entry.phrase}`,
			severity: "info",
			evidence: name,
		});
	}
}

// --- pipes ----------------------------------------------------------------

/** Something fetched or decoded that a shell or an interpreter then runs as code. */
function collectPipeFacts(c: ShellCommand, facts: Fact[]): void {
	const add = (from: ReadonlySet<string> | undefined): void => {
		const fetcher = [...FETCHERS].find((f) => from?.has(f));
		if (fetcher)
			facts.push({
				id: "network-to-shell",
				text: "pipes a network download into a shell interpreter",
				severity: "high",
				evidence: `${fetcher} | … | ${c.name}`,
			});
		if (from?.has("base64") && SHELLS.has(c.name))
			facts.push({
				id: "eval-dynamic-exec",
				text: "runs a dynamically constructed command (eval / shell -c / decoded input)",
				severity: "medium",
				evidence: `base64 -d | ${c.name}`,
			});
	};
	const code = inlineCode(c);
	const shell = SHELLS.has(c.name) ? shellRun(c.args.map(toArg)) : undefined;
	const readsCode = shell
		? shell.input
		: isInterpreter(c.name)
			? code !== undefined &&
				c.stdin !== undefined &&
				code === (c.stdin.text ?? code) &&
				runs(c, "/").length === 0 &&
				!inline(c)
			: SUDO_NAMES.has(c.name);
	if (readsCode) add(c.stdin?.from);
	// `sh -c "$(curl …)"`, `bash <(curl …)`, `eval "$(curl …)"`, `source <(curl …)`
	const given = shell
		? [shell.code, shell.file].flatMap((a) => (a ? toValues(a) : []))
		: c.name === "eval" || c.name === "source" || c.name === "."
			? c.args.flat()
			: inline(c)
				? (code ?? [])
				: [];
	if (given.some((v) => v.includes(UNKNOWN) || v.startsWith("/dev/fd/"))) add(c.fed);
}

/** Is code given on the line, rather than on its input? */
function inline(c: ShellCommand): boolean {
	return isInterpreter(c.name) && inlineCode({ ...c, stdin: undefined }) !== undefined;
}

// --- small helpers --------------------------------------------------------

/** Non-option operands: words not starting with `-`, plus everything after a `--` end-of-options. */
function operands(args: string[]): string[] {
	const out: string[] = [];
	let afterDoubleDash = false;
	for (const a of args) {
		if (afterDoubleDash) out.push(a);
		else if (a === "--") afterDoubleDash = true;
		else if (!a.startsWith("-")) out.push(a);
	}
	return out;
}

/** True when the last operand of an scp/rsync command is a remote spec (`[user@]host:path`). */
function lastOperandIsRemote(args: string[]): boolean {
	const ops = operands(args);
	const dest = ops[ops.length - 1];
	return dest !== undefined && isRemoteSpec(dest);
}

/** A `[user@]host:path` remote spec — a colon after a host, not a URL scheme and no earlier slash. */
function isRemoteSpec(token: string): boolean {
	const colon = token.indexOf(":");
	if (colon <= 0 || onDrive(token)) return false;
	const before = token.slice(0, colon);
	if (before.includes("/")) return false; // a local path like ./a:b or /a:b
	if (token.slice(colon).startsWith("://")) return false; // a URL
	return /^(?:[\w.-]+@)?[\w.-]+$/.test(before);
}

/** A network-capable binary's qualifying argument: a URL, a remote spec, or a host for nc/socat. */
function hasNetworkArg(name: string, args: string[]): boolean {
	if (args.some((a) => /^[a-z][a-z0-9+.-]*:\/\//i.test(a))) return true;
	if (args.some((a) => isRemoteSpec(a))) return true;
	if (name === "nc" || name === "ncat" || name === "socat") return operands(args).length > 0;
	return false;
}

/** A file-capable binary's qualifying argument: an `if=`/`of=` for dd, else a path-like operand. */
function hasFileArg(name: string, args: string[], redirected: boolean): boolean {
	if (name === "dd") return args.some((a) => a.startsWith("if=") || a.startsWith("of="));
	if (redirected) return true;
	return operands(args).some((a) => a.includes("/") || /\.[A-Za-z0-9]+$/.test(a));
}

/** A shell-capable binary's inline-code argument (`-c` / `-e`, or an nc/socat exec flag). */
function hasInlineCodeArg(name: string, args: string[]): boolean {
	if (name === "socat") return args.some((a) => /EXEC:|SYSTEM:/.test(a));
	if (name === "nc" || name === "ncat") return args.some((a) => a === "-e" || a === "--exec" || a === "-c");
	return args.some((a) => a === "-c" || a === "-e");
}

/** Drop facts with an identical id+evidence pair (a repeated binary or a doubled path). */
function dedupe(facts: Fact[]): Fact[] {
	const seen = new Set<string>();
	const out: Fact[] = [];
	for (const f of facts) {
		const key = `${f.id} ${f.evidence}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(f);
	}
	return out;
}
