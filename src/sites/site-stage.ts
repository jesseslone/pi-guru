/**
 * The trusted-site stage: the pipeline step that decides whether a change call may
 * reach the hosts it names. Deterministic extraction, then trust classification, then — for an
 * untrusted host or an unreadable target — a prompt (or, unattended, a deny).
 *
 * It runs *before* the judge and does not replace it: allowing a host clears the *where* question
 * only; the call still flows on to the session-allow / judge / gate stages for the *what*.
 *
 * Order within the stage:
 *   1. **Sensitive-file guard.** A write/edit to a file that decides where later commands connect
 *      (`/etc/hosts`, ssh, git, npm and pip settings) gets its own prompt and never grows the trusted set. Unattended ⇒ deny.
 *   2. **Always-deny.** Any named host on the deny list blocks the call outright — this holds even
 *      when "stop asking about sites" is on.
 *   3. **Unknown hosts / unreadable target.** Each is prompted (Allow once / Allow this session /
 *      Always trust host or `*.domain` / Deny / Always deny / Stop asking about sites). With no UI,
 *      an unknown host is denied. With "stop asking" on, unknown hosts pass silently, but a target that
 *      can't be read still asks.
 *
 * The prompt, trust store, config persistence, and scrollback notes are injected, so the logic is
 * unit-testable with fakes.
 */

import { quoteValue } from "../fence.ts";
import type { NormalizedCall } from "../pipeline.ts";
import type { ScriptScan } from "../scan/scan.ts";
import { hostLabel, riskyLabel, snippetText } from "../scan/summary.ts";
import { type DestinationScan, extractDestinations, trustFileTargets, unknownTarget } from "./extract.ts";
import type { Destination } from "./normalize.ts";
import type { SiteTrust } from "./trust.ts";
import { wildcardFor } from "./trust.ts";

/** What the prompt is deciding. `host` is absent for an unreadable ("network target unknown") call. */
export interface SiteGateRequest {
	toolName: string;
	detail: string;
	/** The host under decision; absent when the target is unreadable. */
	host?: Destination;
	/** Why the target is unreadable, when `host` is absent. */
	unknownReason?: string;
	/** A suggested `*.domain` wildcard, when the host supports one. */
	wildcard?: string;
	/** Set when this is the sensitive-file guard (names the file); limits the menu to allow/deny. */
	trustFileEdit?: string;
	/** A `file:line` code snippet (from the script scan) showing why the host/target was flagged. */
	snippet?: string;
	/** Set when this is the obfuscation gate — a host/API hidden behind encoding; always asks. */
	obfuscated?: boolean;
	/**
	 * Set when a browser navigation hit one of its exceptions: a raw IP, a lookalike
	 * domain, or data in the URL. The menu is allow once / deny (plus stop asking unless `alwaysAsk`).
	 */
	browserException?: string;
	/** With `browserException`: the content is written to a page rather than carried by a URL. */
	pageWrite?: boolean;
	/** With `browserException`: the URL carries local file content, so "stop asking" is not offered. */
	alwaysAsk?: boolean;
}

export type SiteGateChoice =
	| "allow-once"
	| "allow-session"
	| "trust-host"
	| "trust-wildcard"
	| "deny"
	| "deny-always"
	| "stop-asking";

/** Presents the site prompt. Must only return `stop-asking` once the typed confirmation succeeds. */
export type SiteGate = (req: SiteGateRequest) => Promise<SiteGateChoice>;

export interface SiteCheckDeps {
	trust: SiteTrust;
	gate: SiteGate;
	hasUI: boolean;
	home: string;
	/** The directory the call's relative paths resolve against. */
	cwd?: string;
	/** Persist an always-trust entry to the global config. */
	persistTrust: (pattern: string) => void;
	/** Persist an always-deny entry to the global config. */
	persistDeny: (pattern: string) => void;
	/** Record a site decision in scrollback (nothing enters model context). */
	note: (outcome: string, detail: string) => void;
	/**
	 * The static script scan. When present and the call runs scannable code, it resolves
	 * the "where" from the code itself — hosts (literal or decoded), obfuscation, dynamic/unscannable
	 * targets — replacing the blanket "network target unknown" the interpreter rule used to force.
	 * Absent ⇒ the stage falls back to the #25 command-line extraction only.
	 */
	scan?: (call: NormalizedCall) => ScriptScan | undefined;
	/** Where the call reaches, when its text needs a reading of its own (a codemode script). */
	destinations?: (call: NormalizedCall) => DestinationScan | undefined;
	/**
	 * The untrusted-content taint: once the session has browsed arbitrary pages, "stop
	 * asking about sites" no longer silences unknown hosts here — they prompt again.
	 */
	tainted?: () => boolean;
}

export type SiteCheckResult = { kind: "proceed" } | { kind: "block"; reason: string };

/** Run the site stage for one change call. */
export async function runSiteCheck(call: NormalizedCall, deps: SiteCheckDeps): Promise<SiteCheckResult> {
	// 1. Sensitive-file guard — its own prompt; never grows the trusted set.
	const scanned = deps.scan?.(call);
	const guardFiles = trustFileTargets(call, { home: deps.home, cwd: deps.cwd, written: scanned?.written });
	if (guardFiles.length > 0) {
		const file = guardFiles[0];
		if (!deps.hasUI) {
			return { kind: "block", reason: blockReason(`an edit to ${file} needs a person to review it`) };
		}
		const choice = await deps.gate({
			toolName: call.toolName,
			detail: call.detail,
			trustFileEdit: file,
		});
		if (choice === "deny" || choice === "deny-always") {
			deps.note("denied (sensitive file)", file);
			return { kind: "block", reason: blockReason(`edit to ${file} denied`) };
		}
		deps.note("allowed once (sensitive file)", file);
		// Fall through: the call may still name network hosts; the normal gate also still runs.
	}

	const picture = buildPicture(call, scanned, deps);

	// 2. Always-deny — a match on any named host (literal or decoded) blocks, even under stop-asking.
	for (const nh of picture.hosts) {
		if (deps.trust.classify(nh.host) === "denied") {
			deps.note("denied (always-deny site)", display(nh.host));
			return { kind: "block", reason: blockReason(`${display(nh.host)} is on the always-deny list`) };
		}
	}

	// 3. Obfuscation gate — a host or network API visible only after decoding. This ALWAYS asks, even
	//    when "stop asking about sites" is on; unattended it is denied (no one can weigh a hidden target).
	if (picture.obfuscated) {
		if (!deps.hasUI) {
			deps.note("denied (obfuscated network target)", "no UI");
			return {
				kind: "block",
				reason: blockReason("an obfuscated network target was found and no one is here to review it"),
			};
		}
		const res = await promptObfuscated(call, picture, deps);
		if (res.kind === "block") return res;
		// Allowed: fall through and still weigh any plain untrusted host / unreadable target below.
	}

	// "Stop asking about sites" covers plain untrusted hosts and targets that can't be read: the call goes
	// on to the judge, which is told what could not be read. Not with no one there, and not once the
	// session has read untrusted content, unless the person chose it after that.
	const silenced = deps.hasUI && deps.trust.isQuiet(deps.tainted?.() ?? false);
	const unknownHosts = silenced
		? []
		: picture.hosts.filter((nh) => !nh.obfuscated && deps.trust.classify(nh.host) === "unknown");

	if (silenced && picture.unknown)
		deps.note("not asked (stop asking): network target unknown", picture.unknownReason ?? "");

	// Nothing left to ask about.
	if (silenced || (unknownHosts.length === 0 && !picture.unknown)) return { kind: "proceed" };

	// Unattended: no one can answer, so an unknown destination is denied.
	if (!deps.hasUI) {
		const what = unknownHosts.length > 0 ? display(unknownHosts[0].host) : "an unreadable network target";
		return {
			kind: "block",
			reason: blockReason(`${what} is not on the trusted site list and no one is here to allow it`),
		};
	}

	// Prompt for each unknown host, then for an unreadable target.
	for (const nh of unknownHosts) {
		const result = await promptHost(call, nh.host, deps, nh.snippet);
		if (result.kind === "block") return result;
		if (result.stopAsking) return { kind: "proceed" };
	}
	if (picture.unknown) {
		const result = await promptUnknownTarget(call, picture.unknownReason, deps);
		if (result.kind === "block") return result;
	}
	return { kind: "proceed" };
}

/** A network host the call reaches, with the scan snippet (if any) and whether it was obfuscated. */
interface NetHost {
	host: Destination;
	snippet?: string;
	obfuscated: boolean;
}

/** The merged "where does this call reach" picture from the script scan and/or #25 extraction. */
interface NetPicture {
	hosts: NetHost[];
	obfuscated: boolean;
	unknown: boolean;
	unknownReason?: string;
	/** Snippets of the obfuscated findings, for the obfuscation prompt. */
	obfuscatedSnippets: string[];
}

/**
 * Build the network picture. The script scan reads the command and the code it runs, so when
 * there is one it is the whole answer; otherwise the call's own text is read without opening files.
 */
function buildPicture(call: NormalizedCall, scan: ScriptScan | undefined, deps: SiteCheckDeps): NetPicture {
	if (scan) {
		const hosts: NetHost[] = [
			...scan.commandHosts.map((host) => ({ host, obfuscated: false })),
			...scan.hosts.map((h) => ({
				host: h.host,
				obfuscated: h.obfuscated,
				snippet: `${hostLabel(h)}\n${snippetText(h.snippet)}`,
			})),
		];
		return {
			hosts: uniqueHosts(hosts),
			obfuscated: scan.obfuscated,
			unknown: scan.unknowns.length > 0,
			unknownReason: scan.unknowns.length > 0 ? unknownTarget(describeUnknowns(scan.unknowns)) : undefined,
			obfuscatedSnippets: [
				...scan.hosts.filter((h) => h.obfuscated).map((h) => `${hostLabel(h)}\n${snippetText(h.snippet)}`),
				...scan.risky
					.filter((r) => r.obfuscated && r.kind === "network-api")
					.map((r) => `${riskyLabel(r)}\n${snippetText(r.snippet)}`),
			],
		};
	}
	const d = deps.destinations?.(call) ?? extractDestinations(call);
	return {
		hosts: d.hosts.map((host) => ({ host, obfuscated: false })),
		obfuscated: false,
		unknown: d.unknown,
		unknownReason: d.unknownReason,
		obfuscatedSnippets: [],
	};
}

/** One prompt per host, keeping the first place it was found. */
function uniqueHosts(hosts: NetHost[]): NetHost[] {
	const out = new Map<string, NetHost>();
	for (const h of hosts)
		if (!out.has(`${h.host.ascii} ${h.obfuscated}`)) out.set(`${h.host.ascii} ${h.obfuscated}`, h);
	return [...out.values()];
}

/** The first unknown with where it was found, and how many more there are. */
function describeUnknowns(unknowns: ScriptScan["unknowns"]): string {
	const [first] = unknowns;
	const where = first.origin && !first.unread ? ` (${quoteValue(first.origin)}, line ${first.line})` : "";
	const more = new Set(unknowns.map((u) => u.reason)).size - 1;
	return `${first.reason}${where}${more > 0 ? `, and ${more} more` : ""}`;
}

/** The obfuscation prompt — a host/API hidden by encoding. Allow once or deny; it never offers trust. */
async function promptObfuscated(
	call: NormalizedCall,
	picture: NetPicture,
	deps: SiteCheckDeps,
): Promise<PromptOutcome> {
	const choice = await deps.gate({
		toolName: call.toolName,
		detail: call.detail,
		obfuscated: true,
		unknownReason: "an obfuscated network target — a host or network call was hidden behind encoding",
		snippet: picture.obfuscatedSnippets.join("\n\n"),
	});
	if (choice === "deny" || choice === "deny-always") {
		deps.note("denied (obfuscated network target)", picture.obfuscatedSnippets[0] ?? "");
		return { kind: "block", reason: blockReason("an obfuscated network target was denied") };
	}
	deps.note("allowed once (obfuscated network target)", picture.obfuscatedSnippets[0] ?? "");
	return { kind: "proceed" };
}

export type PromptOutcome = { kind: "proceed"; stopAsking?: boolean } | { kind: "block"; reason: string };

/** Prompt for one untrusted host (shared with the browser stage, the design notes). */
export async function promptHost(
	call: NormalizedCall,
	host: Destination,
	deps: SiteCheckDeps,
	snippet?: string,
): Promise<PromptOutcome> {
	const wildcard = wildcardFor(host);
	const choice = await deps.gate({
		toolName: call.toolName,
		detail: call.detail,
		host,
		wildcard,
		snippet,
	});
	switch (choice) {
		case "allow-once":
			deps.note("allowed once (site)", display(host));
			return { kind: "proceed" };
		case "allow-session":
			deps.trust.allowSession(host.ascii);
			deps.note("trusted this session (site)", display(host));
			return { kind: "proceed" };
		case "trust-host":
			deps.trust.trustAlways(host.ascii);
			deps.persistTrust(host.ascii);
			deps.note("always trusted (site)", host.ascii);
			return { kind: "proceed" };
		case "trust-wildcard": {
			const pattern = wildcard ?? host.ascii;
			deps.trust.trustAlways(pattern);
			deps.persistTrust(pattern);
			deps.note("always trusted (site)", pattern);
			return { kind: "proceed" };
		}
		case "deny":
			deps.note("denied (site)", display(host));
			return { kind: "block", reason: blockReason(`${display(host)} is not trusted`) };
		case "deny-always":
			deps.trust.denyAlways(host.ascii);
			deps.persistDeny(host.ascii);
			deps.note("always denied (site)", host.ascii);
			return { kind: "block", reason: blockReason(`${display(host)} added to the always-deny list`) };
		case "stop-asking":
			deps.trust.setStopAsking(true, deps.tainted?.() ?? false);
			deps.note("stopped asking about sites this session", display(host));
			return { kind: "proceed", stopAsking: true };
	}
}

async function promptUnknownTarget(
	call: NormalizedCall,
	reason: string | undefined,
	deps: SiteCheckDeps,
): Promise<PromptOutcome> {
	const choice = await deps.gate({
		toolName: call.toolName,
		detail: call.detail,
		unknownReason: reason ?? "network target unknown",
	});
	if (choice === "stop-asking") {
		deps.trust.setStopAsking(true, deps.tainted?.() ?? false);
		deps.note("stopped asking about sites this session", reason ?? "network target unknown");
		return { kind: "proceed", stopAsking: true };
	}
	if (choice === "deny" || choice === "deny-always") {
		deps.note("denied (network target unknown)", reason ?? "");
		return { kind: "block", reason: blockReason("the network target could not be read and was denied") };
	}
	// There is no host to trust for an unreadable target; any allow is a one-off.
	deps.note("allowed once (network target unknown)", reason ?? "");
	return { kind: "proceed" };
}

function display(host: Destination): string {
	return host.unicode && host.unicode !== host.ascii ? `${host.ascii} (${host.unicode})` : host.ascii;
}

function blockReason(detail: string): string {
	return `pi-guru: trusted-site check — ${detail}. The judge still reviews what is sent; this covers where it goes.`;
}
