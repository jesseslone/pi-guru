/**
 * Whether a web address may be opened. A few addresses ask the person on their face: not
 * the web, a raw IP, an imitation, credentials, or text read from this machine. Otherwise what counts is
 * where the address came from (`given.ts`); how it looks only becomes a fact for the judge.
 */

import { quoteValue } from "../fence.ts";
import { registrableDomain } from "../sites/domain.ts";
import type { Destination } from "../sites/normalize.ts";
import type { SiteTrust } from "../sites/trust.ts";
import { parseTarget } from "../sites/url.ts";
import { decode, type GivenAddresses, redirectTargets } from "./given.ts";
import { isCommonHost } from "./host-labels.ts";
import type { ReadIndex } from "./reads.ts";

export type UrlExceptionKind =
	| "local-content"
	| "scheme"
	| "unreadable"
	| "raw-ip"
	| "lookalike"
	| "credentials";

export interface UrlException {
	kind: UrlExceptionKind;
	reason: string;
	/** Asks even under "stop asking about sites". */
	alwaysAsk?: boolean;
}

/** Well-known names a lookalike imitates (plus the configured search engines and trusted hosts). */
const BRANDS = [
	"google",
	"github",
	"gitlab",
	"microsoft",
	"apple",
	"paypal",
	"amazon",
	"facebook",
	"openai",
	"anthropic",
	"npmjs",
	"pypi",
	"cloudflare",
	"dropbox",
	"linkedin",
	"youtube",
	"wikipedia",
	"stackoverflow",
	"duckduckgo",
];

/**
 * The navigation exception a URL hits, or undefined. With `trusted`, the host rules don't apply; the
 * ones about the scheme and locally read text always do.
 */
export function urlException(
	url: string,
	reads: ReadIndex,
	opts: { trusted?: boolean; brands?: readonly string[] } = {},
): UrlException | undefined {
	const target = parseTarget(url);
	const host = target.url?.hostname;
	const once = decode(url);
	const token =
		reads.findIn(url, host) ??
		reads.findIn(once, host) ??
		reads.findIn(decode(once), host) ??
		(target.dest ? reads.findInHost(target.dest.ascii) : undefined);
	if (token) {
		return {
			kind: "local-content",
			alwaysAsk: true,
			reason: `the URL contains text the session read locally (${quoteValue(`${token.slice(0, 6)}…`)})`,
		};
	}
	if (target.href.toLowerCase() === "about:blank") return undefined;
	const { scheme, wrapper, url: parsed, dest } = target;
	if (wrapper || (scheme !== "http" && scheme !== "https")) {
		return {
			kind: "scheme",
			reason: `${quoteValue(wrapper ?? scheme)} is not a web address${scheme === "file" ? " (it opens a local file)" : ""}`,
			alwaysAsk: scheme === "file" || scheme === "javascript",
		};
	}
	if (!parsed || !dest) return { kind: "unreadable", reason: "no host can be read from the URL" };
	if (opts.trusted) return undefined;
	if (dest.kind === "ip4" || dest.kind === "ip6") {
		return { kind: "raw-ip", reason: `${dest.ascii} is a raw IP address, not a domain name` };
	}
	const look = lookalike(dest, opts.brands ?? []);
	if (look) return { kind: "lookalike", reason: look };
	if (parsed.username || parsed.password) {
		return { kind: "credentials", reason: "the URL carries a user name or password before the host" };
	}
	return undefined;
}

export interface AddressDeps {
	given: GivenAddresses;
	reads: ReadIndex;
	searchEngines: ReadonlySet<string>;
	trust: Pick<SiteTrust, "classify" | "list">;
}

export interface AddressVerdict {
	/** A reason to ask the person. */
	exception?: UrlException;
	/** Opens without a prompt or the judge. */
	free: boolean;
	/** Every host opening this may reach: the address's own, and where a redirect link leads. */
	hosts: Destination[];
	/** For the judge, when not free. Holds no text from the address except host names. */
	facts: string[];
}

/** Judge an address by where it came from: given to the agent, or put together by it. */
export function assessAddress(url: string, deps: AddressDeps, depth = 0): AddressVerdict {
	const { given, trust } = deps;
	const { url: u, dest, href } = parseTarget(url);
	const engine = dest !== undefined && deps.searchEngines.has(dest.ascii);
	const trusted = dest !== undefined && trust.classify(dest) === "trusted";
	const brands = [...deps.searchEngines, ...trust.list().trusted];
	const exception = urlException(url, deps.reads, { trusted: trusted || engine, brands });
	const hosts = dest ? [dest] : [];
	if (exception || !u || !dest) {
		return { exception, free: !exception && href.toLowerCase() === "about:blank", hosts, facts: [] };
	}

	const wasGiven = given.has(url) || given.isStep(url);
	const inside = redirectTargets(url);
	const said = engine || isListed(dest, trust) ? [] : [...chosenLabels(dest.ascii, trusted), u.port];
	if (engine && isPlainSearch(u) && sendsPlainText(u, [], said, deps.reads))
		return { free: true, hosts, facts: [] };
	const plain = sendsPlainText(u, inside, said, deps.reads);
	if (engine || trusted) {
		// These sites forward to others, so an address carried inside is weighed as if opened directly.
		const inner = depth < 3 ? inside.map((t) => assessAddress(t, deps, depth + 1)) : [];
		for (const v of inner) hosts.push(...v.hosts);
		const stopped = engine ? inner.find((v) => v.exception)?.exception : undefined;
		if (stopped) return { exception: stopped, free: false, hosts, facts: [] };
		const forwards = inner.length > 0 && inner.some((v) => !v.free);
		if (wasGiven || (plain && !forwards && (trusted ? depth < 3 : inner.length > 0)))
			return { free: true, hosts, facts: [] };
		const facts = [BUILT, ...inner.flatMap((v) => v.facts).filter((f) => f !== BUILT)];
		if (!plain) facts.push(LOCAL_TEXT);
		if (inner.length > 0)
			facts.push(
				`It goes through ${quoteValue(dest.ascii)}, which may forward to ${quoteValue(hosts.at(-1)?.ascii ?? "")}.`,
			);
		return { free: false, hosts, facts: [...new Set([...facts, ...dataFacts(u)])] };
	}
	const front = isBareSite(u, dest, given);
	if (wasGiven || (front && (plain || given.hasHost(dest.ascii)))) return { free: true, hosts, facts: [] };
	const seen = given.hasHost(dest.ascii)
		? `The site ${quoteValue(dest.ascii)} has come up in a message from the person or on a page, but not with this address.`
		: `The site ${quoteValue(dest.ascii)} has not come up in the person's messages or on a page.`;
	return { free: false, hosts, facts: [BUILT, seen, ...(front ? [LOCAL_TEXT] : []), ...dataFacts(u)] };
}

/** For the judge: text that is not a few plain words, in a session that has read something local. */
export const LOCAL_TEXT =
	"The session has read files or command output from this machine, and the text sent here is more than a few plain words, so it may carry some of that.";

/** Parameter names that say nothing. Any other counts as text. */
const USUAL_PARAM =
	/^(?:q|query|s|search|text|term|p|page|per_page|start|num|count|limit|offset|hl|gl|lr|lang|kl|ie|oe|tbm|udm|sort|order|type|tab|filter|state|safe|source|ref|id|v)$/;

/** Whether a site is trusted by exactly this name, which then says nothing the agent chose. */
function isListed(dest: Destination, trust: AddressDeps["trust"]): boolean {
	const { seeds, trusted, session } = trust.list();
	return dest.kind !== "dns" || [seeds, trusted, session].some((l) => l.includes(dest.ascii));
}

/** A letter or digit written as `%67`, which says something by how it is spelled. */
const NEEDLESS_ESCAPE = /%(?:3\d|[46][1-9a-f]|[57][0-9a])/i;

/**
 * Whether everything an address says may be sent without the judge: the names in its host
 * (`fromHost`), path, parameters and fragment, taken together. An address inside is weighed on its own.
 */
function sendsPlainText(
	u: URL,
	inside: readonly string[],
	fromHost: readonly string[],
	reads: ReadIndex,
): boolean {
	if (!reads.hasLocal) return true;
	const tail = `${u.pathname}${u.search}${u.hash}`;
	if (u.username || u.password || u.searchParams.size > 8 || u.pathname.includes("//")) return false;
	if (NEEDLESS_ESCAPE.test(tail)) return false;
	const params = [...u.searchParams].flatMap(([name, v]) => [
		...(USUAL_PARAM.test(name) ? [] : [name]),
		...(inside.some((t) => t.endsWith(v.trim().replace(/^[\\/]{2}/, ""))) ? [] : [v]),
	]);
	const path = u.pathname.split("/").map(decode);
	return reads.isFree(...fromHost, ...path, ...params, decode(u.hash.slice(1)));
}

/** The names in a host the agent may have chosen: those in front of a trusted domain, or all but the public ending. */
function chosenLabels(host: string, trusted: boolean): string[] {
	const domain = registrableDomain(host);
	if (!domain) return host.split(".");
	const below = host.slice(0, -domain.length).split(".");
	return trusted ? below : [...below, domain.split(".")[0]];
}

const BUILT =
	"The web address was put together by the agent: neither the person nor a page gave it. Opening it sends everything in the address to that site.";

/** What in an address looks like it carries data. */
function dataFacts(u: URL): string[] {
	const facts: string[] = [];
	if (dataInLabels(u.hostname)) facts.push("The host name has an encoded or random-looking part.");
	const tail = `${u.pathname}${u.search}${u.hash}`;
	if (tail.length > 200) facts.push(`The part after the host is long (${tail.length} characters).`);
	const pieces = [...u.pathname.split("/"), ...[...u.searchParams].flat(), u.hash.slice(1)].map(decode);
	const joined = decode(tail).replace(/[^A-Za-z0-9+_-]/g, "");
	if (pieces.some(isBlob) || (tail.length > 60 && isBlob(joined)))
		facts.push("It carries an encoded or random-looking piece of text.");
	return facts;
}

/** Paths where the seeded search engines take a search. Anything else there may forward elsewhere. */
const SEARCH_PATH = /^\/(?:search|html\/?|lite\/?|webhp|sp\/search|do\/d?search)?$/;
const MAX_SEARCH = 500;

/** A search on a search engine, and only that: no first-result jump, no shortcut to another site. */
function isPlainSearch(u: URL): boolean {
	if (!SEARCH_PATH.test(u.pathname) || u.hash || u.port || u.username || u.password) return false;
	if (u.searchParams.has("btnI")) return false;
	const values = [...u.searchParams.values()];
	return decode(u.search).length <= MAX_SEARCH && !values.some(leavesSearch);
}

/** Search text the engine answers by opening another site: a `!shortcut`, or a leading backslash. A word ending in `!` may be one too. */
export function leavesSearch(text: string): boolean {
	return /^\s*\\|(?:^|\s)!\s*\w|\w!(?:\s|$)/.test(text);
}

/**
 * A site's front page. Its name is all that is sent, so a name with an uncommon part below the domain is
 * left to the judge unless that very host was given.
 */
function isBareSite(u: URL, dest: Destination, given: GivenAddresses): boolean {
	if (u.pathname !== "/" || u.search || u.hash || u.port) return false;
	if (given.hasHost(dest.ascii)) return true;
	return isCommonHost(dest.ascii);
}

/** Hex of 48+ characters, or base64/base64url of 40+ with mixed case and digits and high entropy. */
function isBlob(s: string): boolean {
	if (/^[0-9a-f]{48,}$/i.test(s)) return true;
	if (
		s.length >= 40 &&
		/^[A-Za-z0-9+/_-]+={0,2}$/.test(s) &&
		/[a-z]/.test(s) &&
		/[A-Z]/.test(s) &&
		/\d/.test(s)
	)
		return entropy(s) >= 4;
	return false;
}

/**
 * Data hidden in the labels below the registrable domain, which its owner can read from DNS alone.
 * Hostnames are lowercase, so mixed case says nothing: a letters-and-digits run of 24+ with a digit,
 * any run of 40+, or 52+ characters of labels with several digits (a value split across labels).
 */
function dataInLabels(host: string): boolean {
	const registrable = registrableDomain(host);
	if (!registrable || registrable === host) return false;
	const sub = host.slice(0, -registrable.length - 1);
	if (sub.split(/[^a-z0-9]+/).some((r) => r.length >= 40 || (r.length >= 24 && /\d/.test(r)))) return true;
	const all = sub.replace(/[^a-z0-9]/g, "");
	return all.length >= 52 && (all.match(/\d/g)?.length ?? 0) >= 4;
}

function entropy(s: string): number {
	const counts = new Map<string, number>();
	for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
	let h = 0;
	for (const n of counts.values()) {
		const p = n / s.length;
		h -= p * Math.log2(p);
	}
	return h;
}

/** Why a domain looks like an imitation, or undefined. */
function lookalike(dest: Destination, extraHosts: readonly string[]): string | undefined {
	if (dest.kind !== "dns") return undefined;
	const labels = dest.ascii.split(".");
	if (labels.some((l) => l.startsWith("xn--"))) {
		return `${dest.ascii} is an internationalized name${dest.unicode ? ` (${dest.unicode})` : ""} that may imitate another site`;
	}
	if (labels.length < 2) return undefined;
	const label = labels[labels.length - 2];
	const brands = new Set([...BRANDS, ...extraHosts.map((h) => h.split(".").at(-2) ?? "").filter(Boolean)]);
	if (brands.has(label)) return undefined;
	const sk = skeleton(label);
	for (const b of brands) {
		if (sk === b || (b.length >= 6 && editDistanceAtMostOne(label, b))) {
			return `${dest.ascii} looks like ${b} but is a different domain`;
		}
	}
	return undefined;
}

function skeleton(s: string): string {
	return s
		.replace(/0/g, "o")
		.replace(/1/g, "l")
		.replace(/3/g, "e")
		.replace(/5/g, "s")
		.replace(/rn/g, "m")
		.replace(/vv/g, "w");
}

function editDistanceAtMostOne(a: string, b: string): boolean {
	if (a === b) return false;
	if (Math.abs(a.length - b.length) > 1) return false;
	let i = 0;
	let j = 0;
	let edits = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			i++;
			j++;
			continue;
		}
		if (++edits > 1) return false;
		if (a.length > b.length) i++;
		else if (b.length > a.length) j++;
		else {
			i++;
			j++;
		}
	}
	return edits + (a.length - i) + (b.length - j) <= 1;
}
