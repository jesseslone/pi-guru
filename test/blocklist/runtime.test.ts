import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlocklistRuntime } from "../../src/blocklist/runtime.ts";
import { defaultBlocklistConfig } from "../../src/config.ts";
import { normalizeHost } from "../../src/sites/normalize.ts";

const cfg = {
	...defaultBlocklistConfig(),
	feeds: [{ name: "t", url: "https://feeds.test/t.txt", format: "domains" as const }],
};
const h = (s: string) => normalizeHost(s) ?? (undefined as never);

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-guru-rt-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("BlocklistRuntime", () => {
	it("refreshes a stale cache once in the background and swaps in the new set", async () => {
		const fetch = vi.fn(async () => new Response("bad.example\n", { status: 200 }));
		const rt = new BlocklistRuntime({ dir, fetch, now: () => 1 });
		expect(rt.set(cfg).lookup(h("bad.example"))).toBeUndefined();
		const warn = vi.fn();
		const a = rt.maybeRefresh(cfg, warn);
		const b = rt.maybeRefresh(cfg, warn);
		await Promise.all([a, b]);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(rt.set(cfg).lookup(h("bad.example"))?.feed).toBe("t");
		expect(warn).not.toHaveBeenCalled();
		await rt.maybeRefresh(cfg, warn);
		expect(fetch).toHaveBeenCalledTimes(1); // fresh now
	});

	it("passes refresh warnings to the callback and keeps working", async () => {
		const fetch = vi.fn(async () => new Response("", { status: 500 }));
		const rt = new BlocklistRuntime({ dir, fetch, now: () => 1 });
		const warn = vi.fn();
		await rt.maybeRefresh(cfg, warn);
		expect(warn).toHaveBeenCalledWith(expect.stringMatching(/HTTP 500/));
		expect(rt.set(cfg).size).toBe(0);
	});

	it("does nothing when the blocklist is disabled", async () => {
		const fetch = vi.fn();
		const rt = new BlocklistRuntime({ dir, fetch, now: () => 1 });
		await rt.maybeRefresh({ ...cfg, enabled: false }, vi.fn());
		expect(fetch).not.toHaveBeenCalled();
	});
});
