/** Adversarial-review finding H4 and M1, M2, M3, M5: a bad download must never weaken the blocklist. */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlocklistCache, type FeedSpec } from "../../src/blocklist/cache.ts";
import { BlocklistSet } from "../../src/blocklist/feeds.ts";
import { BlocklistRuntime } from "../../src/blocklist/runtime.ts";
import { defaultBlocklistConfig } from "../../src/config.ts";
import { normalizeHost } from "../../src/sites/normalize.ts";

const h = (s: string) => normalizeHost(s) ?? (undefined as never);
const HOUR = 3600_000;
const FEED: FeedSpec = { name: "f", url: "https://feeds.test/{KEY}/x", format: "domains" };
const KEY = "s3cret/k+y";
const list = (n: number) => Array.from({ length: n }, (_, i) => `bad${i}.test`).join("\n");

let dir: string;
let now: number;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-guru-feed-"));
	now = 1e12;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cacheOf = (respond: () => Response | Promise<Response>) =>
	new BlocklistCache([FEED], { dir, fetch: async () => respond(), now: () => now, env: { KEY } });
const seeded = async (n = 100) => {
	await cacheOf(() => new Response(list(n))).refresh();
};
const listed = (host: string) =>
	cacheOf(() => new Response(""))
		.load()
		.lookup(h(host)) !== undefined;

describe("H4 — a download that is not a list keeps the last copy", () => {
	it.each([
		["empty", ""],
		["only comments", "# nothing here\n! nor here\n"],
		["a sign-in page", "<html>\n<body>Please sign in</body>\n</html>"],
		["a sign-in page that names hosts", `<!doctype html>\n<html>\n${list(300)}\n</html>`],
		["a page after a byte-order mark and a comment", `\uFEFF\n<!-- x -->\n${list(300)}`],
		["a JSON error", '{"error":"rate limited","docs":"docs.example.com"}'],
		["prose", `Service unavailable\nPlease try again later\n${"sorry about that\n".repeat(20)}ok.example`],
		["a sharply smaller list", list(20)],
	])("%s", async (_label, body) => {
		await seeded();
		now += 48 * HOUR;
		const res = await cacheOf(() => new Response(body)).refresh();
		expect(res.updated).toEqual([]);
		expect(res.warnings).toHaveLength(1);
		expect(listed("bad50.test")).toBe(true);
	});

	it("is refused on the first download too, so nothing is cached as a good copy", async () => {
		const c = cacheOf(() => new Response("<html></html>"));
		expect((await c.refresh()).updated).toEqual([]);
		expect(c.isStale(24)).toBe(true);
	});

	it("an ordinary change in size is accepted; a real shrink is accepted when a person says so", async () => {
		await seeded();
		expect((await cacheOf(() => new Response(list(70))).refresh()).updated).toEqual(["f"]);
		expect((await cacheOf(() => new Response(list(10))).refresh()).updated).toEqual([]);
		const c = cacheOf(() => new Response(list(10)));
		expect((await c.refresh({ acceptSmaller: true })).updated).toEqual(["f"]);
		expect((await cacheOf(() => new Response("")).refresh({ acceptSmaller: true })).updated).toEqual([]);
	});
});

describe("H4 — a damaged cache is stale", () => {
	it("when the host file is gone, was cut short, or claims to be from the future", async () => {
		await seeded();
		const c = cacheOf(() => new Response(""));
		expect(c.isStale(24)).toBe(false);
		writeFileSync(join(dir, "f.hosts"), "bad1.test\n");
		expect(c.isStale(24)).toBe(true);
		await seeded();
		rmSync(join(dir, "f.hosts"));
		expect(c.isStale(24)).toBe(true);
		writeFileSync(join(dir, "f.hosts"), "bad1.test\n");
		writeFileSync(join(dir, "f.json"), JSON.stringify({ fetchedAt: 9e15, count: 1 }));
		expect(c.isStale(24)).toBe(true);
	});
	it("and a damaged copy is not revalidated with a conditional request", async () => {
		const tagged = () => new Response(list(100), { headers: { etag: '"1"' } });
		await cacheOf(tagged).refresh();
		writeFileSync(join(dir, "f.hosts"), "bad1.test\n");
		const fetch = vi.fn(async (_u: string, _i?: RequestInit) => tagged());
		await new BlocklistCache([FEED], { dir, fetch, now: () => now, env: { KEY } }).refresh();
		expect(new Headers(fetch.mock.calls[0][1]?.headers).get("if-none-match")).toBeNull();
		expect(listed("bad50.test")).toBe(true);
	});
});

describe("M1 — an endless download is stopped, not buffered", () => {
	it("reads no more than the limit and cancels the stream", async () => {
		const MB = 1024 * 1024;
		let sent = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(c) {
				sent += MB;
				if (sent > 200 * MB) return c.close();
				c.enqueue(new Uint8Array(MB).fill(97));
			},
			cancel() {
				cancelled = true;
			},
		});
		const res = await cacheOf(() => new Response(body)).refresh();
		expect(res.warnings[0]).toMatch(/larger than/);
		expect(sent).toBeLessThanOrEqual(67 * MB);
		expect(cancelled).toBe(true);
	});
});

describe("M3 — no form of the key reaches a warning", () => {
	it.each([
		`fail https://feeds.test/${encodeURIComponent(KEY)}/x`,
		`fail https://feeds.test/${KEY}/x`,
		`redirected to https://cdn.test/${encodeURIComponent(KEY).toLowerCase()}`,
		`bad key ${Buffer.from(KEY).toString("base64")}`,
		`bad key ${[...KEY].reverse().join("")}`,
	])("%s", async (msg) => {
		const err = Object.assign(new Error(msg), {
			cause: Object.assign(new Error(msg), { code: "ENOTFOUND" }),
		});
		const res = await cacheOf(() => Promise.reject(err)).refresh();
		expect(res.warnings).toEqual(["blocklist feed f not refreshed: network error (ENOTFOUND)"]);
	});
});

describe("M2 — failures back off and warn once", () => {
	const cfg = { ...defaultBlocklistConfig(), feeds: [{ ...FEED, url: "https://feeds.test/x" }] };
	it("ten calls while offline are one attempt and one warning; retries get further apart", async () => {
		let up = false;
		const fetch = vi.fn(async () => {
			if (!up) throw new Error("offline");
			return new Response(list(30));
		});
		const rt = new BlocklistRuntime({ dir, fetch, now: () => now });
		const warn = vi.fn();
		for (let i = 0; i < 10; i++) await rt.maybeRefresh(cfg, warn);
		expect([fetch.mock.calls.length, warn.mock.calls.length]).toEqual([1, 1]);
		now += 6 * 60_000;
		for (let i = 0; i < 10; i++) await rt.maybeRefresh(cfg, warn);
		expect([fetch.mock.calls.length, warn.mock.calls.length]).toEqual([2, 1]);
		now += 6 * 60_000;
		await rt.maybeRefresh(cfg, warn);
		expect(fetch).toHaveBeenCalledTimes(2);
		up = true;
		now += 6 * 60_000;
		await rt.maybeRefresh(cfg, warn);
		expect(rt.set(cfg).lookup(h("bad1.test"))).toBeDefined();
	});
	it("one failing feed does not make the healthy one download again", async () => {
		const two = { ...cfg, feeds: [...cfg.feeds, { ...FEED, name: "g", url: "https://feeds.test/g" }] };
		const fetch = vi.fn(async (u: string) => {
			if (u.endsWith("/g")) throw new Error("offline");
			return new Response(list(30));
		});
		const rt = new BlocklistRuntime({ dir, fetch, now: () => now });
		await rt.maybeRefresh(two, () => {});
		now += 6 * 60_000;
		await rt.maybeRefresh(two, () => {});
		expect(fetch.mock.calls.map((c) => c[0].at(-1))).toEqual(["x", "g", "g"]);
	});
});

describe("M5 — a listed tenant of a shared platform is blocked", () => {
	it("SharePoint tenants have names of their own; the platform and other tenants stay reachable", () => {
		const s = new BlocklistSet();
		s.add("f", ["sharepoint.com", "evil-my.sharepoint.com"]);
		expect(s.lookup(h("evil-my.sharepoint.com"))).toBeDefined();
		expect(s.lookup(h("work.sharepoint.com"))).toBeUndefined();
		expect(s.lookup(h("sharepoint.com"))).toBeUndefined();
	});
});

it("leaves no temporary files behind", async () => {
	await seeded();
	expect(existsSync(join(dir, "f.hosts"))).toBe(true);
	expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});
