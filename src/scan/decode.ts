/**
 * Deterministic decoder for the script scanner.
 *
 * Code that hides a host or a network API behind an encoding is still code that will run, so the
 * scanner decodes the common obfuscations to a fixed point and re-scans every decoded string for
 * hosts and APIs. This module is the decode half: it takes a source string, finds candidate encoded
 * fragments inside it, decodes each one layer, and recurses on the result — base64 / urlsafe base64,
 * hex, `\x`/`\u`/octal escapes, percent-encoding, `String.fromCharCode(...)` / `chr(..)` literal
 * joins, literal string concatenation, and rot13 (only where the code itself calls rot13).
 *
 * No LLM, no code execution: every transform is a pure string operation. Bounded by a depth cap and
 * an output-size cap so a decode bomb cannot run away.
 */

import { joinedLiterals, literals, trimEnd } from "../linear.ts";
import type { Budget } from "./budget.ts";

/** One decoded string, with the chain of encodings that produced it and the fragment it came from. */
export interface Decoded {
	/** The decoded text. */
	value: string;
	/** The encodings applied, outermost first (e.g. `["base64", "hex"]`). */
	encodings: string[];
	/** The original encoded fragment as it appeared in the source. */
	source: string;
	/** Offset of that fragment in the source. */
	index: number;
}

export interface DecodeOptions {
	/** Stops early when spent; the caller reports the scan as incomplete. */
	budget?: Budget;
	/** Maximum nesting depth to follow (default 5). */
	maxDepth?: number;
	/** Maximum length of a decoded string to keep/recurse on (default 64 KiB). */
	maxOutput?: number;
}

const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_OUTPUT = 64 * 1024;
/** Most decoded strings kept from one source. */
const MAX_DECODED = 500;

/** One decoded fragment, with its offset in the text it was found in. */
interface Found {
	value: string;
	source: string;
	index: number;
}

/** A single decode layer: find fragments of one encoding in `text` and return their decodings. */
interface Layer {
	name: string;
	decode(text: string): Found[];
}

/**
 * Decode `input` to a fixed point, returning every decoded string found at any layer. Each layer's
 * output is itself re-scanned (up to `maxDepth`), so nested encodings (base64 of hex, …) surface.
 */
export function decodeToFixedPoint(input: string, opts: DecodeOptions = {}): Decoded[] {
	const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
	const maxOutput = opts.maxOutput ?? DEFAULT_MAX_OUTPUT;
	const out: Decoded[] = [];
	const seen = new Set<string>();

	const visit = (text: string, encodings: string[], root: Found | undefined, depth: number): void => {
		if (depth > maxDepth) return;
		for (const layer of LAYERS) {
			for (const found of layer.decode(text)) {
				if (out.length >= MAX_DECODED) opts.budget?.exhaust();
				if (out.length >= MAX_DECODED || opts.budget?.spent()) return;
				if (found.value.length === 0 || found.value.length > maxOutput) continue;
				if (found.value === text) continue; // no progress
				const chain = [...encodings, layer.name];
				const key = `${chain.join(">")}:${found.value}`;
				if (seen.has(key)) continue;
				seen.add(key);
				const from = root ?? found;
				out.push({ value: found.value, encodings: chain, source: from.source, index: from.index });
				visit(found.value, chain, from, depth + 1);
			}
		}
	};

	visit(input, [], undefined, 0);
	return out;
}

// --- layers ---------------------------------------------------------------

/** A run of base64 (standard or urlsafe) long enough not to be an ordinary identifier. */
const BASE64_RE = /[A-Za-z0-9+/_-]{16,}={0,2}/g;

/** A run of hex pairs long enough not to be a short constant (even length, ≥ 8 bytes). */
const HEX_RE = /\b(?:[0-9a-fA-F]{2}){8,}\b/g;

const LAYERS: Layer[] = [
	{
		name: "base64",
		decode(text) {
			const out: Found[] = [];
			for (const m of text.matchAll(BASE64_RE)) {
				const raw = m[0];
				const decoded = tryBase64(raw);
				if (decoded !== undefined) out.push({ value: decoded, source: raw, index: m.index });
			}
			return out;
		},
	},
	{
		name: "hex",
		decode(text) {
			const out: Found[] = [];
			for (const m of text.matchAll(HEX_RE)) {
				const raw = m[0];
				const decoded = tryHex(raw);
				if (decoded !== undefined) out.push({ value: decoded, source: raw, index: m.index });
			}
			return out;
		},
	},
	{ name: "escape", decode: decodeEscapes },
	{ name: "percent", decode: decodePercent },
	{ name: "charcode", decode: decodeCharCodes },
	{ name: "concat", decode: decodeConcat },
	{ name: "rot13", decode: decodeRot13 },
];

/** `String.fromCharCode(101, 118, …)` or a run of `chr(101)+chr(118)+…` with literal args. */
const FROMCHARCODE_RE = /(?:String\.)?fromCharCode\(([0-9\s,]+)\)/g;
const CHR_RUN_RE = /(?:chr\(\s{0,20}\d+\s{0,20}\)\s{0,20}(?:[+.,]\s{0,20})?){2,}/g;

/** The character for a code, or nothing for a number no string can hold. */
function codePoint(code: number): string {
	return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

function decodeCharCodes(text: string): Found[] {
	const out: Found[] = [];
	for (const m of text.matchAll(FROMCHARCODE_RE)) {
		const value = m[1]
			.split(",")
			.map((n) => n.trim())
			.filter((n) => n !== "")
			.map((n) => codePoint(Number(n)))
			.join("");
		if (isMostlyPrintable(value)) out.push({ value, source: m[0], index: m.index });
	}
	for (const m of text.matchAll(CHR_RUN_RE)) {
		const codes = [...m[0].matchAll(/chr\(\s*(\d+)\s*\)/g)].map((c) => Number(c[1]));
		const value = codes.map(codePoint).join("");
		if (isMostlyPrintable(value)) out.push({ value, source: m[0], index: m.index });
	}
	return out;
}

/** Two or more adjacent string literals joined by `+`, concatenated into one value. */
function decodeConcat(text: string): Found[] {
	return joinedLiterals(text).map(({ start, end, parts }) => ({
		value: parts.join(""),
		source: text.slice(start, end),
		index: start,
	}));
}

/** Each string literal, rot13-decoded — only applied when the surrounding code calls rot13. */
function decodeRot13(text: string): Found[] {
	if (!/\brot13\b/i.test(text)) return [];
	const out: Found[] = [];
	for (const { start, end, text: inner } of literals(text)) {
		if (inner.toLowerCase() === "rot13") continue; // the algorithm name itself
		const value = rot13(inner);
		if (value !== inner) out.push({ value, source: text.slice(start, end), index: start });
	}
	return out;
}

function rot13(s: string): string {
	return s.replace(/[a-zA-Z]/g, (c) => {
		const base = c <= "Z" ? 65 : 97;
		return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
	});
}

/** A run of two or more consecutive `\x`/`\u`/octal escapes, decoded to its characters. */
const ESCAPE_RUN_RE = /(?:\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\[0-3]?[0-7]{2}){2,}/g;

function decodeEscapes(text: string): Found[] {
	const out: Found[] = [];
	for (const m of text.matchAll(ESCAPE_RUN_RE)) {
		const raw = m[0];
		let value = "";
		for (const esc of raw.matchAll(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})|\\([0-3]?[0-7]{2})/g)) {
			const code = esc[1] ? parseInt(esc[1], 16) : esc[2] ? parseInt(esc[2], 16) : parseInt(esc[3], 8);
			value += codePoint(code);
		}
		if (isMostlyPrintable(value)) out.push({ value, source: raw, index: m.index });
	}
	return out;
}

/** A run of two or more consecutive `%HH` percent escapes, decoded to its characters. */
const PERCENT_RUN_RE = /(?:%[0-9a-fA-F]{2}){2,}/g;

function decodePercent(text: string): Found[] {
	const out: Found[] = [];
	for (const m of text.matchAll(PERCENT_RUN_RE)) {
		const raw = m[0];
		let value: string;
		try {
			value = decodeURIComponent(raw);
		} catch {
			continue;
		}
		if (value !== raw && isMostlyPrintable(value)) out.push({ value, source: raw, index: m.index });
	}
	return out;
}

/** Decode a base64 / urlsafe-base64 run, or undefined when it is not valid printable text. */
function tryBase64(raw: string): string | undefined {
	const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
	// Standard base64 is 4-aligned; tolerate missing padding by padding to a multiple of 4.
	const padded = normalized + "=".repeat((4 - (trimEnd(normalized, "=").length % 4)) % 4);
	let decoded: Buffer;
	try {
		decoded = Buffer.from(padded, "base64");
	} catch {
		return undefined;
	}
	if (decoded.length === 0) return undefined;
	// Reject a decode that loses data (not genuine base64) or yields mostly non-printable bytes.
	const reencoded = trimEnd(decoded.toString("base64"), "=");
	if (reencoded !== trimEnd(normalized, "=")) return undefined;
	const text = decoded.toString("utf8");
	if (!isMostlyPrintable(text)) return undefined;
	return text;
}

/** Decode an even-length hex run, or undefined when it yields mostly non-printable text. */
function tryHex(raw: string): string | undefined {
	if (raw.length % 2 !== 0) return undefined;
	const text = Buffer.from(raw, "hex").toString("utf8");
	if (!isMostlyPrintable(text)) return undefined;
	return text;
}

/** True when `s` is mostly printable text (so a decode that produced binary garbage is dropped). */
function isMostlyPrintable(s: string): boolean {
	if (s.length === 0) return false;
	let printable = 0;
	for (const ch of s) {
		const code = ch.codePointAt(0) ?? 0;
		if (code === 9 || code === 10 || code === 13 || (code >= 0x20 && code !== 0x7f)) printable++;
	}
	return printable / [...s].length >= 0.85;
}
