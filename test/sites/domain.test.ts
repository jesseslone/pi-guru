import { describe, expect, it } from "vitest";
import { originDomainWildcard, registrableDomain } from "../../src/sites/domain.ts";

describe("registrableDomain", () => {
	it.each([
		["git.acme.example", "acme.example"],
		["api.acme.example", "acme.example"],
		["acme.example", "acme.example"],
		["ci.build.acme.test", "acme.test"],
		["git.acme.com", "acme.com"],
		["git.acme.co.uk", "acme.co.uk"],
		["git.acme.com.au", "acme.com.au"],
		["git.acme.co.jp", "acme.co.jp"],
		["git.acme.co.ke", "acme.co.ke"], // unlisted ccTLD, generic second level → still two-part
		["git.acme.de", "acme.de"],
	])("%s → %s", (host, expected) => {
		expect(registrableDomain(host)).toBe(expected);
	});

	it.each(["example", "co.uk", "com", "localhost", "10.0.0.5", "::1", ""])(
		"no registrable domain for a bare suffix, single label, or IP: %s",
		(host) => {
			expect(registrableDomain(host)).toBeUndefined();
		},
	);
});

describe("originDomainWildcard", () => {
	it("widens a company git host to its registrable domain", () => {
		expect(originDomainWildcard("git.acme.example")).toBe("*.acme.example");
		expect(originDomainWildcard("gitlab.acme.co.uk")).toBe("*.acme.co.uk");
	});

	it.each([
		"github.com",
		"gitlab.com",
		"bitbucket.org",
		"raw.githubusercontent.com",
		"owner.github.io",
		"app.pages.dev",
		"app.vercel.app",
		"app.herokuapp.com",
		"app.azurewebsites.net",
		"d111.cloudfront.net",
		"git-codecommit.us-east-1.amazonaws.com",
		"dev.azure.com",
		"box.tail1234.ts.net",
		"codeberg.org",
	])("never widens a shared-hosting or platform domain: %s", (host) => {
		expect(originDomainWildcard(host)).toBeUndefined();
	});

	it.each(["co.uk", "example", "192.168.1.10", "[::1]", "gitbox"])(
		"never widens a bare suffix, IP, or single label: %s",
		(host) => {
			expect(originDomainWildcard(host)).toBeUndefined();
		},
	);
});
