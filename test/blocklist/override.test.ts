import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { confirmOverride, logOverride } from "../../src/blocklist/override.ts";

const ctx = (typed: string | undefined) => ({ ui: { input: async () => typed } });

describe("confirmOverride — typed confirmation", () => {
	it("passes only when the person types the host exactly (case and spaces ignored)", async () => {
		expect(await confirmOverride(ctx(" Bad.Example "), "bad.example")).toBe(true);
		expect(await confirmOverride(ctx("yes"), "bad.example")).toBe(false);
		expect(await confirmOverride(ctx(undefined), "bad.example")).toBe(false);
	});
});

describe("logOverride", () => {
	it("appends one JSON line per event", () => {
		const path = join(mkdtempSync(join(tmpdir(), "pi-guru-ov-")), "sub", "overrides.log");
		logOverride(path, { event: "added", host: "bad.example", feed: "hagezi-tif", at: 1 });
		logOverride(path, { event: "used", host: "bad.example", feed: "hagezi-tif", at: 2 });
		const lines = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines).toEqual([
			{ event: "added", host: "bad.example", feed: "hagezi-tif", at: 1 },
			{ event: "used", host: "bad.example", feed: "hagezi-tif", at: 2 },
		]);
	});
});
