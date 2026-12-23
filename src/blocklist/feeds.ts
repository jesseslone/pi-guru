/**
 * Malicious-site blocklist feeds: parse a downloaded feed into normalized hostnames and
 * hold them in a compact in-memory set for local lookups.
 *
 * Only hostnames are kept, never full URLs — a URL feed is reduced to its hosts — so memory stays
 * proportional to the number of distinct hosts. One `Set<string>` per feed, so a hit can name the
 * feed that matched.
 *
 * Matching: a listed host matches itself and any name below it (`a.bad.example` hits `bad.example`),
 * never its parent. Phishing Army and HaGeZi's "wildcard domains" lists both mean exactly that. A
 * `urls` feed names files, not sites, so its hosts match exactly. A host everyone publishes on is
 * never listed, and a platform or public suffix never matches its tenants (see shared.ts). A raw IP
 * matches only itself. Lookups never leave the machine.
 */

import { upTo } from "../linear.ts";
import { type Destination, normalizeHost } from "../sites/normalize.ts";
import { isSharedHost, isTenantSuffix } from "./shared.ts";

/** `domains`: one host per line (hosts-file and adblock `||host^` lines accepted). `urls`: one URL per line. */
export type FeedFormat = "domains" | "urls";

export function isFeedFormat(v: unknown): v is FeedFormat {
	return v === "domains" || v === "urls";
}

/** A lowercase ASCII DNS name with at least one dot and no IP shape — needs no normalization. */
const PLAIN_HOST = /^(?=.*[a-z-])[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

const URL_RE = /\b(?:https?|ftp):\/\/[^\s"',<>]+/i;

/** Parse a feed's text into normalized, lowercased hostnames (duplicates kept; the set dedups). */
export function parseFeed(text: string, format: FeedFormat): string[] {
	const out: string[] = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
		const h = format === "urls" ? hostFromUrlLine(line) : hostFromDomainLine(line);
		if (h) out.push(h);
	}
	return out;
}

function hostFromUrlLine(line: string): string | undefined {
	const m = URL_RE.exec(line);
	return m ? normalizeHost(m[0])?.ascii : undefined;
}

function hostFromDomainLine(line: string): string | undefined {
	let s = upTo(line, /\s#/).trimEnd();
	const parts = s.split(/\s+/);
	// hosts-file shape: `0.0.0.0 host`
	if (parts.length >= 2 && /^(0\.0\.0\.0|127\.0\.0\.1|::1?|::)$/.test(parts[0])) s = parts[1];
	else s = parts[0];
	if (s.startsWith("||")) s = s.slice(2);
	s = s.split("^", 1)[0];
	if (s.startsWith("*.")) s = s.slice(2);
	if (s.startsWith(".")) s = s.slice(1);
	if (s === "" || s === "localhost") return undefined;
	// Fast path: a plain lowercase ASCII name is already normalized (feeds are mostly this).
	if (PLAIN_HOST.test(s)) return s;
	return normalizeHost(s)?.ascii;
}

export interface BlocklistHit {
	feed: string;
	/** The listed entry that matched (the host itself or a parent). */
	entry: string;
}

export class BlocklistSet {
	private readonly feeds = new Map<string, { hosts: Set<string>; exact: boolean }>();

	/** Add (or replace) a feed's hosts. Hosts of a `urls` feed match exactly. */
	add(feed: string, hosts: Iterable<string>, format: FeedFormat = "domains"): void {
		const set = new Set<string>();
		for (const h of hosts) if (!isSharedHost(h)) set.add(h);
		this.feeds.set(feed, { hosts: set, exact: format === "urls" });
	}

	/** The first feed listing this host or a parent of it, or undefined. Local only. */
	lookup(dest: Destination): BlocklistHit | undefined {
		const host = dest.ascii.replace(/\.$/, "");
		const parents = dest.kind === "dns" ? parentsOf(host) : [];
		for (const [feed, { hosts, exact }] of this.feeds) {
			if (hosts.has(host)) return { feed, entry: host };
			if (exact) continue;
			for (const p of parents) if (hosts.has(p) && !isTenantSuffix(p)) return { feed, entry: p };
		}
		return undefined;
	}

	counts(): Record<string, number> {
		const out: Record<string, number> = {};
		for (const [feed, { hosts }] of this.feeds) out[feed] = hosts.size;
		return out;
	}

	get size(): number {
		let n = 0;
		for (const { hosts } of this.feeds.values()) n += hosts.size;
		return n;
	}
}

/** `a.b.c.d` → [`b.c.d`, `c.d`]: each parent with at least two labels. */
function parentsOf(host: string): string[] {
	const labels = host.split(".");
	const out: string[] = [];
	for (let i = 1; i <= labels.length - 2; i++) out.push(labels.slice(i).join("."));
	return out;
}
