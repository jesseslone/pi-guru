import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BlocklistSet, parseFeed } from "../../src/blocklist/feeds.ts";
import { normalizeHost } from "../../src/sites/normalize.ts";

const FIX = join(import.meta.dirname, "..", "fixtures", "blocklist");
const fixture = (name: string) => readFileSync(join(FIX, name), "utf8");
const host = (s: string) => {
	const d = normalizeHost(s);
	if (!d) throw new Error(s);
	return d;
};

describe("parseFeed — domains format", () => {
	it("reads the Phishing Army sample: skips the comment header, keeps hostnames", () => {
		const hosts = parseFeed(fixture("phishing-army-domains.sample.txt"), "domains");
		expect(hosts).toContain("amiprotected.it");
		expect(hosts).toContain("www.amiprotected.it");
		expect(hosts.some((h) => h.startsWith("#"))).toBe(false);
		expect(hosts.length).toBe(13);
	});

	it("reads the HaGeZi TIF sample", () => {
		const hosts = parseFeed(fixture("hagezi-tif-medium.sample.txt"), "domains");
		expect(hosts).toContain("bet365-online.com.br");
		expect(hosts.length).toBe(13);
	});

	it("accepts hosts-file and adblock lines and lowercases", () => {
		const text =
			"0.0.0.0 Bad.Example\n127.0.0.1 worse.example # note\n||ad.example^\n*.wild.example\n\n! comment\n";
		expect(parseFeed(text, "domains")).toEqual([
			"bad.example",
			"worse.example",
			"ad.example",
			"wild.example",
		]);
	});
});

describe("parseFeed — urls format", () => {
	it("takes the host of the first URL on each line, including a CSV line; drops ports", () => {
		expect(parseFeed(fixture("urls.sample.txt"), "urls")).toEqual([
			"malware-drop.invalid",
			"evil-cdn.test",
			"198.51.100.7",
		]);
	});
});

describe("BlocklistSet.lookup", () => {
	const set = new BlocklistSet();
	set.add("phishing-army", ["phish.example.com", "198.51.100.7"]);
	set.add("hagezi-tif", ["malware.test"]);

	it("matches an exact host and names the feed", () => {
		expect(set.lookup(host("phish.example.com"))).toEqual({
			feed: "phishing-army",
			entry: "phish.example.com",
		});
	});

	it("matches names below a listed host, never the parent", () => {
		expect(set.lookup(host("https://a.b.malware.test/x"))?.feed).toBe("hagezi-tif");
		expect(set.lookup(host("example.com"))).toBeUndefined();
	});

	it("matches a raw IP exactly", () => {
		expect(set.lookup(host("http://198.51.100.7:8080/"))?.feed).toBe("phishing-army");
		expect(set.lookup(host("198.51.100.8"))).toBeUndefined();
	});

	it("counts entries per feed", () => {
		expect(set.counts()).toEqual({ "phishing-army": 2, "hagezi-tif": 1 });
	});
});

describe("shared platforms and bare suffixes (review item 11)", () => {
	it("a URL feed matches the exact host only", () => {
		const s = new BlocklistSet();
		s.add("urlhaus", ["files.example.com"], "urls");
		expect(s.lookup(host("files.example.com"))?.feed).toBe("urlhaus");
		expect(s.lookup(host("a.files.example.com"))).toBeUndefined();
	});

	it.each([
		"github.com",
		"raw.githubusercontent.com",
		"www.dropbox.com",
		"dl.dropboxusercontent.com",
		"drive.google.com",
		"docs.google.com",
		"storage.googleapis.com",
		"cdn.discordapp.com",
		"archive.org",
		"ia800100.us.archive.org",
		"download2390.mediafire.com",
		"onedrive.live.com",
		"sharepoint.com",
		"api.telegram.org",
		"s3.amazonaws.com",
	])("one bad file on %s does not block the platform, from either kind of feed", (h) => {
		const s = new BlocklistSet();
		s.add("urlhaus", [h], "urls");
		s.add("domains", [h], "domains");
		expect(s.lookup(host(h))).toBeUndefined();
	});

	it("a tenant's own host on a platform is still blocked", () => {
		const s = new BlocklistSet();
		s.add("urlhaus", ["evil.github.io", "evil-bucket.s3.amazonaws.com"], "urls");
		expect(s.lookup(host("evil.github.io"))).toBeDefined();
		expect(s.lookup(host("evil-bucket.s3.amazonaws.com"))).toBeDefined();
	});

	it("a listed platform or public suffix matches exactly, never its tenants", () => {
		const s = new BlocklistSet();
		s.add("hagezi-tif", ["glitch.me", "repl.co", "co.cc", "000webhostapp.com", "bad.example"], "domains");
		expect(s.lookup(host("glitch.me"))).toBeDefined();
		for (const h of ["mine.glitch.me", "a.repl.co", "shop.co.cc", "site.000webhostapp.com"])
			expect([h, s.lookup(host(h))]).toEqual([h, undefined]);
		expect(s.lookup(host("a.bad.example"))).toBeDefined();
	});
});
