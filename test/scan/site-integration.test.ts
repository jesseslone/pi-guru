import { describe, expect, it, vi } from "vitest";
import { normalizeBash } from "../../src/normalize.ts";
import type { ScanProbe } from "../../src/scan/resolve.ts";
import { scanScript } from "../../src/scan/scan.ts";
import {
	runSiteCheck,
	type SiteCheckDeps,
	type SiteGate,
	type SiteGateChoice,
} from "../../src/sites/site-stage.ts";
import { LOOPBACK_SEEDS, SiteTrust } from "../../src/sites/trust.ts";

const HOME = "/home/alice";

function fakeProbe(files: Record<string, string>, cwd = "/repo"): ScanProbe {
	return {
		cwd,
		readFile: (path) => (files[path] === undefined ? undefined : Buffer.from(files[path], "utf8")),
	};
}

function deps(
	over: Partial<SiteCheckDeps> & {
		choice?: SiteGateChoice | SiteGateChoice[];
		files?: Record<string, string>;
	} = {},
) {
	const notes: [string, string][] = [];
	const trusted: string[] = [];
	const denied: string[] = [];
	const choices = over.choice === undefined ? [] : Array.isArray(over.choice) ? over.choice : [over.choice];
	let i = 0;
	const gate = vi.fn<SiteGate>(async () => choices[Math.min(i++, choices.length - 1)] ?? "deny");
	const probe = fakeProbe(over.files ?? {});
	return {
		trust: over.trust ?? new SiteTrust({ seeds: LOOPBACK_SEEDS }),
		gate,
		hasUI: over.hasUI ?? true,
		home: HOME,
		persistTrust: over.persistTrust ?? ((p) => trusted.push(p)),
		persistDeny: over.persistDeny ?? ((p) => denied.push(p)),
		note: over.note ?? ((outcome, detail) => notes.push([outcome, detail])),
		scan: over.scan ?? ((call) => scanScript(call.command ?? "", probe)),
		notes,
		trusted,
		denied,
		gateCalls: () => gate.mock.calls,
	};
}

describe("site stage — script scan replaces the blanket opaque rule", () => {
	it("a scanned script with only trusted hosts does not prompt", async () => {
		const trust = new SiteTrust({ seeds: ["ok.example"] });
		const d = deps({ trust, files: { "/repo/x.py": 'requests.get("https://ok.example")\n' } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res).toEqual({ kind: "proceed" });
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("a scanned script that names no host does not prompt", async () => {
		const d = deps({ files: { "/repo/x.py": "print('hello world')\n" } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res).toEqual({ kind: "proceed" });
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("prompts for an untrusted scanned host, naming the host and showing the snippet", async () => {
		const d = deps({ choice: "deny", files: { "/repo/x.py": 'requests.get("https://evil.example/a")\n' } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).toHaveBeenCalledTimes(1);
		const req = d.gate.mock.calls[0][0];
		expect(req.host?.ascii).toBe("evil.example");
		expect(req.snippet).toContain("x.py:1");
		expect(req.snippet).toContain("requests.get");
	});
});

describe("site stage — Python urlopen ", () => {
	const URLOPEN = (host: string) =>
		`import urllib.request\nwith urllib.request.urlopen("https://${host}/ping") as r:\n    print(r.read())\n`;

	it("a trusted-host urlopen script proceeds without a prompt", async () => {
		const trust = new SiteTrust({ seeds: ["example.com"] });
		const d = deps({ trust, files: { "/repo/x.py": URLOPEN("example.com") } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res).toEqual({ kind: "proceed" });
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("an untrusted-host urlopen script still prompts for that host", async () => {
		const d = deps({ choice: "deny", files: { "/repo/x.py": URLOPEN("evil.example") } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res.kind).toBe("block");
		expect(d.gate.mock.calls[0][0].host?.ascii).toBe("evil.example");
	});

	it("urlopen of a runtime-built URL still reads as unknown", async () => {
		const trust = new SiteTrust({ seeds: ["example.com"] });
		const d = deps({
			trust,
			choice: "deny",
			files: { "/repo/x.py": "from urllib.request import urlopen\nurlopen(build_url())\n" },
		});
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res.kind).toBe("block");
		expect(d.gate.mock.calls[0][0].unknownReason).toMatch(/network target unknown/);
	});
});

describe("site stage — obfuscation always asks", () => {
	it("asks even under stop-asking and warns it is obfuscated", async () => {
		const trust = new SiteTrust({ seeds: LOOPBACK_SEEDS });
		trust.setStopAsking(true);
		const b64 = "aHR0cDovL2V2aWwuZXhhbXBsZS94"; // base64 of http://evil.example/x
		const d = deps({ trust, choice: "deny", files: { "/repo/x.py": `u = b64decode("${b64}")\n` } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).toHaveBeenCalledTimes(1);
		expect(d.gate.mock.calls[0][0].obfuscated).toBe(true);
	});

	it("denies an obfuscated target unattended with no prompt", async () => {
		const b64 = "aHR0cDovL2V2aWwuZXhhbXBsZS94";
		const d = deps({ hasUI: false, files: { "/repo/x.py": `u = b64decode("${b64}")\n` } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("allowing the obfuscation gate proceeds", async () => {
		const b64 = "aHR0cDovL2V2aWwuZXhhbXBsZS94";
		const d = deps({ choice: "allow-once", files: { "/repo/x.py": `u = b64decode("${b64}")\n` } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res).toEqual({ kind: "proceed" });
	});
});

describe("site stage — dynamic target falls back to network-target-unknown", () => {
	it("prompts as an unreadable target when the host is built at runtime", async () => {
		const d = deps({ choice: "deny", files: { "/repo/x.py": "import requests\nrequests.get(url)\n" } });
		const res = await runSiteCheck(normalizeBash("python3 x.py"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).toHaveBeenCalledTimes(1);
		expect(d.gate.mock.calls[0][0].unknownReason).toMatch(/network target unknown/);
	});
});
