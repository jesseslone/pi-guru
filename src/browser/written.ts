/**
 * What the agent has written into tool calls, for telling an address it was shown from its own text coming
 * back (the design notes). Pages and tools repeat what they are sent, in another letter case, encoded or
 * decoded, cut short, or with more text attached, so nothing here compares raw text.
 *
 * All of it is linear in the text: one pass per call, and lookups that search it once.
 */

import { decode } from "./decode.ts";

/** How much had been written at some moment. */
export interface Mark {
	calls: number;
	text: number;
	squashed: number;
	inner: number;
	innerSquashed: number;
}

/** Past this much agent text, echoes can no longer be told apart. */
const MAX_WRITTEN = 8_000_000;
/** How much of the part after the host is enough to recognize an address the agent put into a text. */
const START = 6;

export class Written {
	/** Everything written, decoded and lower case; `squashed` has only its letters and digits. */
	private text = "";
	private squashed = "";
	/** The same for text found inside base64 and hex. */
	private inner = "";
	private innerSquashed = "";
	/** Addresses written inside other text (a query, a message, a file), by host and start. */
	private readonly mentioned = new Map<string, number>();
	/** The end of the text so far, since an address may be typed in several calls. */
	private carry = "";
	private calls = 0;
	full = false;
	private readonly keys: boolean;

	/** `keys`: the text is typed into a page piece by piece, and maybe not from the front. */
	constructor(keys = false) {
		this.keys = keys;
	}

	/**
	 * Take in one call's text. `opened` says whether the address at this place in the text is what the call
	 * opens, so that it goes to its own site, as opposed to text sent somewhere else.
	 */
	add(raw: string, opened?: (before: string) => boolean): void {
		if (raw === "") return;
		if (this.text.length + raw.length > MAX_WRITTEN) this.full = true;
		if (this.full) return;
		this.calls++;
		const plain = plainText(raw);
		this.text += plain;
		this.squashed += squash(plain);
		this.mention(this.carry + plain, opened);
		if (this.keys) this.noteBareHost(plain);
		this.carry = opened ? "" : (this.carry + plain).slice(-300);
		const inside = encodedText(raw);
		if (inside === "") return;
		const text = plainText(inside);
		this.inner += `\n${text}`;
		this.innerSquashed += `|${squash(text)}`;
		this.mention(text);
	}

	mark(): Mark {
		return {
			calls: this.calls,
			text: this.text.length,
			squashed: this.squashed.length,
			inner: this.inner.length,
			innerSquashed: this.innerSquashed.length,
		};
	}

	/** Whether a piece of an address had been written, with its punctuation. */
	hasPiece(piece: string, at: Mark): boolean {
		return this.text.slice(0, at.text).includes(piece) || this.inner.slice(0, at.inner).includes(piece);
	}

	/** Whether these letters and digits had been written in this order, whatever stood between them. */
	hasSquashed(letters: string, at: Mark): boolean {
		return (
			this.squashed.slice(0, at.squashed).includes(letters) ||
			this.innerSquashed.slice(0, at.innerSquashed).includes(letters)
		);
	}

	/** Whether an address on this host that starts the same way had been put into a text. */
	hasMentioned(host: string, tail: string, at: Mark): boolean {
		const before = (key: string) => (this.mentioned.get(key) ?? Number.POSITIVE_INFINITY) <= at.calls;
		return before(`${host} ${squash(tail).slice(0, START)}`) || before(host);
	}

	/** A host typed on its own, whose rest may stand behind it already. */
	private noteBareHost(plain: string): void {
		const name = /^\s*(?:https?:\/\/)?([\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63})+)\/?\s*$/u.exec(
			plain.slice(0, 400),
		);
		const host = name ? readAddress(name[1], "/").host : undefined;
		if (host && !this.mentioned.has(host)) this.mentioned.set(host, this.calls);
	}

	private mention(plain: string, opened?: (before: string) => boolean): void {
		const note = (key: string) => {
			if (!this.mentioned.has(key)) this.mentioned.set(key, this.calls);
		};
		for (const m of plain.matchAll(ADDRESS)) {
			if (opened?.(plain.slice(Math.max(0, m.index - 24), m.index))) continue;
			const { host, start } = readAddress(m[1], m[2]);
			if (!host) continue;
			if (start !== "") note(`${host} ${start}`);
			// The rest may have been typed before this and end up behind it.
			if (this.keys && start.length < START) note(host);
		}
	}
}

/** A host with something after it, which is only looked at: it may hold another address. The look-behind gives each run of letters one start, so it stays linear. */
const ADDRESS =
	/(?<![\p{L}\p{N}.-])((?:[\p{L}\p{N}-]{1,63}\.){1,20}\p{L}[\p{L}\p{N}-]{1,62})\.?(?::\d{1,5})?[ \t]?(?=([\\/?#][^\s<>"'`{}|]{0,200}))/gu;

/** The host as a browser reads it, and the first letters and digits after it. */
function readAddress(name: string, tail: string): { host?: string; start: string } {
	const short = (text: string) => squash(plainText(text)).slice(0, START);
	try {
		const u = new URL(`https://${name}${tail}`);
		return { host: bareHost(u.hostname), start: short(`${u.pathname}${u.search}${u.hash}`) };
	} catch {
		return { start: short(tail) };
	}
}

/** Without the dot a full name may end in. */
export const bareHost = (host: string): string => host.replace(/\.$/, "");

/** Only the letters and digits. */
export function squash(plain: string): string {
	return plain.replace(/[^\p{L}\p{N}]+/gu, "");
}

const ENTITY: Record<string, string> = {
	amp: "&",
	sol: "/",
	colon: ":",
	period: ".",
	quest: "?",
	equals: "=",
};

/** Text as a page would show it: percent, HTML and backslash encodings undone, in lower case. */
export function plainText(raw: string): string {
	let text = raw;
	for (let i = 0; i < 4; i++) {
		const next = decode(text)
			.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (all, dec, hex, name) =>
				name
					? (ENTITY[name.toLowerCase()] ?? all)
					: codePoint(dec ? Number(dec) : Number.parseInt(hex, 16), all),
			)
			.replace(/\\(?:u([0-9a-f]{4})|u\{([0-9a-f]{1,6})\}|x([0-9a-f]{2}))/gi, (all, u, braced, x) =>
				codePoint(Number.parseInt(u ?? braced ?? x, 16), all),
			);
		if (next === text) break;
		text = next;
	}
	return text
		.replace(/\+/g, " ")
		.replace(/\p{Default_Ignorable_Code_Point}+/gu, "") // soft hyphens, zero-width characters
		.normalize("NFKC")
		.toLowerCase();
}

function codePoint(n: number, otherwise: string): string {
	return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : otherwise;
}

/** Readable text held in base64 or hex, one run a line. A run may start in the middle of a group. */
function encodedText(raw: string): string {
	const out: string[] = [];
	const keep = (bytes: Buffer) => {
		const text = bytes.toString("latin1").slice(0, -1);
		if (/^[\t\n\r -~]{8,}$/.test(text)) out.push(bytes.toString("latin1"));
	};
	for (const [run] of decode(raw).matchAll(/[A-Za-z0-9+_-]{16,}/g)) {
		for (let skip = 0; skip < 4; skip++) keep(Buffer.from(run.slice(skip), "base64"));
		if (/^[0-9a-f]+$/i.test(run)) keep(Buffer.from(run, "hex"));
	}
	return out.join("\n");
}
