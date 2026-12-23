/**
 * Registrable-domain split for the "domain of the git origin" seed .
 *
 * A company that hosts its git at `git.acme.example` almost always serves its APIs, docs and
 * registries from the same registrable domain (`api.acme.example`). So a git remote seeds a
 * `*.<registrable domain>` wildcard — unless that domain is shared by unrelated people (a code
 * host, a hosting platform, a cloud), where only the exact remote host is trusted, as before.
 *
 * Shared hosting comes from an embedded copy of the Public Suffix List's private section
 * (`hosting-suffixes.ts`, #36). For registry suffixes there is a short list of multi-part ones, plus a
 * conservative rule for unlisted ones — when the second-to-last label is a generic second level
 * (`co`, `com`, `org`, `gov`, …) under a two-letter country code, the suffix is two labels. Erring
 * that way only ever makes the wildcard narrower, never wider. Reserved TLDs (`example`, `test`,
 * `invalid`, `localhost`, `local`, `internal`, `home.arpa`) are treated as suffixes like any TLD.
 */

import { HOSTING_SUFFIXES } from "./hosting-suffixes.ts";
import { isIp4, isIp6, normalizeHost } from "./normalize.ts";

/** Multi-part public suffixes seen often enough to list. */
const MULTI_PART_SUFFIXES = new Set([
	"home.arpa",
	"co.uk",
	"org.uk",
	"ac.uk",
	"gov.uk",
	"ltd.uk",
	"plc.uk",
	"me.uk",
	"net.uk",
	"com.au",
	"net.au",
	"org.au",
	"edu.au",
	"gov.au",
	"co.nz",
	"org.nz",
	"govt.nz",
	"co.jp",
	"ne.jp",
	"or.jp",
	"ac.jp",
	"go.jp",
	"co.kr",
	"or.kr",
	"com.br",
	"com.cn",
	"net.cn",
	"org.cn",
	"com.hk",
	"com.tw",
	"com.sg",
	"com.mx",
	"com.ar",
	"com.tr",
	"co.in",
	"net.in",
	"org.in",
	"co.za",
	"co.il",
	"com.pl",
	"co.id",
]);

/** Generic second levels: under a two-letter TLD they form part of the suffix. */
const GENERIC_SECOND_LEVEL = new Set([
	"ac",
	"co",
	"com",
	"edu",
	"go",
	"gob",
	"gov",
	"govt",
	"ltd",
	"mil",
	"ne",
	"net",
	"nic",
	"or",
	"org",
	"plc",
]);

/**
 * Domains shared by unrelated tenants — code hosts, static/app hosting, clouds, tunnels, the
 * tailnet suffix. A remote under one of these never widens past its exact host.
 */
export const PLATFORM_DOMAINS: readonly string[] = [
	// code hosts
	"github.com",
	"githubusercontent.com",
	"github.io",
	"gitlab.com",
	"gitlab.io",
	"bitbucket.org",
	"codeberg.org",
	"sr.ht",
	"gitea.com",
	"sourceforge.net",
	"huggingface.co",
	"azure.com",
	"visualstudio.com",
	// app / static hosting
	"pages.dev",
	"workers.dev",
	"vercel.app",
	"netlify.app",
	"herokuapp.com",
	"fly.dev",
	"onrender.com",
	"web.app",
	"firebaseapp.com",
	"appspot.com",
	"glitch.me",
	"repl.co",
	// clouds and CDNs
	"azurewebsites.net",
	"windows.net",
	"cloudfront.net",
	"amazonaws.com",
	"googleusercontent.com",
	"cloudflare.com",
	"digitaloceanspaces.com",
	// tunnels and dynamic DNS
	"ngrok.io",
	"ngrok-free.app",
	"trycloudflare.com",
	"duckdns.org",
	"ts.net",
	// shared hosting the suffix list leaves out, or lists only in part
	"surge.sh",
	"railway.app",
	"github.dev",
	"gitpod.io",
	"supabase.co",
	"loca.lt",
	"azurecontainerapps.io",
	"replit.app",
	"replit.dev",
	"wordpress.com",
	"weebly.com",
	"wixsite.com",
];

/** The registrable domain (suffix + one label) of an ASCII host, or undefined when it has none. */
export function registrableDomain(host: string): string | undefined {
	const h = host.trim().toLowerCase().replace(/\.$/, "");
	if (h === "" || isIp4(h) || isIp6(h)) return undefined;
	const labels = h.split(".");
	if (labels.some((l) => l === "")) return undefined;
	const suffixLen = suffixLength(labels);
	if (labels.length <= suffixLen) return undefined;
	return labels.slice(-(suffixLen + 1)).join(".");
}

function suffixLength(labels: string[]): number {
	if (labels.length < 2) return 1;
	const lastTwo = labels.slice(-2).join(".");
	if (MULTI_PART_SUFFIXES.has(lastTwo)) return 2;
	const tld = labels[labels.length - 1];
	const second = labels[labels.length - 2];
	// `ak.us`, `ca.us`: states sit directly under the country.
	if (tld === "us" && second.length === 2) return 2;
	if (tld.length === 2 && GENERIC_SECOND_LEVEL.has(second)) return 2;
	return 1;
}

const hostingNames = new Map<string, Set<string>>();

/** True when the host is, or sits under, a domain that unrelated people get names on. */
function isPlatform(host: string): boolean {
	if (PLATFORM_DOMAINS.some((p) => host === p || host.endsWith(`.${p}`))) return true;
	const dot = host.lastIndexOf(".");
	const tld = host.slice(dot + 1);
	if (dot === -1 || !Object.hasOwn(HOSTING_SUFFIXES, tld)) return false;
	let names = hostingNames.get(tld);
	if (!names) {
		names = new Set(HOSTING_SUFFIXES[tld].split(" "));
		hostingNames.set(tld, names);
	}
	for (let rest = host.slice(0, dot); ; rest = rest.slice(rest.indexOf(".") + 1)) {
		if (names.has(rest)) return true;
		if (!rest.includes(".")) return false;
	}
}

/**
 * The `*.domain` a git remote host widens to, or undefined when it must stay exact: an IP, a
 * single label, a bare public suffix, or a shared-hosting/platform domain.
 */
export function originDomainWildcard(raw: string): string | undefined {
	const dest = normalizeHost(raw);
	if (dest?.kind !== "dns") return undefined;
	if (isPlatform(dest.ascii)) return undefined;
	const reg = registrableDomain(dest.ascii);
	return reg ? `*.${reg}` : undefined;
}
