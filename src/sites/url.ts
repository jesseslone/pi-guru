/**
 * Reading a URL the way a browser's address bar does, shared by the browser stage and
 * the extension so a host is never read two different ways.
 *
 * `g00gle.com:8080/x` is a host with a port, not a URL with the scheme `g00gle.com`. Only `x://` or a
 * scheme known to be written without slashes counts as one; everything else is a bare host.
 */

import { type Destination, normalizeHost } from "./normalize.ts";

const COLON_SCHEME =
	/^(?:https?|ftp|file|about|data|javascript|vbscript|blob|filesystem|view-source|mailto|tel|wss?|chrome|chrome-extension|chrome-untrusted|devtools|edge|brave|moz-extension|resource):/i;

export interface ParsedTarget {
	/** Lowercase, without the colon. For `view-source:` and `blob:` wrappers, the inner URL's scheme. */
	scheme: string;
	/** Set when the URL was wrapped in `view-source:` or `blob:`. */
	wrapper?: string;
	/** The URL with its scheme made explicit. */
	href: string;
	/** Absent when the URL can't be parsed. */
	url?: URL;
	/** Absent when no host can be read. */
	dest?: Destination;
}

export function parseTarget(raw: string): ParsedTarget {
	// Browsers drop tabs and newlines anywhere in a URL, and control characters around it.
	const s = trimControls(raw.replace(/[\t\n\r]/g, ""));
	const wrapped = /^(view-source|blob|filesystem):(.*)$/i.exec(s);
	if (wrapped) return { ...parseTarget(wrapped[2]), wrapper: wrapped[1].toLowerCase() };
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || COLON_SCHEME.test(s);
	const href = hasScheme ? s : `https://${s.replace(/^\/\//, "")}`;
	const scheme = href.slice(0, href.indexOf(":")).toLowerCase();
	try {
		const url = new URL(href);
		const dest = url.hostname ? normalizeHost(url.hostname.replace(/\.$/, "")) : undefined;
		return { scheme, href, url, dest };
	} catch {
		return { scheme, href };
	}
}

/** Without spaces and control characters at either end. A pattern for the end would be slow on a long run. */
function trimControls(s: string): string {
	let [from, to] = [0, s.length];
	while (from < to && s.charCodeAt(from) <= 0x20) from++;
	while (to > from && s.charCodeAt(to - 1) <= 0x20) to--;
	return s.slice(from, to);
}

/** The host of a URL or bare `host[:port]/path`, or undefined. */
export function hostOfUrl(raw: string): Destination | undefined {
	return parseTarget(raw).dest;
}
