/**
 * Small text jobs that a regular expression does in quadratic time (slice 40): cutting the end off a text,
 * and finding quoted strings. A search that fails is tried again from every character, so `/=+$/` on a long
 * run of `=` that isn't at the end reads the run once for each `=` in it. These read the text once.
 */

/** `text` without any of these characters at its end. */
export function trimEnd(text: string, chars: string): string {
	let end = text.length;
	while (end > 0 && chars.includes(text[end - 1])) end--;
	return text.slice(0, end);
}

/** `text` up to the first match of a pattern that matches only a character or two. */
export function upTo(text: string, stop: RegExp): string {
	const at = text.search(stop);
	return at === -1 ? text : text.slice(0, at);
}

/** What often follows an address in text without being part of it. */
export const AFTER_URL = "),.;:]}";

export interface Literal {
	/** Offset of the opening quote. */
	start: number;
	/** Offset after the closing one. */
	end: number;
	/** What is between them, as written. */
	text: string;
}

/**
 * Where a string that opens at each quote would close: the next quote of its kind that has no backslash in
 * front. Any quote may be the opening one, since nothing here knows which text is a comment.
 */
function closings(text: string, quotes: string, lines: boolean): Map<number, number> {
	const close = new Map<number, number>();
	const open = new Map<string, number[]>([...quotes].map((q) => [q, []]));
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "\n" && !lines) for (const [q, list] of open) if (list.length > 0) open.set(q, []);
		const waiting = open.get(c);
		if (waiting) {
			if (escaped) waiting.push(i);
			else {
				for (const at of waiting) close.set(at, i);
				open.set(c, [i]);
			}
		}
		escaped = c === "\\" && !escaped;
	}
	return close;
}

/** Every quoted string, left to right. With `lines`, one may run over several lines. */
export function literals(text: string, quotes = "\"'", lines = false): Literal[] {
	const close = closings(text, quotes, lines);
	const out: Literal[] = [];
	for (let i = 0; i < text.length; i++) {
		const end = close.get(i);
		if (end === undefined) continue;
		out.push({ start: i, end: end + 1, text: text.slice(i + 1, end) });
		i = end;
	}
	return out;
}

/** Longest gap between a quote and the `+` beside it. */
const GAP = 40;

/** Strings joined with `+`, two or more in a row: `"a" + "b"`. */
export function joinedLiterals(text: string): { start: number; end: number; parts: string[] }[] {
	const out: { start: number; end: number; parts: string[] }[] = [];
	if (!text.includes("+")) return out;
	const close = closings(text, "\"'", false);
	const skip = (from: number): number => {
		let i = from;
		while (i < text.length && i - from < GAP && /\s/.test(text[i])) i++;
		return i;
	};
	for (let i = 0; i < text.length; i++) {
		const parts: string[] = [];
		let end = i;
		for (let at = i; ; ) {
			const shut = close.get(at);
			if (shut === undefined) break;
			parts.push(text.slice(at + 1, shut));
			end = shut + 1;
			const plus = skip(end);
			if (text[plus] !== "+") break;
			at = skip(plus + 1);
		}
		if (parts.length < 2) continue;
		out.push({ start: i, end, parts });
		i = end - 1;
	}
	return out;
}
