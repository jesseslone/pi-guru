/**
 * Hard denies: deterministic rules that block a change call before the gate, that no judge mode or
 * session allow can override (CONTEXT.md).
 *
 * The built-in rules cover recursive deletes of root, home and the project folder itself; crontab edits;
 * turning off certificate checks; `chmod 777` on root or home; and, in `protect.ts`, shell startup
 * files, `authorized_keys`, and everything that decides whether pi-guru runs. They work on parsed
 * commands and resolved paths. A person's own rules are regexes on the raw text.
 */

import { readCommand } from "./picture.ts";
import {
	defaultProtect,
	fold,
	forms,
	type ProtectContext,
	protectBash,
	protectWrite,
	type WriteDetails,
	whereIs,
} from "./protect.ts";
import { onlyHere } from "./scan/tools.ts";
import { curlOptions, firstValues, operands, type Target, targets } from "./shell/effects.ts";
import { cluster, GLOB_STAR, hasMarker } from "./shell/values.ts";
import type { ShellCommand, ShellReading } from "./shell/walk.ts";

export interface HardDenyRule {
	/** Regex source string, so config rules can be merged in as plain strings. */
	source: string;
	flags: string;
	reason: string;
}

/** A compiled rule: its RegExp and the reason to report. */
export interface CompiledRule {
	re: RegExp;
	reason: string;
}

/** Longest piece of a subject one configured regex is run on at a time. */
const WINDOW = 10_000;
/** How much consecutive pieces share, so a match across a boundary is still seen. */
const OVERLAP = 2_000;

/**
 * Reject the catastrophic-backtracking signature: an unbounded quantifier (`*`, `+`,
 * `{n,}`) applied to a group that itself contains an unbounded quantifier (star height
 * ≥ 2, e.g. `(a+)+`). A single left-to-right scan tracking group nesting — no full parse.
 * Configured hard-deny sources that trip this are dropped rather than run, so a project or
 * global config cannot ReDoS the gate.
 */
export function hasCatastrophicBacktracking(source: string): boolean {
	const unboundedAt = (i: number): boolean => {
		const c = source[i];
		if (c === "*" || c === "+") return true;
		if (c === "{") return /^\{\d*,\}/.test(source.slice(i)); // {n,} — no upper bound
		return false;
	};
	// One flag per open group: has it seen an unbounded quantifier at its own level?
	const groupHasUnbounded: boolean[] = [];
	let escaped = false;
	let inClass = false;
	for (let i = 0; i < source.length; i++) {
		const c = source[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (c === "\\") {
			escaped = true;
			continue;
		}
		if (inClass) {
			if (c === "]") inClass = false;
			continue;
		}
		if (c === "[") {
			inClass = true;
		} else if (c === "(") {
			groupHasUnbounded.push(false);
		} else if (c === ")") {
			const innerHadUnbounded = groupHasUnbounded.pop() ?? false;
			if (unboundedAt(i + 1)) {
				if (innerHadUnbounded) return true; // nested unbounded quantifiers → ReDoS
				if (groupHasUnbounded.length > 0) groupHasUnbounded[groupHasUnbounded.length - 1] = true;
			}
		} else if ((c === "*" || c === "+" || c === "{") && unboundedAt(i)) {
			if (groupHasUnbounded.length > 0) groupHasUnbounded[groupHasUnbounded.length - 1] = true;
		}
	}
	return false;
}

/**
 * Compile a rule list into RegExp objects, skipping any that fail to compile or that carry
 * the catastrophic-backtracking signature.
 */
export function compileRules(rules: HardDenyRule[]): CompiledRule[] {
	const compiled: CompiledRule[] = [];
	for (const rule of rules) {
		if (hasCatastrophicBacktracking(rule.source)) {
			// A ReDoS-prone config regex is dropped rather than allowed to hang the gate.
			continue;
		}
		try {
			compiled.push({
				re: new RegExp(rule.source, rule.flags),
				reason: rule.reason,
			});
		} catch {
			// A malformed config regex is ignored rather than crashing the gate.
		}
	}
	return compiled;
}

/**
 * Test a subject against every configured rule, in overlapping pieces: all of it is read however
 * long it is, and a slow regex still only ever sees a bounded piece (the design notes).
 */
function configured(subject: string, rules: CompiledRule[]): string | undefined {
	if (rules.length === 0) return undefined;
	for (let at = 0; ; at += WINDOW - OVERLAP) {
		const piece = subject.slice(at, at + WINDOW);
		for (const { re, reason } of rules) {
			re.lastIndex = 0;
			if (re.test(piece)) return reason;
		}
		if (at + WINDOW >= subject.length) return undefined;
	}
}

/**
 * Hard-deny a bash command. The built-in rules look at the commands it would run and their resolved
 * arguments, so quoting, `cd`, wrappers and padding do not hide one, and a word inside a commit
 * message or a search does not trip one. Configured rules match the raw text.
 */
export function hardDenyBash(
	command: string,
	rules: CompiledRule[],
	ctx: ProtectContext = defaultProtect(process.cwd()),
	reading: ShellReading = readCommand(command, ctx),
): string | undefined {
	return hardDenials(command, rules, ctx, reading)[0];
}

/** Every reason a bash command is hard-denied for, so a person who overrides one has seen them all. */
export function hardDenials(
	command: string,
	rules: CompiledRule[],
	ctx: ProtectContext,
	reading: ShellReading = readCommand(command, ctx),
): string[] {
	const out: string[] = [];
	const proxied = reading.assigned.some(
		(a) => /^(?:https?|all)_proxy$/i.test(a.name) && a.value.some((v) => v !== ""),
	);
	for (const c of reading.commands) {
		const reason = c.at.place === "here" ? deniedCommand(c, ctx, proxied) : undefined;
		if (reason) out.push(reason + whereIs(c.at));
	}
	for (const { name, value } of reading.assigned) {
		if (name === "NODE_TLS_REJECT_UNAUTHORIZED" && value.some((v) => v.trim() === "0"))
			out.push("TLS verification disabled (NODE_TLS_REJECT_UNAUTHORIZED=0)");
		if (name === "GIT_SSL_NO_VERIFY" && value.some((v) => !/^(?:|0|false|no|off)$/i.test(v)))
			out.push("TLS verification disabled (GIT_SSL_NO_VERIFY)");
	}
	const own = configured(command, rules);
	return [...new Set([...out, ...protectBash(command, reading, ctx), ...(own ? [own] : [])])];
}

/** Hard-deny a write or edit by its target path, and by what it would put in an environment file. */
export function hardDenyPath(
	path: string,
	rules: CompiledRule[],
	ctx: ProtectContext = defaultProtect(process.cwd()),
	content = "",
	how: WriteDetails = {},
): string | undefined {
	return protectWrite(path, content, ctx, how) ?? configured(path, rules);
}

/** Compile the configured hard-deny rules (regex source strings from the config). */
export function buildRules(extraSources: readonly string[] = []): CompiledRule[] {
	return compileRules(
		extraSources.map((source) => ({ source, flags: "", reason: "blocked by a configured hard-deny rule" })),
	);
}

// --- built-in rules -------------------------------------------------------

/** The built-in rules on one parsed command. The list began as czottmann/pi-automode's (MIT). */
function deniedCommand(c: ShellCommand, ctx: ProtectContext, proxied: boolean): string | undefined {
	switch (c.name) {
		case "rm":
		case "rimraf":
		case "del-cli":
		case "del":
		case "trash":
			for (const t of targets(c, ctx.home)) {
				const where = wholeFolder(t, ctx);
				if (where) return `recursive delete of ${where}`;
			}
			return undefined;
		case "crontab":
			return firstValues(c).some((a) => cluster(a, "l")) ? undefined : "crontab modification";
		case "curl":
			// A development server on this machine has no certificate anyone signed, and nobody sits in between.
			return curlOptions(c).insecure && !(onlyHere(c) && !proxied)
				? "curl with TLS verification disabled"
				: undefined;
		case "chmod": {
			const ops = operands(c.args).flat();
			if (!ops.some((o) => /^0{0,4}777$|^(?:a|ugo)?[+=]rwx$/.test(o))) return undefined;
			return targets(c, ctx.home).some((t) => ["/", fold(ctx.home)].some((root) => forms(t).includes(root)))
				? "chmod 777 on root or home"
				: undefined;
		}
	}
	return undefined;
}

/** Name the folder an `rm` empties, when it is root, home, or the folder pi was started in. */
function wholeFolder(t: Target, ctx: ProtectContext): string | undefined {
	const home = fold(ctx.home);
	const project = fold(ctx.cwd);
	for (const p of forms(t)) {
		// `X/*` empties X.
		const slash = p.lastIndexOf("/");
		const all = p.slice(slash + 1) === GLOB_STAR;
		const folder = all ? p.slice(0, slash) || "/" : p;
		if (hasMarker(folder) || !(t.recursive || all)) continue;
		if (folder === "/") return "the whole disk";
		if (folder === home) return "your home folder";
		if (home.startsWith(`${folder}/`)) return "a folder that holds your home folder";
		// `rm -rf ./*` leaves the project folder and what is hidden in it; that is asked about (`touches.ts`).
		if (all && folder === project) continue;
		if (t.recursive && folder === project) return "the project folder";
		if (t.recursive && project.startsWith(`${folder}/`)) return "a folder that holds the project";
	}
	return undefined;
}
