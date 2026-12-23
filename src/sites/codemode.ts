/**
 * Where a pi `codemode` script reaches.
 *
 * The model writes JavaScript such as `await tools.mcp__playwright.browser_navigate({url})`. pi fires
 * `tool_call` for the outer `codemode` call and again for every nested call, so a host that is only a
 * nested call's argument gets checked there, by the rules for that tool. Asking about it on the outer
 * call as well would prompt on every free navigation.
 *
 * As of pi 1.10 the script runs in a QuickJS VM with no `fetch`, timers, `process` or modules, so
 * nested calls are its only way out (a script that is nothing but such calls: `codemode-calls.ts`). This does not lean on that: a host found anywhere else in the
 * script, a network call, or a URL put together from pieces is still reported, as is everything when
 * the script can't be read reliably.
 */

import { classifyTool } from "../classify.ts";
import { type DestinationScan, extractDestinations } from "./extract.ts";

const NETWORK_CALL = /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|import)\b\s*\(/;
const NETWORK_CALLS = new RegExp(NETWORK_CALL, "g");

export function codemodeDestinations(code: string, readOnlyTools: readonly string[]): DestinationScan {
	const masked = maskLiterals(code);
	let rest = code;
	let restMasked = masked?.text ?? code;
	if (masked) {
		const blanked = [...masked.comments];
		restMasked = without(restMasked, blanked);
		const rebound = /\b(?:const|let|var|function|class)\s+tools\b|\btools\s*=(?!=)|[{,]\s*tools\s*[,}]/.test(
			masked.text,
		);
		if (!rebound) {
			const closes = closingParens(masked.text);
			// Past the end of the last call left to its own check, everything inside it is as well.
			let done = 0;
			const connects = [...masked.text.matchAll(NETWORK_CALLS)].map((m) => m.index);
			let next = 0;
			for (const m of masked.text.matchAll(/(?<![\w$.])tools((?:\s*\.\s*[\w$]+){1,8})\s*\(/g)) {
				const open = m.index + m[0].length - 1;
				if (open < done) continue;
				const close = closes.get(open) ?? -1;
				const name = m[1].replace(/\s/g, "").slice(1).split(".").join("__");
				if (close === -1 || !isGated(name, readOnlyTools)) continue;
				while (connects[next] < open) next++;
				if (connects[next] < close) continue;
				blanked.push([open + 1, close]);
				done = close;
			}
			restMasked = without(restMasked, blanked);
			const urls = constUrls(masked.text, restMasked);
			blanked.push(...urls);
			restMasked = without(restMasked, urls);
		}
		rest = without(rest, blanked);
	}
	const scan = extractDestinations({ toolName: "codemode", kind: "other", title: "", detail: rest });
	if (scan.unknown) return scan;
	const builtUrl = /["'`](?:(?:https?|wss?):)?\/\/["'`]/i.test(rest);
	if (builtUrl || (scan.hosts.length === 0 && NETWORK_CALL.test(restMasked))) {
		return { ...scan, unknown: true, unknownReason: "the script builds a network target at runtime" };
	}
	return scan;
}

/**
 * Plain strings held in a `const` that is mentioned nowhere but in the arguments already left to nested
 * calls: whatever such a call does with the string, its own check sees the result.
 */
function constUrls(masked: string, rest: string): [number, number][] {
	if (/\b(?:eval|Function|globalThis)\b/.test(masked)) return [];
	const out: [number, number][] = [];
	const mentions = new Map<string, number>();
	for (const [word] of rest.matchAll(/[\w$]+/g)) mentions.set(word, (mentions.get(word) ?? 0) + 1);
	for (const m of masked.matchAll(/\bconst\s+([\w$]+)\s*=\s*(["'`])( *)\2\s*(?=[;,\n]|$)/g)) {
		if (mentions.get(m[1]) !== 1) continue; // more than the declaration itself
		const open = m.index + m[0].indexOf(m[2]);
		out.push([open + 1, open + 1 + m[3].length]);
	}
	return out;
}

/** Whether the nested call is stopped by pi-guru itself, matching names the way codemode spells them. */
export function isGated(name: string, readOnlyTools: readonly string[]): boolean {
	const spell = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_");
	return classifyTool(spell(name)) === "change" && !readOnlyTools.some((t) => spell(t) === spell(name));
}

/** Where each `(` is closed. */
function closingParens(text: string): Map<number, number> {
	const close = new Map<number, number>();
	const open: number[] = [];
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "(") open.push(i);
		else if (text[i] === ")") {
			const at = open.pop();
			if (at !== undefined) close.set(at, i);
		}
	}
	return close;
}

/** The text with these stretches blanked, at the same offsets. */
function without(text: string, stretches: readonly [number, number][]): string {
	const parts: string[] = [];
	let at = 0;
	for (const [from, to] of [...stretches].sort((a, b) => a[0] - b[0])) {
		if (to <= at) continue;
		const start = Math.max(at, from);
		parts.push(text.slice(at, start), text.slice(start, to).replace(/[^\n]/g, " "));
		at = to;
	}
	parts.push(text.slice(at));
	return parts.join("");
}

/**
 * The script with the contents of strings and comments blanked, at the same offsets, plus the comment
 * ranges. `${…}` in a template stays visible, since it is code. Undefined when brackets or quotes
 * don't balance: the script is broken, or something here (such as a regex literal) was misread.
 */
function maskLiterals(code: string): { text: string; comments: [number, number][] } | undefined {
	const out = code.split("");
	const comments: [number, number][] = [];
	const stack: string[] = []; // open brackets; "`" marks a template, "${" an interpolation in one
	const closes: Record<string, string[]> = { ")": ["("], "]": ["["], "}": ["{", "${"] };
	const hide = (from: number, to: number) => {
		for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
	};
	let i = 0;
	while (i < code.length) {
		if (stack.at(-1) === "`") {
			if (code[i] === "`") stack.pop();
			else if (code[i] === "\\") hide(i, ++i + 1);
			else if (code.startsWith("${", i)) {
				stack.push("${");
				i++;
			} else hide(i, i + 1);
			i++;
			continue;
		}
		const c = code[i];
		if (code.startsWith("//", i) || code.startsWith("/*", i)) {
			const end = code[i + 1] === "/" ? code.indexOf("\n", i) : code.indexOf("*/", i + 2);
			if (end === -1 && code[i + 1] === "*") return undefined;
			const to = end === -1 ? code.length : code[i + 1] === "/" ? end : end + 2;
			hide(i, to);
			comments.push([i, to]);
			i = to;
			continue;
		}
		if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < code.length && code[j] !== c) {
				if (code[j] === "\n") return undefined;
				j += code[j] === "\\" ? 2 : 1;
			}
			if (j >= code.length) return undefined;
			hide(i + 1, j);
			i = j + 1;
			continue;
		}
		if (c === "`" || c === "(" || c === "[" || c === "{") stack.push(c);
		else if (closes[c] && !closes[c].includes(stack.pop() ?? "")) return undefined;
		i++;
	}
	return stack.length === 0 ? { text: out.join(""), comments } : undefined;
}
