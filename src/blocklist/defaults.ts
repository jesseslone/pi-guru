/**
 * Default blocklist settings. Feed URLs and formats were checked against each project's
 * own download page on 2026-12-22; see docs/research/slice-26-notes.md.
 */

import type { FeedSpec } from "./cache.ts";

export const DEFAULT_FEEDS: readonly FeedSpec[] = [
	{
		// Phishing domains, aggregated from PhishTank, OpenPhish, CERT.PL and others. One host per line.
		name: "phishing-army",
		url: "https://phishing.army/download/phishing-army-domains.txt",
		format: "domains",
	},
	{
		// HaGeZi Threat Intelligence Feeds, medium: malware, phishing, scam, C2 domains. Each line covers
		// the domain and its subdomains. The full list (wildcard/tif-onlydomains.txt) is ~2x the memory.
		name: "hagezi-tif",
		url: "https://cdn.jsdelivr.net/gh/hagezi/dns-blocklists@latest/wildcard/tif.medium-onlydomains.txt",
		format: "domains",
	},
	{
		// abuse.ch URLhaus malware URLs. Its downloads need a free Auth-Key; the feed is skipped until
		// URLHAUS_AUTH_KEY is set in pi's environment.
		name: "urlhaus",
		url: "https://urlhaus-api.abuse.ch/v2/files/exports/{URLHAUS_AUTH_KEY}/recent.csv",
		format: "urls",
	},
];

export const DEFAULT_REFRESH_HOURS = 24;
