/**
 * Destination extraction for the trusted site list — deterministic, runs before the
 * judge. Given a {@link NormalizedCall}, pull every network host it names, or report that the
 * destination cannot be seen ("network target unknown").
 *
 * A Bash command goes through the same reader as the script scan (`scan/engine.ts`, the design notes), here
 * without access to files: a script it runs is "unknown" until the scan has opened it.
 *
 * Writes/edits make no network call, so they contribute no hosts here; the sensitive-file guard
 * (`/etc/hosts`, ssh config) is a separate concern — see {@link trustFileTargets}.
 */

import { extractArgTargets, extractRedirectTargets } from "../classify.ts";
import { AFTER_URL, trimEnd } from "../linear.ts";
import type { NormalizedCall } from "../pipeline.ts";
import { URL_IN_TEXT } from "../scan/code/urls.ts";
import { Engine } from "../scan/engine.ts";
import { joinPath } from "../shell/argv.ts";
import { type Destination, readHost } from "./normalize.ts";

/** The result of scanning a tool call for destinations. */
export interface DestinationScan {
	/** The resolved hosts, deduplicated by normalized ASCII. */
	hosts: Destination[];
	/** True when the call can reach the network but its target cannot be read. */
	unknown: boolean;
	/** A short reason for `unknown`, shown at the prompt. */
	unknownReason?: string;
}

/** Say why a target is unreadable, the way every prompt and log words it. */
export function unknownTarget(reason: string): string {
	return `${reason} — network target unknown`;
}

/** Extract every network destination a change call names. */
export function extractDestinations(call: NormalizedCall): DestinationScan {
	// write/edit make no network call — no hosts (the sensitive-file guard is separate).
	if (call.kind === "bash") {
		const engine = new Engine(undefined);
		engine.run(call.command ?? "");
		return result(
			engine.hosts.map((h) => h.host),
			engine.unknowns[0]?.reason,
		);
	}
	if (call.kind === "other") return call.input === undefined ? fromText(call.detail) : fromInput(call.input);
	return result([], undefined);
}

function result(hosts: Destination[], unknown: string | undefined): DestinationScan {
	return {
		hosts: [...new Map(hosts.map((h) => [h.ascii, h])).values()],
		unknown: unknown !== undefined,
		unknownReason: unknown === undefined ? undefined : unknownTarget(unknown),
	};
}

/** Every full URL in a tool's text. */
function fromText(text: string): DestinationScan {
	const scan = new InputScan();
	scan.text(text);
	return result(scan.hosts, scan.unknown);
}

/** The hosts a tool's arguments name: full URLs anywhere, and bare hosts under a key that asks for one. */
function fromInput(input: unknown): DestinationScan {
	const scan = new InputScan();
	scan.value(input, undefined, 0);
	return result(scan.hosts, scan.unknown);
}

/** Keys whose value is an address whatever it looks like. */
const ADDRESS_KEY = /^(?:url|uri|href|host|hostname|webpage|website)$/;
/** Keys that often hold an address, but also plain words: read only when the value looks like a host. */
const MAYBE_ADDRESS_KEY =
	/^(?:link|domain|endpoint|server|address|addr|origin|site|proxy|base|target|remote|registry|destination|dest|page|webhook|callback|ip|gateway|broker|upstream|location)$/;
/** File names whose ending is also a top-level domain. */
const FILE_NAME =
	/^[^:/?#]+\.(?:md|py|sh|rs|js|ts|json|html?|txt|css|ya?ml|toml|lock|zip|mov|pl|cc|so|app|java)$/i;

/** The last word of a key: `serverAddress`, `base_url` and `image-urls` end in address, url and url. */
function keyWord(key: string): string {
	const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/);
	const spelled = words
		.filter((w) => w !== "")
		.slice(-2)
		.join("")
		.toLowerCase();
	if (spelled === "hostname") return "hostname";
	if (spelled === "domainname") return "domain";
	const last = (words.filter((w) => w !== "").pop() ?? "")
		.toLowerCase()
		.replace(/^(?:base|api|server|web|page|image|file|source|target)(?=ur[li]$)/, "");
	return last.length > 3 && /[^s]s$/.test(last) && last !== "address" ? last.slice(0, -1) : last;
}

class InputScan {
	readonly hosts: Destination[] = [];
	unknown: string | undefined;
	private nodes = 0;

	value(v: unknown, key: string | undefined, depth: number): void {
		if (depth > 50 || this.nodes++ > 50_000) {
			this.unknown ??= "the tool's input is too large to read";
			return;
		}
		if (typeof v === "string") {
			// Some adapters pass a tool's arguments along as a string of JSON.
			const inner = /^\s*[[{]/.test(v) ? parsed(v) : undefined;
			if (inner !== undefined) this.value(inner, key, depth + 1);
			else if (key === undefined || !this.address(v, key)) this.text(v);
		} else if (Array.isArray(v)) {
			for (const x of v) this.value(x, key, depth + 1);
		} else if (v && typeof v === "object") {
			const entries = Object.entries(v);
			// `{name: "url", value: "example.com"}`.
			const label = entries.find(([k, x]) => /^(?:name|key|field)$/i.test(k) && typeof x === "string")?.[1];
			for (const [k, x] of entries) {
				this.text(k);
				this.value(x, /^value$/i.test(k) && typeof label === "string" ? label : k, depth + 1);
			}
		}
	}

	/** Read a value under an address-like key. False when it should be read as plain text. */
	private address(v: string, key: string): boolean {
		const word = keyWord(key);
		const strict = ADDRESS_KEY.test(word);
		if (!strict && !MAYBE_ADDRESS_KEY.test(word)) return false;
		const t = v.trim();
		// Prose, a postal address, a path or an anchor.
		if (t === "" || /\s/.test(t) || /^(?:[#?]|\.{0,2}\/(?!\/)|~)/.test(t)) return false;
		if (/^(?:file|data|mailto|tel|about|blob|javascript|urn):/i.test(t)) return false;
		if (!strict) {
			const host = /^(?:(?:[a-z][a-z0-9+.-]*:)?\/\/)?(?:[^@/?#]*@)?([^/?#]*)/i.exec(t)?.[1] ?? "";
			const looks =
				/\.[^.]/.test(host.split(":", 1)[0]) ||
				/^[^:]+:\d+$|^localhost$|^\[/i.test(host) ||
				(host.match(/:/g)?.length ?? 0) > 1 ||
				t.includes("://");
			if (!looks || FILE_NAME.test(t) || (t.includes("@") && !t.includes("/"))) return false;
		}
		const r = readHost(t);
		if (r.kind === "host") this.hosts.push(r.host);
		else if (r.kind === "ambiguous") this.unknown ??= `the "${key}" of this call can't be read: ${r.reason}`;
		else this.unknown ??= `the "${key}" of this call is not a host or URL that can be read`;
		return true;
	}

	/** Full URLs in text. */
	text(text: string): void {
		for (const m of text.matchAll(URL_IN_TEXT)) {
			const r = readHost(trimEnd(m[0], AFTER_URL));
			if (r.kind === "host") this.hosts.push(r.host);
			// `https://${HOST}/x` in prose or code is a template, not an address.
			else if (r.kind === "ambiguous" && !/^[^:]*:\/\/[^/?#]*[${}*]/.test(m[0])) {
				this.unknown ??= `the host of a URL can't be read: ${r.reason}`;
			}
		}
	}
}

function parsed(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** Where a call's paths resolve. */
export interface TrustFileContext {
	home: string;
	cwd?: string;
	/** Paths the script scan saw written, scripts included. */
	written?: readonly string[];
}

/**
 * Files that decide where a later command connects or what it runs: `/etc/hosts`, the ssh config
 *, and git, npm, pip and direnv settings and git hooks. An edit gets its own
 * prompt and never grows the trusted set. Returns the ones a call writes.
 */
export function trustFileTargets(call: NormalizedCall, at: string | TrustFileContext): string[] {
	const context: TrustFileContext = typeof at === "string" ? { home: at } : at;
	const { home } = context;
	const cwd = context.cwd ?? "/";
	if (call.kind === "write" || call.kind === "edit") {
		if (!call.filePath) return [];
		const path = call.filePath.trim().replace(/^~(?=\/|$)/, home);
		return isTrustFile(joinPath(cwd, path), home) ? [call.filePath] : [];
	}
	if (call.kind !== "bash" || !call.command) return [];
	let written = context.written;
	if (!written) {
		const engine = new Engine({ cwd, home, readFile: () => undefined });
		engine.run(call.command);
		written = [...engine.written];
	}
	const out = new Map<string, string>();
	for (const p of written) if (isTrustFile(p, home)) out.set(p, p);
	// Show the path as it was typed when the command names it outright.
	for (const typed of [...extractRedirectTargets(call.command), ...extractArgTargets(call.command)]) {
		const abs = joinPath(cwd, typed.trim().replace(/^~(?=\/|$)/, home)).toLowerCase();
		if (isTrustFile(abs, home)) out.set(abs, typed);
	}
	return [...new Set(out.values())];
}

/** Settings files by name, wherever they are: tools look for them in the project and the home. */
const TRUST_NAMES =
	/\/(?:\.npmrc|\.yarnrc|\.yarnrc\.yml|\.pnpmfile\.cjs|bunfig\.toml|\.pypirc|pip\.conf|\.netrc|\.curlrc|\.wgetrc|\.gemrc|\.condarc|\.gitmodules|\.gitconfig|\.envrc)$/;
const TRUST_PATHS =
	/\/(?:\.git\/(?:config|config\.worktree|hooks(?:\/[^/]+)?)|\.husky\/[^/]+|\.cargo\/config(?:\.toml)?|\.docker\/config\.json|\.kube\/config)$/;

function isTrustFile(path: string, home: string): boolean {
	const p = path.toLowerCase().replace(/^\/private(?=\/etc\/)/, "");
	const h = home.toLowerCase();
	if (p === "/etc/hosts" || p === "/etc/resolv.conf" || p.startsWith("/etc/ssh/ssh_config")) return true;
	if (p === `${h}/.ssh/config` || p.startsWith(`${h}/.ssh/config.d/`) || p === `${h}/.config/git/config`)
		return true;
	return (
		TRUST_NAMES.test(p) || TRUST_PATHS.test(p) || (p.endsWith("/config") && p.includes("/.git/modules/"))
	);
}
