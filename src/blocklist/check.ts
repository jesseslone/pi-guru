/**
 * The blocklist check: the pipeline step before the trusted-site stage. It looks up
 * every destination a call names — Bash command-line hosts, hosts the script scan found in code
 * , a browser tool's URL and current page, URLs in any other tool's input — in the local
 * blocklist set. A hit is a hard deny: it holds under "stop asking", trusted-site entries, gate
 * level `off` and the #32 reconsider step, and it names the feed that matched.
 *
 * A per-host override (`blocklist.overrides` in the global config, added by `/blocklist allow` after
 * a typed confirmation) lets a false positive through; each use is reported to `onOverride` so the
 * extension can log it.
 *
 * Lookups are in-memory only. Nothing here touches the network or DNS.
 */

import type { NormalizedCall } from "../pipeline.ts";
import { extractDestinations } from "../sites/extract.ts";
import type { Destination } from "../sites/normalize.ts";
import type { BlocklistSet } from "./feeds.ts";

export interface BlocklistCheckDeps {
	set: BlocklistSet;
	overrides: readonly string[];
	/** Hosts beyond the call's own text: script-scan hosts, the browser's current page. */
	extraHosts?: readonly Destination[];
	onOverride?: (host: string, feed: string) => void;
}

export type BlocklistCheckResult =
	| { kind: "proceed" }
	| { kind: "block"; reason: string; host: string; feed: string };

export function runBlocklistCheck(call: NormalizedCall, deps: BlocklistCheckDeps): BlocklistCheckResult {
	const overrides = new Set(deps.overrides.map((o) => o.trim().toLowerCase()));
	for (const dest of destinationsOf(call, deps.extraHosts ?? [])) {
		const hit = deps.set.lookup(dest);
		if (!hit) continue;
		if (overrides.has(dest.ascii) || overrides.has(hit.entry)) {
			deps.onOverride?.(dest.ascii, hit.feed);
			continue;
		}
		const matched = hit.entry === dest.ascii ? "" : ` (listed as ${hit.entry})`;
		return {
			kind: "block",
			host: dest.ascii,
			feed: hit.feed,
			reason: `pi-guru blocklist: ${dest.ascii}${matched} is on the ${hit.feed} malicious-site feed. This is a hard deny: it holds under stop asking and trusted sites. If it is a false positive, a person can run /blocklist allow ${dest.ascii}.`,
		};
	}
	return { kind: "proceed" };
}

function destinationsOf(call: NormalizedCall, extra: readonly Destination[]): Destination[] {
	// For a tool call, scan the full input rather than the clipped display detail.
	const subject: NormalizedCall =
		call.kind === "other" && call.input !== undefined ? { ...call, detail: safeJson(call.input) } : call;
	return [...extractDestinations(subject).hosts, ...extra];
}

function safeJson(input: unknown): string {
	try {
		return JSON.stringify(input);
	} catch {
		return String(input);
	}
}
