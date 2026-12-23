import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlocklistCache, type FeedSpec } from "../../src/blocklist/cache.ts";
import { normalizeHost } from "../../src/sites/normalize.ts";

const FIX = join(import.meta.dirname, "..", "fixtures", "blocklist");
const PA = readFileSync(join(FIX, "phishing-army-domains.sample.txt"), "utf8");
const HZ = readFileSync(join(FIX, "hagezi-tif-medium.sample.txt"), "utf8");

const FEEDS: FeedSpec[] = [
	{ name: "phishing-army", url: "https://feeds.test/pa.txt", format: "domains" },
	{ name: "hagezi-tif", url: "https://feeds.test/tif.txt", format: "domains" },
];
const DAY = 24 * 3600_000;
const h = (s: string) => normalizeHost(s) ?? (undefined as never);

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

function serving(bodies: Record<string, string>, headers: Record<string, string> = {}) {
	return vi.fn<FetchFn>(async (url) => {
		const body = bodies[url];
		if (body === undefined) return new Response("nope", { status: 404 });
		return new Response(body, { status: 200, headers });
	});
}

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-guru-bl-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("BlocklistCache", () => {
	it("refresh downloads each feed, caches hostnames, and load() serves lookups", async () => {
		const fetch = serving({ "https://feeds.test/pa.txt": PA, "https://feeds.test/tif.txt": HZ });
		const cache = new BlocklistCache(FEEDS, { dir, fetch, now: () => 1000 });
		const res = await cache.refresh();
		expect(res.warnings).toEqual([]);
		expect(res.updated.sort()).toEqual(["hagezi-tif", "phishing-army"]);
		const set = cache.load();
		expect(set.lookup(h("www.amiprotected.it"))?.feed).toBe("phishing-army");
		expect(set.lookup(h("bet365-online.com.br"))?.feed).toBe("hagezi-tif");
	});

	it("works offline from the last cache: a new instance loads without fetching", async () => {
		await new BlocklistCache(FEEDS, {
			dir,
			fetch: serving({ "https://feeds.test/pa.txt": PA }),
			now: () => 1,
		}).refresh();
		const fetch = vi.fn<FetchFn>(async () => {
			throw new Error("offline");
		});
		const cache = new BlocklistCache(FEEDS, { dir, fetch, now: () => 2 });
		expect(cache.load().lookup(h("amiprotected.it"))?.feed).toBe("phishing-army");
		expect(fetch).not.toHaveBeenCalled();
	});

	it("sends a conditional GET and keeps the cache on 304", async () => {
		const first = serving(
			{ "https://feeds.test/pa.txt": PA },
			{ etag: 'W/"abc"', "last-modified": "Tue, 22 Dec 2026 05:00:00 GMT" },
		);
		await new BlocklistCache([FEEDS[0]], { dir, fetch: first, now: () => 1 }).refresh();
		const second = vi.fn<FetchFn>(async () => new Response(null, { status: 304 }));
		const cache = new BlocklistCache([FEEDS[0]], { dir, fetch: second, now: () => 2 * DAY });
		const res = await cache.refresh();
		const headers = new Headers(second.mock.calls[0][1]?.headers);
		expect(headers.get("if-none-match")).toBe('W/"abc"');
		expect(headers.get("if-modified-since")).toBe("Tue, 22 Dec 2026 05:00:00 GMT");
		expect(res.warnings).toEqual([]);
		expect(cache.isStale(24)).toBe(false);
		expect(cache.load().lookup(h("amiprotected.it"))).toBeDefined();
	});

	it("a failed refresh warns and keeps the previous cache", async () => {
		await new BlocklistCache([FEEDS[0]], {
			dir,
			fetch: serving({ "https://feeds.test/pa.txt": PA }),
			now: () => 1,
		}).refresh();
		const cache = new BlocklistCache([FEEDS[0]], {
			dir,
			fetch: vi.fn<FetchFn>(async () => new Response("down", { status: 503 })),
			now: () => 2 * DAY,
		});
		const res = await cache.refresh();
		expect(res.warnings[0]).toMatch(/phishing-army.*503/);
		expect(cache.load().lookup(h("amiprotected.it"))).toBeDefined();
	});

	it("a network error warns, never throws", async () => {
		const cache = new BlocklistCache([FEEDS[0]], {
			dir,
			fetch: vi.fn<FetchFn>(async () => {
				throw new Error("ENOTFOUND");
			}),
			now: () => 1,
		});
		const res = await cache.refresh();
		expect(res.warnings[0]).toMatch(/ENOTFOUND/);
		expect(cache.load().size).toBe(0);
	});

	it("isStale is true with no cache and after the refresh interval", async () => {
		let now = 1;
		const cache = new BlocklistCache([FEEDS[0]], {
			dir,
			fetch: serving({ "https://feeds.test/pa.txt": PA }),
			now: () => now,
		});
		expect(cache.isStale(24)).toBe(true);
		await cache.refresh();
		now = 23 * 3600_000;
		expect(cache.isStale(24)).toBe(false);
		now = 25 * 3600_000;
		expect(cache.isStale(24)).toBe(true);
	});

	it("fills {VAR} from the environment, skips the feed when unset, and never echoes the key", async () => {
		const keyed: FeedSpec = {
			name: "urlhaus",
			url: "https://api.test/{URLHAUS_AUTH_KEY}/recent.csv",
			format: "urls",
		};
		const fetch = vi.fn<FetchFn>(async () => new Response("down", { status: 500 }));
		const unset = new BlocklistCache([keyed], { dir, fetch, now: () => 1, env: {} });
		expect((await unset.refresh()).skipped).toEqual(["urlhaus"]);
		expect(fetch).not.toHaveBeenCalled();
		const set = new BlocklistCache([keyed], {
			dir,
			fetch,
			now: () => 1,
			env: { URLHAUS_AUTH_KEY: "s3cretkey" },
		});
		const res = await set.refresh();
		expect(fetch.mock.calls[0][0]).toBe("https://api.test/s3cretkey/recent.csv");
		expect(res.warnings.join(" ")).not.toContain("s3cretkey");
	});

	it("skips a disabled feed", async () => {
		const fetch = serving({});
		const cache = new BlocklistCache([{ ...FEEDS[0], enabled: false }], { dir, fetch, now: () => 1 });
		await cache.refresh();
		expect(fetch).not.toHaveBeenCalled();
		expect(cache.isStale(24)).toBe(false);
	});

	it("a urls feed loaded from the cache keeps its exact-host matching", async () => {
		const feed: FeedSpec = { name: "u", url: "https://feeds.test/u.txt", format: "urls" };
		const fetch = serving({
			"https://feeds.test/u.txt": "https://bad.example/x\nhttps://github.com/a/b.exe\n",
		});
		const cache = new BlocklistCache([feed], { dir, fetch, now: () => 1 });
		await cache.refresh();
		expect(cache.load().lookup(h("bad.example"))).toBeDefined();
		expect(cache.load().lookup(h("sub.bad.example"))).toBeUndefined();
		expect(cache.load().lookup(h("github.com"))).toBeUndefined();
	});
});
