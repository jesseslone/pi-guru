/**
 * Is a typed line nothing but literal commands?
 *
 * An approval that covers more than the exact line is only as good as our knowledge of what else is on the
 * new one, and bash has no end of ways to change what a plain `ls` does: a loop over `PATH`, `set -k`,
 * `${x@P}`, arithmetic, history. So this lists what is allowed, not what isn't. Any other line is approved
 * as it stands and covers only itself.
 */

import { words } from "./values.ts";

const SPACE = /[ \t]+/y;
/** Between commands. A newline ends one too. */
const NEXT = /(?:&&|\|\||\||;|\n)[ \t\n]*/y;
/** Output thrown away or joined; every other redirect makes the line special. */
const REDIRECT = /(?:2>&1|1>&2|>&2|[12&]?>{1,2}[ \t]{0,9}\/dev\/null)(?=[ \t\n;|&]|$)/y;
/** Letters, digits, quoted text without expansions, and file patterns. */
const WORD = /(?:[\p{L}\p{N}_@%+=:,./~^*?[\]-]|'[^'\n]*'|"[^"$`\\\n]*")+/uy;
const NAME = /^(?:\[|[A-Za-z0-9_./~+-]+)$/;
const KEYWORDS = words(
	"if then else elif fi for while until do done case esac select function in coproc [[ ]]",
);
/** The builtins that leave the shell as it was; `printf -v` is looked for by the caller. */
const CALM = words(
	"cd echo printf pwd true false test [ exit type command builtin kill jobs times ulimit umask",
);
const BUILTINS = words(
	`. : [ alias bg bind break builtin caller cd command compgen complete compopt continue declare dirs disown echo enable
	eval exec exit export false fc fg getopts hash help history jobs kill let local logout mapfile popd printf pushd pwd read
	readarray readonly return set shift shopt source suspend test times trap true type typeset ulimit umask unalias unset wait`,
);

/** A builtin that can change what later commands on the line do. */
export const changesShell = (name: string): boolean => BUILTINS.has(name) && !CALM.has(name);

/** Only literal commands, joined by `;`, `&&`, `||`, `|` or a new line. */
export function isPlainLine(command: string): boolean {
	const text = command.trim();
	let at = 0;
	const take = (re: RegExp): string | undefined => {
		re.lastIndex = at;
		const m = re.exec(text)?.[0];
		if (m) at += m.length;
		return m;
	};
	let first = true;
	while (at < text.length) {
		if (take(SPACE)) continue;
		if (!first && take(REDIRECT)) {
			if (/[\w'"]/.test(text[at] ?? "")) return false;
			continue;
		}
		if (!first && take(NEXT)) {
			first = true;
			continue;
		}
		const word = take(WORD);
		if (!word) return false;
		if (first && (!NAME.test(word) || KEYWORDS.has(word) || changesShell(word))) return false;
		// A pattern may match a file named like an option.
		if (/^-[^'"]*[*?[]/.test(word)) return false;
		first = false;
	}
	return true;
}

/** Does a word of the line start with a file pattern, which could match a file named `--output=x`? */
export function startsWithPattern(command: string): boolean {
	return /(?:^|\s)['"]{0,2}[*?[](?!\s)/.test(command);
}
