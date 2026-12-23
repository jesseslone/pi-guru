import { describe, expect, it } from "vitest";
import { normalizeHost } from "../../src/sites/normalize.ts";
import { LOOPBACK_SEEDS, matchPattern, SiteTrust, wildcardFor } from "../../src/sites/trust.ts";

function host(raw: string) {
	const d = normalizeHost(raw);
	if (!d) throw new Error(`bad host ${raw}`);
	return d;
}

describe("matchPattern", () => {
	it("matches an exact host", () => {
		expect(matchPattern(host("github.com"), "github.com")).toBe(true);
		expect(matchPattern(host("gitlab.com"), "github.com")).toBe(false);
	});

	it("wildcard matches the domain and its subdomains, never an IP", () => {
		expect(matchPattern(host("github.com"), "*.github.com")).toBe(true);
		expect(matchPattern(host("api.github.com"), "*.github.com")).toBe(true);
		expect(matchPattern(host("a.b.github.com"), "*.github.com")).toBe(true);
		expect(matchPattern(host("notgithub.com"), "*.github.com")).toBe(false);
		expect(matchPattern(host("10.0.0.1"), "*.github.com")).toBe(false);
	});

	it("a raw IP never matches a wildcard", () => {
		expect(matchPattern(host("1.2.3.4"), "*.3.4")).toBe(false);
	});

	it("CIDR matches an IPv4 in range only", () => {
		expect(matchPattern(host("127.0.0.1"), "127.0.0.0/8")).toBe(true);
		expect(matchPattern(host("127.255.255.254"), "127.0.0.0/8")).toBe(true);
		expect(matchPattern(host("10.0.0.1"), "127.0.0.0/8")).toBe(false);
		expect(matchPattern(host("example.com"), "127.0.0.0/8")).toBe(false);
	});
});

describe("SiteTrust.classify", () => {
	it("unknown when nothing matches", () => {
		expect(new SiteTrust().classify(host("evil.example"))).toBe("unknown");
	});

	it("trusted from seeds, config trust, or session trust", () => {
		const t = new SiteTrust({ seeds: ["seed.example"], trusted: ["cfg.example"] });
		t.allowSession("sess.example");
		expect(t.classify(host("seed.example"))).toBe("trusted");
		expect(t.classify(host("cfg.example"))).toBe("trusted");
		expect(t.classify(host("sess.example"))).toBe("trusted");
	});

	it("deny wins over any trust", () => {
		const t = new SiteTrust({ seeds: ["x.example"], trusted: ["x.example"], denied: ["x.example"] });
		t.allowSession("x.example");
		expect(t.classify(host("x.example"))).toBe("denied");
	});

	it("loopback seeds cover localhost, 127/8 and ::1", () => {
		const t = new SiteTrust({ seeds: LOOPBACK_SEEDS });
		expect(t.classify(host("localhost"))).toBe("trusted");
		expect(t.classify(host("127.0.0.1"))).toBe("trusted");
		expect(t.classify(host("127.9.9.9"))).toBe("trusted");
		expect(t.classify(host("::1"))).toBe("trusted");
		expect(t.classify(host("10.0.0.1"))).toBe("unknown");
	});
});

describe("SiteTrust stop-asking", () => {
	it("holds the flag but does not change classify (deny still wins)", () => {
		const t = new SiteTrust({ denied: ["bad.example"] });
		expect(t.isStopAsking()).toBe(false);
		t.setStopAsking(true);
		expect(t.isStopAsking()).toBe(true);
		// deny still classifies as denied regardless of stop-asking
		expect(t.classify(host("bad.example"))).toBe("denied");
	});
});

describe("SiteTrust.clearSession", () => {
	it("forgets session trust and stop-asking, keeping config seeds/trust/deny", () => {
		const t = new SiteTrust({ seeds: ["seed.example"], trusted: ["cfg.example"] });
		t.allowSession("sess.example");
		t.setStopAsking(true);
		t.clearSession();
		expect(t.isStopAsking()).toBe(false);
		expect(t.classify(host("sess.example"))).toBe("unknown");
		expect(t.classify(host("seed.example"))).toBe("trusted");
		expect(t.classify(host("cfg.example"))).toBe("trusted");
	});
});

describe("wildcardFor", () => {
	it("suggests *.registrable for a multi-label host", () => {
		expect(wildcardFor(host("api.acme.example"))).toBe("*.acme.example");
		expect(wildcardFor(host("acme.example"))).toBe("*.acme.example");
	});

	it("uses the registrable domain past a multi-part suffix ", () => {
		expect(wildcardFor(host("x.acme.co.uk"))).toBe("*.acme.co.uk");
	});

	it("declines for a platform domain or a bare public suffix ", () => {
		expect(wildcardFor(host("owner.github.io"))).toBeUndefined();
		expect(wildcardFor(host("api.github.com"))).toBeUndefined();
		expect(wildcardFor(host("co.uk"))).toBeUndefined();
	});

	it("declines for a single-label host or an IP", () => {
		expect(wildcardFor(host("localhost"))).toBeUndefined();
		expect(wildcardFor(host("10.0.0.1"))).toBeUndefined();
		expect(wildcardFor(host("::1"))).toBeUndefined();
	});
});

describe("always-deny covers close variants ", () => {
	const t = new SiteTrust({ denied: ["evil.example", "bad.example."], trusted: ["sub.evil.example"] });
	it.each(["evil.example", "evil.example.", "sub.evil.example", "a.b.evil.example", "bad.example"])(
		"%s is denied",
		(h) => {
			expect(t.classify(host(h))).toBe("denied");
		},
	);
	it("a name that only ends the same way is not", () => {
		expect(t.classify(host("notevil.example"))).toBe("unknown");
	});
	it("trust stays exact", () => {
		expect(new SiteTrust({ trusted: ["ok.example"] }).classify(host("sub.ok.example"))).toBe("unknown");
	});
});
