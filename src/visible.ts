/**
 * Make hidden characters visible before a person or a model reads text.
 *
 * Terminal escapes, carriage returns, bidi controls and zero-width characters can make the text a
 * reader sees differ from the text that runs. Each one is written out as `\u{…}`. Text in any script
 * and ordinary emoji stay as they are: the few invisible characters those need (a joiner inside a
 * joined emoji or an Indic or Arabic-script word, one variation selector after an emoji) are kept,
 * and only in the positions where they do that job.
 */

/** Control, format, default-ignorable, line/paragraph separators, and unpaired surrogates. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Cs}]/gu;

/** Arabic and similar number signs: format characters by category, but they are drawn. */
const DRAWN_FORMAT = /[\u0600-\u0605\u06dd\u070f\u0890\u0891\u08e2\u{110bd}\u{110cd}]/u;

/** Scripts whose spelling uses the zero-width joiner and non-joiner inside words. */
const JOINING_LETTER =
	/[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const EMOJI_BASE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}]/u;

/** Tabs and newlines pass; a CRLF pair reads as one newline; every other hidden character is escaped. */
export function visible(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(HIDDEN, (ch, at: number, whole: string) => {
		if (ch === "\n" || ch === "\t" || DRAWN_FORMAT.test(ch) || needed(ch, at, whole)) return ch;
		return escaped(ch);
	});
}

/** `visible`, on one line: for a path, a host or a name, where a newline or a tab is itself a trick. */
export function visibleLine(text: string): string {
	return visible(text.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t"));
}

function escaped(ch: string): string {
	return `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`;
}

/** Whether this invisible character is doing its ordinary job between the characters around it. */
function needed(ch: string, at: number, whole: string): boolean {
	const before = previous(whole, at);
	const after = next(whole, at + ch.length);
	if (ch === "\ufe0f" || ch === "\ufe0e")
		return EMOJI_BASE.test(before) || (/[0-9#*]/.test(before) && after === "\u20e3");
	if (ch !== "\u200d" && ch !== "\u200c") return false;
	if (JOINING_LETTER.test(before) && JOINING_LETTER.test(after)) return true;
	return ch === "\u200d" && (EMOJI_BASE.test(before) || before === "\ufe0f") && EMOJI_BASE.test(after);
}

function previous(text: string, at: number): string {
	const low = text.charCodeAt(at - 1);
	return low >= 0xdc00 && low <= 0xdfff ? text.slice(at - 2, at) : text.slice(Math.max(0, at - 1), at);
}

function next(text: string, at: number): string {
	const code = text.codePointAt(at);
	return code === undefined ? "" : String.fromCodePoint(code);
}
