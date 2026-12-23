/**
 * The trust store for the trusted site list.
 *
 * A {@link SiteTrust} answers one question — is a destination trusted, denied, or unknown — from
 * four sources, in order of authority:
 *
 *   1. **always-deny** (persisted in config): a match here wins over everything. It holds even when
 *      "stop asking about sites" is on.
 *   2. **seeds** (snapshotted at session start): git remotes, registries, the provider endpoint,
 *      loopback, Docker names, `/etc/hosts` + ssh config, the tailnet.
 *   3. **always-trust** (persisted in config): host or `*.domain` entries.
 *   4. **session trust** (in-memory, this session only): "Allow this session" / a wildcard chosen
 *      at the prompt.
 *
 * Matching rules:
 *   - A `*.domain` wildcard matches that domain **and** its subdomains (`*.example.com` matches
 *     `example.com` and `api.example.com`). It only ever matches a DNS host — never a raw IP.
 *   - A CIDR entry (`127.0.0.0/8`) matches an IPv4 in range.
 *   - Everything else is an exact, case-insensitive host match, except that an always-deny entry also
 *     covers the names below it.
 *
 * The store is pure and in-memory; the extension owns persisting always-trust / always-deny to
 * `pi-guru.json` and reseeding per session.
 */

import { originDomainWildcard } from "./domain.ts";
import { type Destination, parseIp4 } from "./normalize.ts";

export type SiteClass = "trusted" | "denied" | "unknown";

/** The built-in loopback seed: covers `localhost`, `127.0.0.0/8`, and `::1` as one entry. */
export const LOOPBACK_SEEDS: readonly string[] = ["localhost", "127.0.0.0/8", "::1"];

export interface SiteTrustInit {
	/** Seeded trusted patterns (hosts / `*.domain` / IPs / CIDRs), snapshotted at session start. */
	seeds?: readonly string[];
	/** Always-trust patterns from config (persisted). */
	trusted?: readonly string[];
	/** Always-deny patterns from config (persisted); a match wins over any trust. */
	denied?: readonly string[];
}

export class SiteTrust {
	private readonly seeds: Set<string>;
	private readonly trusted: Set<string>;
	private readonly denied: Set<string>;
	private readonly sessionTrusted = new Set<string>();
	private stopAsking = false;
	/** The person chose stop asking when the session had already read untrusted content. */
	private chosenTainted = false;

	constructor(init: SiteTrustInit = {}) {
		this.seeds = normalizeSet(init.seeds);
		this.trusted = normalizeSet(init.trusted);
		this.denied = normalizeSet(init.denied);
	}

	/** Classify a destination. Deny wins; then seeds / always-trust / session trust; else unknown. */
	classify(dest: Destination): SiteClass {
		if ([...this.denied].some((p) => matchDeny(dest, p))) return "denied";
		if (
			this.matchesAny(dest, this.seeds) ||
			this.matchesAny(dest, this.trusted) ||
			this.matchesAny(dest, this.sessionTrusted)
		) {
			return "trusted";
		}
		return "unknown";
	}

	/** Trust a host (or `*.domain`) for the rest of this session only. */
	allowSession(pattern: string): void {
		this.sessionTrusted.add(pattern.trim().toLowerCase());
	}

	/** Add an always-trust entry (the extension persists it to config). */
	trustAlways(pattern: string): void {
		this.trusted.add(pattern.trim().toLowerCase());
	}

	/** Add an always-deny entry (the extension persists it to config). */
	denyAlways(pattern: string): void {
		this.denied.add(pattern.trim().toLowerCase());
	}

	/** "Stop asking about sites this session": an unknown host passes silently — but deny still wins. */
	setStopAsking(on: boolean, tainted = false): void {
		this.stopAsking = on;
		this.chosenTainted = on && tainted;
	}

	/**
	 * Whether questions about sites are off. Reading untrusted content turns them back on, unless the
	 * person chose to stop them knowing that, after it had happened.
	 */
	isQuiet(tainted: boolean): boolean {
		return this.stopAsking && (!tainted || this.chosenTainted);
	}

	isStopAsking(): boolean {
		return this.stopAsking;
	}

	/** Forget this session's trust and the stop-asking flag (config seeds/trust/deny stand). */
	clearSession(): void {
		this.sessionTrusted.clear();
		this.setStopAsking(false);
	}

	/** A snapshot for a `/sites`-style command. */
	list(): { seeds: string[]; trusted: string[]; denied: string[]; session: string[]; stopAsking: boolean } {
		return {
			seeds: [...this.seeds].sort(),
			trusted: [...this.trusted].sort(),
			denied: [...this.denied].sort(),
			session: [...this.sessionTrusted].sort(),
			stopAsking: this.stopAsking,
		};
	}

	private matchesAny(dest: Destination, patterns: Set<string>): boolean {
		for (const p of patterns) {
			if (matchPattern(dest, p)) return true;
		}
		return false;
	}
}

/** Always-deny covers the names below a denied host too, so `sub.evil.example` is no way around it. */
function matchDeny(dest: Destination, pattern: string): boolean {
	const p = pattern.replace(/\.$/, "");
	if (matchPattern(dest, p)) return true;
	return dest.kind === "dns" && !p.startsWith("*.") && dest.ascii.endsWith(`.${p}`);
}

/** True when `dest` matches a single trust pattern (exact host, `*.domain` wildcard, or CIDR). */
export function matchPattern(dest: Destination, pattern: string): boolean {
	const p = pattern.trim().toLowerCase();
	if (p === "") return false;

	// CIDR (`10.0.0.0/8`) — IPv4 only.
	if (p.includes("/")) {
		return dest.kind === "ip4" && ip4InCidr(dest.ascii, p);
	}

	// Wildcard `*.domain` — DNS only, matches the domain and its subdomains. Never an IP.
	if (p.startsWith("*.")) {
		if (dest.kind !== "dns") return false;
		const base = p.slice(2);
		return dest.ascii === base || dest.ascii.endsWith(`.${base}`);
	}

	// Exact host match (IPs compared as their normalized literal).
	return dest.ascii === p;
}

/**
 * The `*.domain` wildcard suggested when the person chooses "Always trust … `*.domain`" for a host:
 * `*.` + its registrable domain (`x.acme.co.uk` → `*.acme.co.uk`). Undefined for an IP, a single
 * label, a bare public suffix, or a platform domain shared by unrelated tenants (`owner.github.io`)
 * — the same rule git-remote seeds use .
 */
export function wildcardFor(dest: Destination): string | undefined {
	if (dest.kind !== "dns") return undefined;
	return originDomainWildcard(dest.ascii);
}

/** True when an IPv4 literal falls inside a CIDR like `127.0.0.0/8`. */
function ip4InCidr(ip: string, cidr: string): boolean {
	const [base, prefixStr] = cidr.split("/");
	const prefix = Number(prefixStr);
	if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
	const a = parseIp4(ip);
	const b = parseIp4(base);
	if (!a || !b) return false;
	const toInt = (o: [number, number, number, number]) =>
		((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
	const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
	return (toInt(a) & mask) === (toInt(b) & mask);
}

function normalizeSet(patterns: readonly string[] | undefined): Set<string> {
	const out = new Set<string>();
	for (const p of patterns ?? []) {
		const t = p.trim().toLowerCase();
		if (t !== "") out.add(t);
	}
	return out;
}
