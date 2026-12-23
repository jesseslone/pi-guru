import { describe, expect, it } from "vitest";
import { normalizeHost } from "../../src/sites/normalize.ts";
import type { SiteGateRequest } from "../../src/sites/site-stage.ts";
import { siteGate } from "../../src/sites/site-ui.ts";

function values(req: SiteGateRequest): string[] {
	return siteGate(req).items.map((i) => i.value);
}

describe("siteGate items", () => {
	it("offers the full menu for a multi-label host, including the wildcard", () => {
		const req: SiteGateRequest = {
			toolName: "bash",
			detail: "curl https://api.example.com",
			host: normalizeHost("api.example.com"),
			wildcard: "*.example.com",
		};
		expect(values(req)).toEqual([
			"allow-once",
			"allow-session",
			"trust-host",
			"trust-wildcard",
			"deny",
			"deny-always",
			"stop-asking",
		]);
		expect(siteGate(req).title).toContain("api.example.com");
	});

	it("omits the wildcard choice when none is suggested", () => {
		const req: SiteGateRequest = { toolName: "bash", detail: "ssh box", host: normalizeHost("box") };
		expect(values(req)).not.toContain("trust-wildcard");
	});

	it("shows the Unicode alongside a punycode host in the title", () => {
		const req: SiteGateRequest = {
			toolName: "bash",
			detail: "curl https://xn--n3h.com",
			host: normalizeHost("xn--n3h.com"),
		};
		expect(siteGate(req).title).toContain("xn--n3h.com");
		expect(siteGate(req).title).toContain("\u2603.com");
	});

	it("gives a reduced menu for an unreadable target", () => {
		const req: SiteGateRequest = { toolName: "bash", detail: "curl $URL", unknownReason: "variable in URL" };
		expect(values(req)).toEqual(["allow-once", "deny"]);
		expect(siteGate(req).detail).toContain("variable in URL");
	});

	it("gives allow-once / deny only for a sensitive-file edit", () => {
		const req: SiteGateRequest = { toolName: "write", detail: "/etc/hosts", trustFileEdit: "/etc/hosts" };
		expect(values(req)).toEqual(["allow-once", "deny"]);
		expect(siteGate(req).title).toContain("/etc/hosts");
	});

	it("shows the scan snippet for a flagged host", () => {
		const req: SiteGateRequest = {
			toolName: "bash",
			detail: "python3 x.py",
			host: normalizeHost("evil.example"),
			snippet: "/repo/x.py:3 host evil.example\n   3 | requests.get('https://evil.example')",
		};
		expect(siteGate(req).detail).toContain("requests.get");
		expect(siteGate(req).detail).toContain("x.py:3");
	});

	it("warns and offers allow-once / deny only for an obfuscated target", () => {
		const req: SiteGateRequest = {
			toolName: "bash",
			detail: "python3 x.py",
			obfuscated: true,
			unknownReason: "an obfuscated network target",
			snippet: "/repo/x.py:1 host evil.example — decoded base64: aHR0...",
		};
		expect(values(req)).toEqual(["allow-once", "deny"]);
		expect(siteGate(req).title.toLowerCase()).toContain("obfuscat");
		expect(siteGate(req).detail).toContain("aHR0");
	});
});

describe("hidden characters in the site prompt", () => {
	it("writes them out in the host, the call, the file name and the snippet", () => {
		const host = { ascii: "xn--a.example", unicode: "a\u202e.example" } as never;
		const named = siteGate({ toolName: "bash", detail: "curl a\x1b[8m", host, snippet: "x\u200by" });
		expect(named.title).toContain("a\\u{202e}.example");
		expect(named.detail).toContain("curl a\\u{1b}[8m");
		expect(named.detail).toContain("x\\u{200b}y");
		const file = siteGate({ toolName: "write", detail: "d", trustFileEdit: "/etc/hosts\x1b[2K" });
		expect(file.title).toContain("/etc/hosts\\u{1b}[2K");
		const unread = siteGate({ toolName: "bash", detail: "d", unknownReason: "part\x07" });
		expect(unread.detail).toContain("part\\u{7}");
	});
});
