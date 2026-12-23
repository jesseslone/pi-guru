/**
 * Host normalization for the trusted site list.
 *
 * `normalizeHost` turns a raw destination token — a URL, a bare hostname, an IPv4 or IPv6
 * literal (bracketed or bare), a `user@host`, or a `host:port` — into a {@link Destination}:
 * a lowercased ASCII host with userinfo, path and port stripped, a `kind`
 * (`dns` | `ip4` | `ip6`), and, for an internationalized (punycode) name, the Unicode form
 * shown alongside the ASCII so a homograph cannot hide behind `xn--`.
 *
 * Raw IPs are their own entries — the trust store never lets a wildcard match one (see
 * `trust.ts`), so the `kind` is carried through here.
 *
 * Punycode conversion uses `node:url`'s stable `domainToASCII` / `domainToUnicode` (not the
 * deprecated `punycode` module).
 */

import { domainToASCII, domainToUnicode } from "node:url";

export type HostKind = "dns" | "ip4" | "ip6";

/** A normalized network destination extracted from a tool call. */
export interface Destination {
	/** The normalized, lowercased ASCII host (punycode kept as ASCII). */
	ascii: string;
	/** The Unicode rendering, present only when `ascii` is punycode and differs from it. */
	unicode?: string;
	kind: HostKind;
	/** The raw token the host was found in, for display at the prompt. */
	raw: string;
}

/** Match a full IPv4 dotted-quad with each octet in 0–255. */
const IP4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Parse an IPv4 string into its four octets, or undefined when it is not a valid IPv4. */
export function parseIp4(s: string): [number, number, number, number] | undefined {
	const m = IP4_RE.exec(s);
	if (!m) return undefined;
	const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
	if (octets.some((o) => o > 255)) return undefined;
	return [octets[0], octets[1], octets[2], octets[3]];
}

export function isIp4(s: string): boolean {
	return parseIp4(s) !== undefined;
}

/** A conservative IPv6 test: at least two colons and only hex digits, colons, and an optional zone. */
export function isIp6(s: string): boolean {
	const bare = s.split("%", 1)[0]; // drop a %zone suffix
	if ((bare.match(/:/g)?.length ?? 0) < 2) return false;
	return /^[0-9a-f:]+$/i.test(bare);
}

/**
 * Stands for a piece of text that is only known at run time (a variable, a command's output). The
 * shell walker and the code scan put it where that piece goes, so `https://github.com/$ID` still has a
 * readable host and `https://$HOST/` does not.
 */
export const OPAQUE = "\uE000";

/** What one token says about where it points. */
export type HostReading =
	| { kind: "host"; host: Destination }
	/** It names a destination, but which one can't be told, or tools disagree about it. */
	| { kind: "ambiguous"; reason: string }
	/** It names no host. */
	| { kind: "none" };

const NONE: HostReading = { kind: "none" };
const ambiguous = (reason: string): HostReading => ({ kind: "ambiguous", reason });

/** Schemes whose URLs may be written with one, three or more slashes and still reach a host. */
const WEB_SCHEME = /^(?:https?|wss?|ftps?):/i;

/**
 * Read the host of a URL, `[user@]host[:port][/path]`, or IP literal, the way both curl and browsers
 * do. The authority ends at the first `/`, `?` or `#`, and only then is userinfo looked for, so an `@`
 * later in the URL can't pose as the host . Where tools disagree the answer is "ambiguous".
 */
export function readHost(raw: string): HostReading {
	const token = raw.trim();
	if (PLAIN_NAME.test(token)) return { kind: "host", host: { ascii: token, kind: "dns", raw: token } };
	// Browsers drop tabs and newlines anywhere in a URL.
	let s = token.replace(/[\t\n\r]/g, "");
	if (s === "") return NONE;

	const scheme = /^[a-z][a-z0-9+.-]*:(?=\/\/)/i.exec(s) ?? WEB_SCHEME.exec(s);
	if (scheme) {
		if (/^file:/i.test(s)) return NONE;
		s = s.slice(scheme[0].length);
		if (!/^[/\\]/.test(s)) {
			if (/^\d*$/.test(s)) return NONE;
			return ambiguous("a URL without slashes after its scheme");
		}
		s = WEB_SCHEME.test(scheme[0]) ? s.replace(/^\/+/, "") : s.slice(2);
	} else if (s.startsWith("//")) {
		s = s.slice(2);
	}

	const authority = s.slice(0, endOfAuthority(s));
	if (authority.includes("\\")) return ambiguous("a backslash in the host, which tools read differently");
	const at = authority.lastIndexOf("@");
	if (/%(?:2f|3f|23|40|5c)/i.test(authority.slice(at + 1)))
		return ambiguous("an encoded delimiter in the host");
	return hostOnly(authority.slice(at + 1), token, scheme !== null);
}

/** A plain lowercase name such as `api.example.com`: by far the most common case, read without parsing. */
const PLAIN_NAME = /^(?!xn--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.(?!xn--)[a-z](?:[a-z0-9-]*[a-z0-9])?)+$/;

function endOfAuthority(s: string): number {
	const end = s.search(/[/?#]/);
	return end === -1 ? s.length : end;
}

/** Read `host[:port]`, userinfo and path already gone. */
function hostOnly(hostPort: string, raw: string, hadScheme: boolean): HostReading {
	let host = hostPort;
	if (host.startsWith("[")) {
		const close = host.indexOf("]");
		if (close === -1) return hadScheme ? ambiguous("an unclosed [ in the host") : NONE;
		const inner = host.slice(1, close).split("%", 1)[0].toLowerCase();
		const ip6 = canonicalIp6(inner);
		if (ip6) return { kind: "host", host: { ascii: ip6, kind: "ip6", raw } };
		return hadScheme ? ambiguous("a pattern in the host") : NONE;
	}
	const colons = host.match(/:/g)?.length ?? 0;
	// Two or more colons is a bare IPv6 address, which is never split on them.
	if (colons === 1) host = host.slice(0, host.indexOf(":"));
	if (host.includes(OPAQUE)) return ambiguous("the host is built at run time");
	if (colons >= 2) {
		const ip6 = canonicalIp6(host.split("%", 1)[0].toLowerCase());
		if (ip6) return { kind: "host", host: { ascii: ip6, kind: "ip6", raw } };
		return hadScheme ? ambiguous("a host with several colons") : NONE;
	}
	if (host === "") return NONE;
	if (host.includes("%")) {
		try {
			host = decodeURIComponent(host);
		} catch {
			return ambiguous("a broken percent-encoding in the host");
		}
	}
	if (!/^[a-z0-9._\-\u00a1-\uffff]+$/i.test(host))
		return hadScheme ? ambiguous("a pattern in the host") : NONE;
	if (/^[\d.]+$/.test(host) && /(?:^|\.)0\d/.test(host))
		return ambiguous("an octal address, which tools read differently");

	// Also turns 2130706433, 0x7f000001 and 127.1 into the address they reach.
	const ascii = domainToASCII(host.toLowerCase()).replace(/\.$/, "");
	if (ascii === "" || ascii.includes("..") || ascii.startsWith(".")) return ambiguous("a malformed host");
	if (isIp4(ascii)) return { kind: "host", host: { ascii, kind: "ip4", raw } };
	const unicode = domainToUnicode(ascii) || ascii;
	const dest: Destination = { ascii, kind: "dns", raw };
	if (unicode !== ascii) dest.unicode = unicode;
	return { kind: "host", host: dest };
}

/** One spelling per IPv6 address (`0:0:0:0:0:0:0:1` is `::1`), or undefined when it isn't one. */
function canonicalIp6(s: string): string | undefined {
	if (!s.includes(":")) return undefined;
	try {
		return new URL(`http://[${s}]/`).hostname.slice(1, -1);
	} catch {
		return undefined;
	}
}

/** {@link readHost} for callers that only want a certain host: undefined for anything else. */
export function normalizeHost(raw: string): Destination | undefined {
	const r = readHost(raw);
	return r.kind === "host" ? r.host : undefined;
}
