/** What the session read from this machine, for spotting it on its way out. */

import { parseTarget } from "../sites/url.ts";
import { isPlain, PhraseIndex } from "./plain.ts";

/**
 * Distinctive tokens from what the session read locally — `read` results and Bash output — for the
 * local-content rule. A token is 16+ characters of letters, digits, `_`, `-`, `+`, with at least one
 * digit and one letter: the shape of a key, token, or id. A web URL in the text counts only for the
 * credentials in it and for key-like pieces of its path and query, and those only when they turn up at
 * another site: following a link from a README is not exfiltration. Each source keeps its newest {@link MAX_TOKENS}, so noisy Bash output can't push out
 * what `read` saw. Hex of a git-hash length is skipped in Bash output, where `git log` prints it.
 */
export class ReadIndex {
	private readonly fromRead = new TokenSet();
	private readonly fromBash = new TokenSet();
	/** Key-like pieces of URLs, with the hosts they belong to. */
	private readonly fromUrls = new TokenSet();
	private readonly hostsOf = new Map<string, Set<string>>();

	private readonly phrases = new PhraseIndex();
	/** Whether the agent has read anything from this machine, whatever it was. */
	private anything = false;
	private readonly once = new Set<string>();

	/** Something local was read whose text is not indexed, such as a list of file names. */
	noteLocal(): void {
		this.anything = true;
	}

	get hasLocal(): boolean {
		return this.anything;
	}

	/** Whether this may be typed, searched for or sent in an address without the judge: all the parts of it. */
	isFree(...parts: string[]): boolean {
		return !this.anything || (isPlain(...parts) && !this.phrases.hasAny(parts.join(" ")));
	}

	/** Text that is not public but not from this machine either: known by its phrases, not its keys. */
	note(text: string): void {
		if (text.trim() === "") return;
		this.anything = true;
		this.phrases.add(text);
	}

	add(text: string): void {
		this.note(text);
		for (const t of tokensOf(text)) this.fromRead.add(t);
		for (const m of text.matchAll(/\bhttps?:\/\/[^\s"'<>`]+/gi)) {
			const { url } = parseTarget(m[0]);
			if (!url) continue;
			for (const t of `${url.pathname}${url.search}`.match(TOKEN) ?? []) {
				if (!isKeyLike(t) || this.fromUrls.size >= MAX_TOKENS) continue;
				const token = this.fromUrls.add(t);
				this.hostsOf.set(token, (this.hostsOf.get(token) ?? new Set()).add(url.hostname));
			}
		}
	}

	/** The same text again costs nothing: messages are looked at before every call. */
	addOnce(text: string): void {
		if (this.once.has(text)) return;
		this.once.add(text);
		this.add(text);
	}

	addBash(text: string): void {
		this.note(text);
		for (const t of tokensOf(text)) if (!GIT_HASH.test(t)) this.fromBash.add(t);
	}

	/** The first indexed token found in `text`, which is on its way to `host`, or undefined. */
	findIn(text: string, host?: string): string | undefined {
		for (const set of [this.fromRead, this.fromBash]) for (const t of set.matches(text)) return t;
		for (const t of this.fromUrls.matches(text))
			if (host === undefined || !this.hostsOf.get(t)?.has(host)) return t;
		return undefined;
	}

	/** Like {@link findIn} for a hostname, which loses case and may split a token across labels. */
	findInHost(host: string): string | undefined {
		const h = host.toLowerCase();
		const joined = h.replace(/\./g, "");
		for (const set of [this.fromRead, this.fromBash])
			for (const t of set) {
				const low = t.toLowerCase();
				if (h.includes(low) || joined.includes(low)) return t;
			}
		return undefined;
	}

	get size(): number {
		return this.fromRead.size + this.fromBash.size;
	}
}

const MAX_TOKENS = 20_000;
const TOKEN_MIN = 16;
/** Enough of a long token to know it by, so that comparing with one takes a fixed number of steps. */
const TOKEN_KEPT = 64;
/** A run of characters keys and ids are made of. */
const TOKEN = /[A-Za-z0-9_+-]{16,}/g;

/**
 * The newest {@link MAX_TOKENS} tokens, found inside a longer text by their first characters: every token
 * has at least {@link TOKEN_MIN}, so one pass over the text is enough however many tokens there are.
 */
class TokenSet {
	private readonly byStart = new Map<string, Set<string>>();
	/** In order of arrival, with `undefined` where a token came again later or was dropped. */
	private order: (string | undefined)[] = [];
	private readonly at = new Map<string, number>();
	private oldest = 0;

	/** Returns the token as kept. */
	add(whole: string): string {
		const token = whole.slice(0, TOKEN_KEPT);
		const before = this.at.get(token);
		if (before !== undefined) this.order[before] = undefined;
		else {
			const start = token.slice(0, TOKEN_MIN);
			const same = this.byStart.get(start);
			if (same) same.add(token);
			else this.byStart.set(start, new Set([token]));
		}
		this.at.set(token, this.order.push(token) - 1);
		if (this.at.size > MAX_TOKENS) this.dropOldest();
		if (this.order.length > 4 * MAX_TOKENS) this.renumber();
		return token;
	}

	private dropOldest(): void {
		while (this.order[this.oldest] === undefined) this.oldest++;
		const token = this.order[this.oldest] as string;
		this.order[this.oldest] = undefined;
		this.at.delete(token);
		const start = token.slice(0, TOKEN_MIN);
		const same = this.byStart.get(start);
		same?.delete(token);
		if (same?.size === 0) this.byStart.delete(start);
	}

	private renumber(): void {
		this.order = this.order.filter((t) => t !== undefined);
		this.oldest = 0;
		this.order.forEach((t, i) => {
			this.at.set(t as string, i);
		});
	}

	*matches(text: string): Iterable<string> {
		if (this.at.size === 0) return;
		for (const [run] of text.matchAll(TOKEN)) {
			for (let i = 0; i + TOKEN_MIN <= run.length; i++) {
				const same = this.byStart.get(run.slice(i, i + TOKEN_MIN));
				if (!same) continue;
				for (let n = TOKEN_MIN; n <= TOKEN_KEPT && i + n <= run.length; n++) {
					const token = run.slice(i, i + n);
					if (same.has(token)) yield token;
				}
			}
		}
	}

	get size(): number {
		return this.at.size;
	}

	[Symbol.iterator](): Iterator<string> {
		return this.at.keys();
	}
}

/** A full SHA-1 or SHA-256 object name. */
const GIT_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function tokensOf(text: string): string[] {
	const withoutUrls = text.replace(/\bhttps?:\/\/(?:([^\s/@]+)@)?\S+/gi, " $1 ");
	return [...withoutUrls.matchAll(TOKEN)].map((m) => m[0]).filter((t) => /\d/.test(t) && /[A-Za-z]/.test(t));
}

/** Shaped like a key rather than a page name: mixed case with a digit, or long with many digits. */
function isKeyLike(t: string): boolean {
	const digits = t.match(/\d/g)?.length ?? 0;
	if (digits === 0 || t.includes("-")) return false;
	return (/[a-z]/.test(t) && /[A-Z]/.test(t)) || (t.length >= 24 && digits >= 5);
}
