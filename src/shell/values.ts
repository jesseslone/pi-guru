/**
 * What a shell word may stand for, and the arithmetic on it. A word is a list of every
 * value it may take. Text that is only known at run time is a marker character inside the value rather
 * than a failure, so `dist/$name` still has a known folder while `$name` alone does not.
 */

import { posix } from "node:path";
import { fromDisk, onWindows } from "../disk-path.ts";

const { basename } = posix;

/** Any text, possibly with slashes in it. */
export const UNKNOWN = "\u0000";
/** Unknown text that is known to hold no slash (a date, a number, a file's base name). */
export const TOKEN = "\u0005";
/** Unquoted glob characters, kept apart from quoted ones. */
export const GLOB_STAR = "\u0001";
export const GLOB_ONE = "\u0002";
export const GLOB_CLASS = "\u0003";
/** A field separator that came out of an unquoted expansion. */
export const SPLIT = "\u0004";

/** One word: every value it may take. */
export type Values = string[];

/** Most values one word is followed through. */
export const MAX_ALTS = 48;

export const words = (s: string): Set<string> => new Set(s.split(/\s+/).filter(Boolean));

export const cap = (a: Values): Values => (a.length > MAX_ALTS ? [UNKNOWN] : a);
export const union = (a: Values, b: Values): Values => cap([...new Set([...a, ...b])]);

/** Every combination of two values; past the bound, the start is kept and the rest is unknown. */
export function cross(a: Values, b: Values): Values {
	if (a.length === 1 && a[0] === "") return b;
	if (b.length === 1 && b[0] === "") return a;
	if (a.length * b.length > MAX_ALTS) return a.map((x) => x + UNKNOWN);
	return a.flatMap((x) => b.map((y) => x + y));
}

export function balanced(text: string): boolean {
	let open = 0;
	for (const c of text) {
		if (c === "(") open++;
		else if (c === ")" && --open < 0) return false;
	}
	return open === 0;
}

/** Mark where an unquoted expansion splits into words: at whitespace, or at the script's own IFS. */
export function splitFields(v: string, ifs: Values | undefined): string {
	const spaced = v.replace(/\s+/g, SPLIT);
	const extra = ifs?.join("").replace(/\s/g, "");
	return extra ? Array.from(spaced, (c) => (extra.includes(c) ? SPLIT : c)).join("") : spaced;
}

export function trimNewlines(v: string): string {
	let end = v.length;
	while (end > 0 && v[end - 1] === "\n") end--;
	return v.slice(0, end);
}

/** A command's name without its folder, in lower case; GNU tools as Homebrew names them (`grm`) are the tool. */
export function baseName(path: string): string {
	if (path === "") return "";
	let name = basename(path).toLowerCase();
	if (onWindows()) name = name.slice(name.lastIndexOf("\\") + 1).replace(/(?<=.)\.(?:exe|cmd|bat|com)$/, "");
	return name[0] === "g" && GNU.has(name.slice(1)) ? name.slice(1) : name;
}

const GNU = words(
	`awk base64 basename cat chgrp chmod chown chroot cp cut date dd df dirname du echo env expand find grep head id install join
	link ln ls make md5sum mkdir mktemp mv nice nohup nproc od paste printf ptx pwd readlink realpath rm rmdir sed seq sha1sum
	sha256sum shred shuf sleep sort split stat stdbuf stty tac tail tar tee test time timeout touch tr truncate tsort uname
	uniq unlink wc whoami xargs yes`,
);

/** True when a value holds text or a glob that is only known at run time. */
export function hasMarker(v: string): boolean {
	for (let i = 0; i < v.length; i++) if (v.charCodeAt(i) <= 5) return true;
	return false;
}

/** A value as ordinary text: markers become `unknown` and the glob characters they stand for. */
export function plain(v: string, unknown = "…"): string {
	return v
		.replaceAll(UNKNOWN, () => unknown)
		.replaceAll(TOKEN, unknown === "…" ? "…" : "0")
		.replaceAll(GLOB_STAR, "*")
		.replaceAll(GLOB_ONE, "?")
		.replaceAll(GLOB_CLASS, "[")
		.replaceAll(SPLIT, " ");
}

export function joinWords(args: Values[]): Values {
	if (args.every((a) => a.length === 1)) return [args.map((a) => a[0]).join(" ")];
	let out: Values = [""];
	args.forEach((a, i) => {
		out = cross(out, i ? a.map((v) => ` ${v}`) : a);
	});
	return out;
}

/** Mark the unquoted glob characters of a literal, reading its source text for backslashes. */
export function globs(text: string, value: string): string {
	if (!/[*?[]/.test(value) || value === "[") return value;
	const out: string[] = [];
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "\\") {
			i++;
			if (text[i] !== "\n") out.push(text[i] ?? "");
		} else out.push(c === "*" ? GLOB_STAR : c === "?" ? GLOB_ONE : c === "[" ? GLOB_CLASS : c);
	}
	return out.join("");
}

/** Brace expansion on source text, leaving quoted parts alone. */
export function expandBraces(text: string): string[] {
	let depth = 0;
	let start = -1;
	let commas: number[] = [];
	let quote = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "\\" && quote !== "'") {
			i++;
			continue;
		}
		if (quote) {
			if (c === quote) quote = "";
			continue;
		}
		if (c === "'" || c === '"') quote = c;
		else if (c === "$" && text[i + 1] === "{") {
			const close = text.indexOf("}", i);
			if (close > 0) i = close;
		} else if (c === "{") {
			if (depth++ === 0) {
				start = i;
				commas = [];
			}
		} else if (c === "," && depth === 1) commas.push(i);
		else if (c === "}" && depth > 0 && --depth === 0) {
			const range = /^(-?\d{1,9}|[a-zA-Z])\.\.(-?\d{1,9}|[a-zA-Z])(?:\.\.-?\d{1,9})?$/.exec(
				text.slice(start + 1, i),
			);
			if (commas.length === 0 && !range) continue;
			const items: string[] = [];
			if (range) {
				const num = /\d/.test(range[1]);
				const a = num ? Number(range[1]) : range[1].charCodeAt(0);
				const b = num ? Number(range[2]) : range[2].charCodeAt(0);
				if (Math.abs(b - a) >= MAX_ALTS) items.push("$RANDOM");
				else
					for (let n = a; a <= b ? n <= b : n >= b; n += a <= b ? 1 : -1)
						items.push(num ? String(n) : String.fromCharCode(n));
			} else {
				let from = start + 1;
				for (const at of [...commas, i]) {
					items.push(text.slice(from, at));
					from = at + 1;
				}
			}
			const tails = expandBraces(text.slice(i + 1));
			const out: string[] = [];
			for (const it of items)
				for (const e of expandBraces(it))
					for (const t of tails) {
						if (out.length > MAX_ALTS) return out;
						out.push(text.slice(0, start) + e + t);
					}
			return out;
		}
	}
	return [text];
}

/** `${v%pattern}` and friends, for the shapes that matter to paths. */
export function strip(value: string, op: string, pattern: string): string {
	if (op === "##" && pattern === "*/")
		return value.slice(value.lastIndexOf("/") + 1).replaceAll(UNKNOWN, TOKEN);
	if (op === "%" && pattern === "/*") {
		const at = value.lastIndexOf("/");
		return at < 0 ? value : value.slice(0, at);
	}
	if (/[*?[]/.test(pattern)) return value.includes(UNKNOWN) || value.includes("/") ? UNKNOWN : TOKEN;
	if (op[0] === "%") return value.endsWith(pattern) ? value.slice(0, value.length - pattern.length) : value;
	if (value.startsWith(pattern)) return value.slice(pattern.length);
	return value.startsWith(UNKNOWN) ? UNKNOWN : value;
}

/** Resolve a path word against each folder: `~`, `.`, `..` and `//`, keeping markers. */
export function resolveIn(raw: string, cwds: string[], home: string): string[] {
	return cwds.map((cwd) => {
		let p = fromDisk(raw);
		if (p[0] === "~") {
			const slash = p.indexOf("/");
			const user = p.slice(1, slash < 0 ? undefined : slash);
			const rest = slash < 0 ? "" : p.slice(slash);
			if (user === "" || user === basename(home)) p = home + rest;
			else if (user === "+") p = cwd + rest;
		} else p = p.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, () => home);
		if (p[0] === UNKNOWN) return p;
		if (p[0] !== "/") p = `${cwd}/${p}`;
		if (p[0] === UNKNOWN) return p;
		const out: string[] = [];
		for (const seg of p.split("/")) {
			if (seg === "" || seg === ".") continue;
			if (seg === "..") {
				if (out.at(-1)?.includes(UNKNOWN)) return UNKNOWN;
				out.pop();
			} else out.push(seg);
		}
		return `/${out.join("/")}`;
	});
}

/** True for a short-flag cluster holding `letter` (`-lc` holds `c`). Never for a long option. */
export function cluster(arg: string, letter: string): boolean {
	return arg.length < 24 && /^-[a-zA-Z0-9]+$/.test(arg) && arg.includes(letter);
}
