/**
 * Which web addresses the agent was given, as opposed to put together itself.
 *
 * Recognizing a secret inside a URL fails to any reshaping, so navigation goes by where the address
 * came from. An address counts as given when, in this session, exactly that address
 *   - was in a message the person typed,
 *   - was in what a page showed (the browser's snapshot, not output of the agent's own page scripts)
 *     or in the output of a web search or fetch tool, or
 *   - is a page the browser has already been on.
 * An address the agent wrote into a tool call before it "appeared" in a result is an echo, not given
 * (`written.ts`), and an address inside another one is never given by opening that one.
 *
 * "Exactly" ignores only what carries nothing: the case of the host, a default port, one trailing slash,
 * a dropped `#fragment`, and http given but https opened. The one edit allowed is a step to the next or
 * previous page of a list ({@link previousSteps}).
 */

import { parseTarget } from "../sites/url.ts";
import { decode } from "./decode.ts";
import { isCommonHost } from "./host-labels.ts";
import { resolveHref, snapshotLine } from "./state.ts";
import { bareHost, type Mark, plainText, squash, Written } from "./written.ts";

export { decode };

interface Source {
	/** What the agent had written when this address appeared; absent when that doesn't matter. */
	at?: { written: Mark; keys: Mark };
	/** The page that showed it. */
	page?: string;
	/** The redirect link it was found in, whose own origin counts too. */
	via?: string;
	/** The answer to "did the agent write it", once worked out: `at` never changes. */
	own?: boolean;
}

const MAX_GIVEN = 50_000;
/** A piece of an address this long that the agent wrote earlier marks the address as its own. */
const PIECE = 12;
/** Addresses in one call that are looked up, to leave out the ones that were given. */
const MAX_LOOKUPS = 500;

export class GivenAddresses {
	private readonly sources = new Map<string, Source>();
	private readonly hosts = new Map<string, Source>();
	private readonly people = new Set<string>();
	private readonly written = new Written();
	/** What was typed into pages, on its own: in a call it stands among the names of boxes and buttons. */
	private readonly keys = new Written(true);

	/** A message the person typed. */
	fromPerson(text: string): void {
		if (this.people.has(text)) return;
		this.people.add(text);
		for (const u of [...urlsIn(text), ...schemelessIn(text)]) this.add(u, {});
	}

	/** Output of a tool that brings in text from the web. */
	fromText(text: string, page?: string): void {
		if (this.written.full || this.keys.full) return;
		for (const u of [...urlsIn(text), ...schemelessIn(text)]) this.add(u, this.now(page));
	}

	/** An accessibility snapshot: link targets and page text, but not what a text box holds. */
	fromSnapshot(yaml: string, page: string): void {
		if (this.written.full || this.keys.full) return;
		let boxIndent: number | undefined;
		for (const raw of yaml.split("\n")) {
			const line = snapshotLine(raw);
			if (!line) continue;
			if (boxIndent !== undefined && line.indent > boxIndent) continue;
			boxIndent = /^(?:textbox|searchbox|combobox|spinbutton)$/.test(line.role) ? line.indent : undefined;
			if (boxIndent !== undefined) continue;
			if (line.role === "/url") this.add(resolveHref(line.value, page), this.now(page));
			else this.fromText(`${line.name} ${line.value}`, page);
		}
	}

	/**
	 * A page the browser reported being on: going back sends nothing new. Only that page. An address inside
	 * its own (a search for one, a redirect) was not visited, and the agent may have written it.
	 */
	visited(url: string): void {
		this.put(url, {});
	}

	/** Something the agent wrote into a tool call. `script`: it is code, where opened addresses are quoted. */
	wrote(input: unknown, script = false): void {
		let lookups = 0;
		// Repeating an address it was given makes nothing the agent's own.
		const own = (text: string) =>
			text.replace(URL_RE, (u) => (lookups++ < MAX_LOOKUPS && this.has(trimUrl(u)) ? " " : u));
		const inCode = (before: string) => /[:=(]\s*["'`](?:https?:\/\/)?$/.test(before);
		const parts: string[] = [];
		const walk = (v: unknown, key: string) => {
			if (typeof v === "string") {
				if (!/^(?:url|uri|href)$/i.test(key) || !/^\s*(?:https?:\/\/)?[^\s:]\S*$/i.test(v))
					parts.push(own(v));
				else {
					// No separator is added between texts, so one typed in pieces reads as one.
					this.written.add(parts.splice(0).join(""), script ? inCode : undefined);
					this.written.add(own(v), (before) => /^\s*(?:https?:\/\/)?$/.test(before));
				}
			} else if (Array.isArray(v)) for (const x of v) walk(x, key);
			else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
		};
		walk(input, "");
		this.written.add(parts.join(""), script ? inCode : undefined);
	}

	/** Text typed into a page, or a single key. */
	typed(text: string): void {
		this.keys.add(this.has(text.trim()) ? " " : text);
	}

	has(url: string): boolean {
		const u = webUrl(url);
		return u !== undefined && this.hasExactly(u);
	}

	/** Whether this is the next or previous page of a list that was given. */
	isStep(url: string): boolean {
		const u = webUrl(url);
		return u !== undefined && u.hash === "" && previousSteps(u).some((p) => this.hasExactly(new URL(p)));
	}

	hasHost(host: string): boolean {
		const source = this.hosts.get(host);
		if (!source) return false;
		source.own ??= this.eitherText(source, (w, at) => w.hasSquashed(squash(host), at));
		return !source.own;
	}

	/** Whether something holds for either of the two texts, as they were when the address appeared. */
	private eitherText(source: Source, test: (text: Written, at: Mark) => boolean): boolean {
		const { at } = source;
		return at !== undefined && (test(this.written, at.written) || test(this.keys, at.keys));
	}

	private now(page?: string): Source {
		return { at: { written: this.written.mark(), keys: this.keys.mark() }, page };
	}

	private add(url: string, source: Source): void {
		this.put(url, source);
		// Where a search engine's own redirect link leads is as good as the link. A search is no redirect.
		const u = webUrl(url);
		if (u && /^(?:www\.)?(?:google|bing|duckduckgo)\./.test(u.hostname) && REDIRECT_PATH.test(u.pathname))
			for (const inner of redirectTargets(url)) this.put(inner, { ...source, via: url });
	}

	private put(url: string, source: Source): void {
		const u = webUrl(url);
		if (!u) return;
		const key = keyOf(u);
		if (earlier(source, this.sources.get(key))) {
			if (!this.sources.has(key) && this.sources.size >= MAX_GIVEN) {
				const oldest = this.sources.keys().next().value;
				if (oldest !== undefined) this.sources.delete(oldest);
			}
			this.sources.set(key, { ...source });
			const bare = u.hash ? key.slice(0, -u.hash.length) : key;
			if (!this.sources.has(bare)) this.sources.set(bare, { ...source });
		}
		if (earlier(source, this.hosts.get(u.hostname))) this.hosts.set(u.hostname, { ...source });
	}

	private hasExactly(u: URL): boolean {
		const wants = [keyOf(u)];
		if (u.protocol === "https:" && u.port === "") {
			const plain = new URL(u);
			plain.protocol = "http:";
			wants.push(keyOf(plain));
		}
		for (const key of wants) {
			const source = this.sources.get(key);
			if (!source) continue;
			source.own ??= this.isOwn(u, source);
			if (!source.own) return true;
		}
		return false;
	}

	/**
	 * Whether the agent wrote this address, or enough of it, before the result that showed it. One thing is
	 * let through: a page's links back into its own site may repeat the page's own address, which that site
	 * has already been sent.
	 */
	private isOwn(u: URL, source: Source): boolean {
		const { at, page, via } = source;
		if (!at) return false;
		const outer = via === undefined ? undefined : webUrl(via);
		if (outer && this.isOwn(outer, { at, page })) return true;
		const inside = redirectTargets(u.href);
		for (const inner of inside) {
			const target = webUrl(inner);
			if (target && this.isOwn(target, { at })) return true;
		}
		const host = bareHost(u.hostname);
		const from = page === undefined ? undefined : webUrl(page);
		const sameSite = from !== undefined && bareHost(from.hostname) === host;
		const sent = sameSite && inside.length === 0 ? plainText(tailOf(from)) : "";
		const sentLetters = squash(sent);
		const tail = plainText(tailOf(u));
		const letters = squash(tail);
		// The name of the site can itself say something.
		if (!sameSite && (letters === "" || !isCommonHost(host)))
			if (this.eitherText(source, (w, m) => w.hasSquashed(squash(host), m))) return true;
		if (letters === "") return false;
		const pieces = decode(tailOf(u))
			.split(/[/?&=#]+/)
			.map(plainText)
			.filter((p) => p.length >= PIECE && !sent.includes(p));
		return this.eitherText(
			source,
			(w, m) =>
				(w.hasMentioned(host, tail, m) && !sentLetters.startsWith(letters.slice(0, 6))) ||
				(w.hasSquashed(squash(host) + letters, m) && !sentLetters.startsWith(letters)) ||
				pieces.some((p) => w.hasPiece(p, m)),
		);
	}
}

/** Whether an address appeared earlier in the session than it is known to have. */
function earlier(source: Source, known: Source | undefined): boolean {
	return (
		!known || (known.at !== undefined && (!source.at || source.at.written.calls < known.at.written.calls))
	);
}

function tailOf(u: URL): string {
	return `${u.pathname}${u.search}${u.hash}`;
}

/** Paths of the search engines' redirect links. */
const REDIRECT_PATH = /^\/(?:url|imgres|l\/?|ck\/a)$/;

const URL_RE = /\bhttps?:\/\/[^\s<>"'`\\^{}|[\]]+/gi;

/** A longer address is not taken as given: no page needs one, and it bounds the work on each. */
const MAX_URL = 8192;

function urlsIn(text: string): string[] {
	return (text.match(URL_RE) ?? []).filter((u) => u.length <= MAX_URL).map(trimUrl);
}

/** `www.example.com` or `example.com/page`, as the addresses it may stand for. The look-behind gives each name one start. */
const SCHEMELESS =
	/(?<![\w/@.:%=&?#-])(?:[a-z0-9-]{1,63}\.){1,20}[a-z]{2,63}(?![\w@-])(?::\d{1,5})?(?:[/?][^\s<>"'`\\^{}|[\]]*)?/gi;

function schemelessIn(text: string): string[] {
	return (text.match(SCHEMELESS) ?? [])
		.filter((u) => u.length <= MAX_URL)
		.map(trimUrl)
		.flatMap((u) => [`https://${u}`, `http://${u}`]);
}

/** Without the punctuation of the sentence around it; a closing bracket stays when it has a partner. */
function trimUrl(url: string): string {
	let unpaired = 0;
	for (const c of url) unpaired += c === ")" ? 1 : c === "(" ? -1 : 0;
	let end = url.length;
	for (; end > 0; end--) {
		const c = url[end - 1];
		if (c === ")" && unpaired > 0) unpaired--;
		else if (!".,;:!?*".includes(c)) break;
	}
	return url.slice(0, end);
}

function webUrl(raw: string): URL | undefined {
	if (raw.length > MAX_URL) return undefined;
	const { url, wrapper } = parseTarget(raw);
	if (!url || wrapper || !/^https?:$/.test(url.protocol) || url.username || url.password) return undefined;
	return url;
}

function keyOf(u: URL): string {
	const path = u.pathname.length > 1 ? u.pathname.replace(/\/$/, "") : u.pathname;
	return `${u.protocol}//${u.hostname.replace(/\.$/, "")}${u.port ? `:${u.port}` : ""}${path}${u.search}${u.hash}`;
}

/** Parameters that count pages, and ones that count items. */
const PAGE_PARAM = /^(?:page|p|pg|paged|pageno|page_no|pagenumber|pagenum)$/i;
const OFFSET_PARAM = /^(?:start|offset|skip|from|first)$/i;
const OFFSET_STEPS = [10, 15, 20, 25, 30, 50, 100];
const COUNT = /^(?:0|[1-9]\d{0,5})$/;

/**
 * The addresses this one is a single page away from: the same address with one page number one lower or
 * higher, or one item offset a usual page size lower or higher, or (coming from the first page) without
 * it. Any other change, or two changes, is a new address. So a step can say little more than "next".
 */
export function previousSteps(u: URL): string[] {
	const out: string[] = [];
	const base = `${u.origin}${u.pathname}`;
	const params = u.search.slice(1).split("&");
	params.forEach((p, i) => {
		const eq = p.indexOf("=");
		const [name, value] = [p.slice(0, eq), p.slice(eq + 1)];
		if (eq === -1 || !COUNT.test(value)) return;
		const n = Number(value);
		const isPage = PAGE_PARAM.test(name);
		if (!isPage && !OFFSET_PARAM.test(name)) return;
		const steps = isPage ? [1] : OFFSET_STEPS;
		for (const m of steps.flatMap((s) => [n - s, n + s])) {
			if (m >= 0) out.push(`${base}?${params.map((q, j) => (j === i ? `${name}=${m}` : q)).join("&")}`);
		}
		if (i === params.length - 1 && (isPage ? n === 2 : steps.includes(n))) {
			const rest = params.slice(0, -1).join("&");
			out.push(rest ? `${base}?${rest}` : base);
		}
	});
	const m = /^(.*)\/page\/(\d+)\/?$/.exec(u.pathname);
	if (m && COUNT.test(m[2])) {
		const n = Number(m[2]);
		for (const k of [n - 1, n + 1]) if (k >= 0) out.push(`${u.origin}${m[1]}/page/${k}${u.search}`);
		if (n === 2) out.push(`${u.origin}${m[1] || "/"}${u.search}`);
	}
	return out;
}

/** Addresses carried inside another one's parameters or path: where a redirect link leads. */
export function redirectTargets(url: string): string[] {
	const u = webUrl(url);
	if (!u) return [];
	const out: string[] = [];
	for (const [name, raw] of u.searchParams) {
		const value = /^[^/\\]*%/.test(raw) ? decode(raw) : raw;
		if (/^\s*(?:[a-z][a-z0-9+.-]*:)?[\\/]{2}\S/i.test(value))
			out.push(value.trim().replace(/^[\\/]{2}/, "https://"));
		else if (/^\s*(?:javascript|data|file|vbscript|blob|view-source):/i.test(value)) out.push(value.trim());
		else if (/^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\//i.test(value)) out.push(`https://${value}`);
		else if (name === "u" && /^a1[\w-]+$/.test(value)) {
			// Bing's `/ck/a` links: `a1` and the address in base64url.
			const inner = Buffer.from(value.slice(2), "base64url").toString("utf8");
			if (/^https?:\/\/\S+$/i.test(inner)) out.push(inner);
		}
	}
	const inPath = /https?:\/\/?[^/][\s\S]*/i.exec(decode(u.pathname))?.[0];
	if (inPath) out.push(inPath.replace(/^(https?:)\/(?!\/)/i, "$1//"));
	return out;
}
