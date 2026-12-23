import { type ParsedScript, parse } from "unbash";

/** Open braces in one unbroken run of text past which the parser's time grows out of hand. */
const MAX_BRACES = 4000;
/** Deepest nesting of `(`. The parser reads arithmetic later, when asked, and runs out of stack far beyond this. */
const MAX_PARENS = 600;

/**
 * Parse shell source in bounded time. The parser is quadratic in the braces of a single
 * word, so a word with thousands of them is reported as unparseable instead, which makes the call ask.
 */
export function parseShell(source: string): ParsedScript {
	let braces = 0;
	let parens = 0;
	for (let i = 0; i < source.length; i++) {
		const c = source.charCodeAt(i);
		if (c === 123) {
			if (++braces > MAX_BRACES) return unread(source, "too many braces to read");
		} else if (c <= 32) braces = 0;
		if (c === 40 && ++parens > MAX_PARENS) return unread(source, "nested too deeply to read");
		if (c === 41 && parens > 0) parens--;
	}
	try {
		return parse(source);
	} catch {
		// Nested so deep that the parser runs out of stack.
		return unread(source, "nested too deeply to read");
	}
}

function unread(source: string, message: string): ParsedScript {
	return {
		type: "Script",
		pos: 0,
		end: source.length,
		shebang: undefined,
		commands: [],
		errors: [{ message, pos: 0 }],
	};
}
