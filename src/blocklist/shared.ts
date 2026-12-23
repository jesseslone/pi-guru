/**
 * Hosts many unrelated people publish on. One malicious file on GitHub or Google Docs
 * must not block everyone's, so a feed line naming such a host is handled apart:
 *
 *   - **shared hosts** — the same host name serves everyone (`github.com`, `docs.google.com`): a
 *     feed line for it, or for its own infrastructure below it, is ignored.
 *   - **tenant suffixes** — each tenant has its own name below it (`x.glitch.me`): the suffix itself
 *     matches only exactly, and a listed tenant matches as usual.
 */

import { PLATFORM_DOMAINS, registrableDomain } from "../sites/domain.ts";

/** Shared hosts, with everything below them. */
const SHARED_TREES: ReadonlySet<string> = new Set([
	"github.com",
	"githubusercontent.com",
	"gitlab.com",
	"bitbucket.org",
	"codeberg.org",
	"sourceforge.net",
	"huggingface.co",
	"dropbox.com",
	"dropboxusercontent.com",
	"discord.com",
	"discordapp.com",
	"discordapp.net",
	"archive.org",
	"mediafire.com",
	"onedrive.com",
	"onedrive.live.com",
	"1drv.ms",
	"telegram.org",
	"t.me",
	"telegra.ph",
]);

/** Shared hosts matched by name only; tenants may live below or beside them. */
const SHARED_EXACT = new Set([
	"drive.google.com",
	"docs.google.com",
	"sites.google.com",
	"forms.gle",
	"drive.usercontent.google.com",
	"storage.googleapis.com",
	"firebasestorage.googleapis.com",
	"www.googleapis.com",
	"googleapis.com",
	"lh3.googleusercontent.com",
	"sharepoint.com",
]);

/** Free hosting where each tenant gets a name, beyond {@link PLATFORM_DOMAINS}. */
const TENANT_SUFFIXES = new Set([
	...PLATFORM_DOMAINS,
	"000webhostapp.com",
	"blogspot.com",
	"wordpress.com",
	"weebly.com",
	"wixsite.com",
	"r2.dev",
	"replit.app",
	"replit.dev",
	"surge.sh",
	"storage.googleapis.com",
	"googleapis.com",
	"loca.lt",
	"no-ip.org",
	"ddns.net",
	"sharepoint.com",
]);

/** A host whose content comes from everyone: a feed line for it is ignored. */
export function isSharedHost(host: string): boolean {
	if (SHARED_EXACT.has(host)) return true;
	// The path-style S3 endpoint (`s3.amazonaws.com`, `s3.us-east-1.amazonaws.com`), not a bucket's host.
	if (host.startsWith("s3") && /^s3[.-](?:[a-z0-9-]+\.)?amazonaws\.com$/.test(host)) return true;
	// Walk the parents instead of the list: this runs once per feed line, hundreds of thousands of times.
	for (let at = 0; at >= 0; ) {
		if (SHARED_TREES.has(at === 0 ? host : host.slice(at))) return true;
		const dot = host.indexOf(".", at);
		at = dot === -1 ? -1 : dot + 1;
	}
	return false;
}

/** An entry that may only match itself: a platform tenants live under, or a bare public suffix. */
export function isTenantSuffix(entry: string): boolean {
	return TENANT_SUFFIXES.has(entry) || registrableDomain(entry) === undefined;
}
