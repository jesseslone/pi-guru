/**
 * Text plain enough to send without the judge, once the session has read something local.
 * Recognizing local text fails to any reshaping, so this goes the other way: only a few ordinary words, small
 * numbers, dates, versions and file names made of those are let through, and everything else is the judge's.
 *
 * This is the one answer for typed text and for every part of an address: host labels, path,
 * parameters and fragment. The limits are for all the parts together, so splitting text up gains nothing.
 */

const MAX_CHARS = 80;
const MAX_WORDS = 10;
const MAX_WORD = 15;
const MAX_DIGITS = 8;
/** Signs and spaces beyond one for each word: a run of them can spell something out. */
const MAX_EXTRA_SIGNS = 5;
/** Words with capitals inside (`JavaScript`, `APIs`), and ones without a vowel (`html`). */
const MAX_ODD_CAPITALS = 3;
const MAX_VOWELLESS = 3;
/** Pairs of letters that seldom stand together in words. Two in five pairs of random letters are. */
const MAX_RARE_PAIRS = 3;
const RARE_PAIRS =
	"aajq bfghjkmnpqvwxz cbdfgjmnpqvwxz dbcjkpqtxz fbcdghjkmnpqsvwxz gbcdfjkpqtvwxz hbcdfghjkpqsvxz ijwy jbcdfghijklmnpqrstvwxyz kbcdfgjkmpqtvwxz lhjqrxz mcdfghjkqrtvwxz nx oj pbcdfgjkmqvwxz qabcdefghijklmnopqrstvwxyz rjqxz sdgjrvxz tdgjkqvxz uhjquwyz vbcdfghjklmnpqrstvwxyz wbcdfgjkmpqtuvwxyz xbdfghjklmnqrsuvwxz yfhjkquvxyz zbcdfghjklmnpqrstuvwx";
const rarePairs = new Set(RARE_PAIRS.split(" ").flatMap(([first, ...rest]) => rest.map((r) => first + r)));
/** Characters of scripts with thousands of them, and accented Latin letters. */
const MAX_WIDE = 12;
const MAX_ACCENTS = 8;

export function isPlain(...parts: string[]): boolean {
	const text = parts.filter((p) => p !== "").join(" ");
	if (text.length > MAX_CHARS || /[^\S ]|\\|\/\/|\.\p{L}+\//u.test(text)) return false; // lines, addresses
	const words = text.split(/[ .,;:?!'’"“”()&/_-]+/).filter((w) => w !== "");
	if (words.length > MAX_WORDS || count(text, /\p{Nd}/gu) > MAX_DIGITS) return false;
	if (count(text, /[^\p{L}\p{M}\p{N}]/gu) > words.length + MAX_EXTRA_SIGNS) return false;
	return (
		words.every((w) => isNumber(w) || isOrdinaryWord(w)) &&
		words.filter((w) => !/^(?:\p{Lu}?[^\p{Lu}]*|\p{Lu}+)$/u.test(w)).length <= MAX_ODD_CAPITALS &&
		words.filter((w) => /^[b-df-hj-np-tv-xz]{3,}$/i.test(w)).length <= MAX_VOWELLESS &&
		countRarePairs(words) <= MAX_RARE_PAIRS &&
		isPlainScript(text)
	);
}

function countRarePairs(words: readonly string[]): number {
	let n = 0;
	for (const word of words) {
		const w = word.toLowerCase();
		for (let i = 0; i + 1 < w.length; i++) if (rarePairs.has(w.slice(i, i + 2))) n++;
	}
	return n;
}

function count(text: string, re: RegExp): number {
	return text.match(re)?.length ?? 0;
}

/** A small number, part of a version (`v2`), or a date written as one number. */
function isNumber(word: string): boolean {
	return /^(?:v\d{1,3}|\d{1,5}%?|(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/.test(word);
}

/** Letters only, not long, not in random capitals, and as pronounceable as words are. */
function isOrdinaryWord(word: string): boolean {
	if (count(word, /\p{M}/gu) > 3 || /\p{M}{2}/u.test(word.normalize("NFC"))) return false;
	if (word.length > MAX_WORD || !/^[\p{L}\p{M}]+$/u.test(word)) return false;
	if (/\p{Ll}\p{Lu}.*\p{Ll}\p{Lu}/u.test(word)) return false;
	return (
		word.length < 6 ||
		(!/[b-df-hj-np-tv-xz]{5}/i.test(word) && (!/^[a-z]+$/i.test(word) || /[aeiouy]/i.test(word)))
	);
}

/** Whole alphabets can be used to pack data into few letters, so only common ones count, and one at a time. */
function isPlainScript(text: string): boolean {
	const rest = text.normalize("NFC").replace(/[ -~’“”]/g, "");
	if (rest === "") return true;
	if (/^[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}ー]+$/u.test(rest))
		return rest.length <= MAX_WIDE;
	if (/^[\u00c0-\u017f]+$/.test(rest)) return rest.length <= MAX_ACCENTS;
	return /^(?:[\u0400-\u045f]+|[\u0370-\u03ff]+|[\u0621-\u0652]+|[\u05d0-\u05ea]+|[\u0e01-\u0e4e]+|[\u0900-\u097f]+)$/.test(
		rest,
	);
}

/** How many words in a row make a phrase that is recognized. */
const PHRASE = 4;
const BITS = 24;

/**
 * Every run of {@link PHRASE} words in the text added, as marks in a table of fixed size: nothing is pushed
 * out by later text, and when the table fills up it can only say yes too often.
 */
export class PhraseIndex {
	private table: Uint32Array | undefined;

	add(text: string): void {
		this.table ??= new Uint32Array(2 ** (BITS - 5));
		for (const h of phrases(text)) this.table[h >>> (32 - BITS + 5)] |= 1 << ((h >>> (32 - BITS)) & 31);
	}

	hasAny(text: string): boolean {
		if (!this.table) return false;
		for (const h of phrases(text))
			if (this.table[h >>> (32 - BITS + 5)] & (1 << ((h >>> (32 - BITS)) & 31))) return true;
		return false;
	}
}

/** One 32-bit number for each run of words, ignoring case, spacing and punctuation. */
function* phrases(raw: string): Iterable<number> {
	const text = raw.toLowerCase();
	const last = [0, 0, 0, 0];
	let count = 0;
	let word = 0;
	for (let i = 0; i <= text.length; i++) {
		const c = i < text.length ? text.charCodeAt(i) : 0;
		if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || (c > 127 && !/[\s\p{P}\p{S}]/u.test(text[i]))) {
			word = Math.imul((word || 0x811c9dc5) ^ c, 0x01000193);
		} else if (word !== 0) {
			last[count++ % PHRASE] = word;
			word = 0;
			if (count < PHRASE) continue;
			let h = 0;
			for (let k = 0; k < PHRASE; k++)
				h = Math.imul((h ^ last[(count + k) % PHRASE]) >>> 0, 0x9e3779b1) ^ (h >>> 15);
			yield h >>> 0;
		}
	}
}
