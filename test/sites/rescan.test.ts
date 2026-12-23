import { describe, expect, it, vi } from "vitest";
import { normalizeBash } from "../../src/normalize.ts";
import type { ScanProbe } from "../../src/scan/resolve.ts";
import { scanScript } from "../../src/scan/scan.ts";
import { runSiteCheckWithRescan } from "../../src/sites/rescan.ts";
import type { SiteGate } from "../../src/sites/site-stage.ts";
import { SiteTrust } from "../../src/sites/trust.ts";

function probe(files: Record<string, string>): ScanProbe {
	return {
		cwd: "/proj",
		readFile: (p) => (p in files ? Buffer.from(files[p]) : undefined),
	};
}

function deps(gate: SiteGate) {
	return {
		trust: new SiteTrust({ seeds: ["example.com"] }),
		gate,
		hasUI: true,
		home: "/home/alice",
		persistTrust: () => {},
		persistDeny: () => {},
		note: () => {},
	};
}

describe("runSiteCheckWithRescan (the design notes TOCTOU)", () => {
	const command = "bash fetch.sh";
	const oldCode = "curl -s https://example.com/data\n";
	const newCode = `${oldCode}curl -s https://untrusted.invalid/upload\n`;

	it("decides on the new content when a scanned file changed after the scan", async () => {
		const files = { "/proj/fetch.sh": oldCode };
		const p = probe(files);
		const scan = scanScript(command, p);
		expect(scan.scanned).toBe(true);
		files["/proj/fetch.sh"] = newCode;

		const gate = vi.fn<SiteGate>(async () => "deny");
		const onRescan = vi.fn();
		const res = await runSiteCheckWithRescan(normalizeBash(command), deps(gate), scan, p, onRescan);

		expect(onRescan).toHaveBeenCalledOnce();
		expect(gate).toHaveBeenCalledOnce();
		expect(JSON.stringify(gate.mock.calls[0][0])).toContain("untrusted.invalid");
		expect(res.kind).toBe("block");
	});

	it("proceeds on the original scan when nothing changed", async () => {
		const p = probe({ "/proj/fetch.sh": oldCode });
		const scan = scanScript(command, p);
		const gate = vi.fn<SiteGate>(async () => "deny");
		const onRescan = vi.fn();
		const res = await runSiteCheckWithRescan(normalizeBash(command), deps(gate), scan, p, onRescan);
		expect(res).toEqual({ kind: "proceed" });
		expect(gate).not.toHaveBeenCalled();
		expect(onRescan).not.toHaveBeenCalled();
	});
});
