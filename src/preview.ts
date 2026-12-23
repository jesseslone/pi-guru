/**
 * A short view of a long text that says what it leaves out: the start, a line counting
 * what is hidden, and the end. The end is shown because a tail is where a payload hides from a reader
 * who only sees the start.
 */

export interface PreviewLimits {
	headLines: number;
	tailLines: number;
	headChars: number;
	tailChars: number;
}

export interface Preview {
	text: string;
	/** Undefined when the text is shown whole. */
	/** The two ends and the line between them, when something is left out. */
	ends?: { head: string; note: string; tail: string };
	hidden?: { lines: number; totalLines: number; chars: number; totalChars: number };
}

export function previewText(text: string, limits: PreviewLimits): Preview {
	const lines = text.split("\n");
	const fits =
		lines.length <= limits.headLines + limits.tailLines && text.length <= limits.headChars + limits.tailChars;
	if (fits) return { text, hidden: undefined };

	const head = clipEnd(lines.slice(0, limits.headLines).join("\n"), limits.headChars);
	const rest = text.slice(head.length);
	const lastLines = lines.slice(Math.max(limits.headLines, lines.length - limits.tailLines)).join("\n");
	const tail = clipStart(lastLines === "" ? rest : lastLines, Math.min(limits.tailChars, rest.length));

	const between = text.slice(head.length, text.length - tail.length);
	const hidden = {
		lines: between.replace(/^\n/, "").replace(/\n$/, "").split("\n").length,
		totalLines: lines.length,
		chars: between.length,
		totalChars: text.length,
	};
	const n = (value: number) => value.toLocaleString("en-US");
	const note = `… ${n(hidden.lines)} of ${n(hidden.totalLines)} lines not shown here (${n(hidden.chars)} of ${n(hidden.totalChars)} characters) …`;
	return { text: `${head}\n${note}\n${tail}`, ends: { head, note, tail }, hidden };
}

/** The first `max` characters, without splitting a surrogate pair. */
export function clipEnd(text: string, max: number): string {
	if (text.length <= max) return text;
	return text.slice(0, isLowSurrogate(text, max) ? max - 1 : max);
}

/** The last `max` characters, without splitting a surrogate pair. */
export function clipStart(text: string, max: number): string {
	if (text.length <= max) return text;
	const from = text.length - max;
	return text.slice(isLowSurrogate(text, from) ? from + 1 : from);
}

function isLowSurrogate(text: string, at: number): boolean {
	const code = text.charCodeAt(at);
	return code >= 0xdc00 && code <= 0xdfff;
}
