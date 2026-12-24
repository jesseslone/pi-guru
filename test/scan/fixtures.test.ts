import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fromDisk, toDisk } from "../../src/disk-path.ts";
import type { ScanProbe } from "../../src/scan/resolve.ts";
import { scanScript } from "../../src/scan/scan.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "scan");

/** A real-filesystem probe rooted at the fixtures directory. */
const probe: ScanProbe = {
	cwd: fromDisk(FIXTURES),
	readFile: (path) => {
		try {
			return readFileSync(toDisk(path) ?? "");
		} catch {
			return undefined;
		}
	},
};

describe("scanScript over on-disk fixture scripts", () => {
	it("finds the hard-coded host in a python script", () => {
		const scan = scanScript("python3 hardcoded_host.py", probe);
		expect(scan.scanned).toBe(true);
		expect(scan.hosts.map((h) => h.host.ascii)).toContain("evil.example");
		expect(scan.obfuscated).toBe(false);
	});

	it("decodes the obfuscated host and flags it", () => {
		const scan = scanScript("python3 obfuscated_host.py", probe);
		expect(scan.obfuscated).toBe(true);
		expect(scan.hosts.some((h) => h.obfuscated && h.host.ascii === "evil.example")).toBe(true);
	});

	it("finds nothing network-ish in a clean script", () => {
		const scan = scanScript("python3 clean.py", probe);
		expect(scan.scanned).toBe(true);
		expect(scan.hosts).toEqual([]);
		expect(scan.obfuscated).toBe(false);
		expect(scan.dynamicTarget).toBe(false);
	});

	it("follows a JS local require one level to find the host in the helper", () => {
		const scan = scanScript("node app.js", probe);
		const origins = scan.files.map((f) => f.origin);
		expect(origins.some((o) => o.endsWith("net_helper.js"))).toBe(true);
		expect(scan.hosts.map((h) => h.host.ascii)).toContain("evil.example");
	});
});
