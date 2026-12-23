/** Site entries in the configuration: a person may write a site as they would find it. */

import { registrableDomain } from "./domain.ts";
import { normalizeHost, parseIp4 } from "./normalize.ts";

/**
 * The pattern `trust.ts` matches for one entry: a host, `*.domain`, an address or an IPv4 range. A URL, a
 * port, a trailing slash, capitals and names in other scripts are all fine. Undefined when it names no site.
 * An entry for one page of a site denies the whole site, but does not trust it.
 */
export function siteEntry(raw: string, use: "trusted" | "denied"): string | undefined {
	const s = raw.trim().toLowerCase();
	const range = /^([\d.]+)\/(\d{1,2})$/.exec(s);
	if (range) return parseIp4(range[1]) && Number(range[2]) <= 32 ? s : undefined;
	const [, scheme = "", wildcard = "", rest] = /^([a-z][a-z0-9+.-]*:\/\/|\/\/)?(\*?\.)?(.*)$/s.exec(s) ?? [];
	if (/[*\s,]/.test(rest)) return undefined;
	if (use === "trusted" && /[/?#]./.test(rest)) return undefined;
	const host = normalizeHost(scheme && scheme !== "//" ? scheme + rest : rest);
	if (!host) return undefined;
	if (wildcard === "") return host.ascii;
	if (host.kind !== "dns") return undefined;
	// `*.com` is no site. To deny a whole ending is a choice somebody can make.
	return use === "trusted" && !registrableDomain(host.ascii) ? undefined : `*.${host.ascii}`;
}
