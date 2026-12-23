import { describe, expect, it } from "vitest";
import { isIp4, isIp6, normalizeHost, parseIp4, readHost } from "../../src/sites/normalize.ts";

describe("normalizeHost — URLs", () => {
	it("pulls the host from an https URL, dropping scheme/path/port", () => {
		const d = normalizeHost("https://github.com:443/owner/repo.git");
		expect(d).toMatchObject({ ascii: "github.com", kind: "dns" });
	});

	it("lowercases the host", () => {
		expect(normalizeHost("https://GitHub.COM/x")?.ascii).toBe("github.com");
	});

	it("strips userinfo from a URL authority", () => {
		expect(normalizeHost("https://user:pass@example.com/path")?.ascii).toBe("example.com");
	});

	it("reads a non-http scheme (ssh://, git+ssh://)", () => {
		expect(normalizeHost("ssh://git@example.org:22/repo")?.ascii).toBe("example.org");
		expect(normalizeHost("git+ssh://example.net/x")?.ascii).toBe("example.net");
	});
});

describe("normalizeHost — bare / userinfo / port forms", () => {
	it("keeps a bare hostname", () => {
		expect(normalizeHost("example.com")).toMatchObject({ ascii: "example.com", kind: "dns" });
	});

	it("strips user@ from an scp-style authority", () => {
		expect(normalizeHost("git@github.com")?.ascii).toBe("github.com");
	});

	it("drops a trailing :port on a bare host", () => {
		expect(normalizeHost("registry.example.com:8080")?.ascii).toBe("registry.example.com");
	});

	it("returns undefined for an empty or junk token", () => {
		expect(normalizeHost("")).toBeUndefined();
		expect(normalizeHost("   ")).toBeUndefined();
		expect(normalizeHost("has space")).toBeUndefined();
	});
});

describe("normalizeHost — IPv4", () => {
	it("classifies a dotted quad as ip4", () => {
		expect(normalizeHost("10.0.0.1")).toMatchObject({ ascii: "10.0.0.1", kind: "ip4" });
	});

	it("drops the port from host:port", () => {
		expect(normalizeHost("192.168.1.5:5432")).toMatchObject({ ascii: "192.168.1.5", kind: "ip4" });
	});

	it("reads an IPv4 out of a URL", () => {
		expect(normalizeHost("http://127.0.0.1:3000/health")).toMatchObject({ ascii: "127.0.0.1", kind: "ip4" });
	});
});

describe("normalizeHost — IPv6", () => {
	it("reads a bracketed IPv6 with a port", () => {
		expect(normalizeHost("[2001:db8::1]:8080")).toMatchObject({ ascii: "2001:db8::1", kind: "ip6" });
	});

	it("reads a bare IPv6 without splitting on its colons", () => {
		expect(normalizeHost("2001:db8::1")).toMatchObject({ ascii: "2001:db8::1", kind: "ip6" });
	});

	it("reads loopback ::1", () => {
		expect(normalizeHost("::1")).toMatchObject({ ascii: "::1", kind: "ip6" });
	});

	it("reads a bracketed IPv6 from a URL", () => {
		expect(normalizeHost("http://[::1]:7000/x")).toMatchObject({ ascii: "::1", kind: "ip6" });
	});

	it("drops a %zone suffix", () => {
		expect(normalizeHost("fe80::1%eth0")?.ascii).toBe("fe80::1");
	});
});

describe("normalizeHost — punycode / IDN", () => {
	it("keeps an ASCII punycode host and shows the Unicode alongside", () => {
		const d = normalizeHost("https://xn--n3h.com/x"); // ☃.com
		expect(d?.ascii).toBe("xn--n3h.com");
		expect(d?.unicode).toBe("\u2603.com");
	});

	it("converts a Unicode host to punycode ASCII and records the Unicode", () => {
		const d = normalizeHost("\u2603.com");
		expect(d?.ascii).toBe("xn--n3h.com");
		expect(d?.unicode).toBe("\u2603.com");
	});

	it("leaves a plain ASCII host with no unicode field", () => {
		expect(normalizeHost("example.com")?.unicode).toBeUndefined();
	});
});

describe("ip helpers", () => {
	it("parseIp4 validates octet range", () => {
		expect(parseIp4("255.255.255.255")).toEqual([255, 255, 255, 255]);
		expect(parseIp4("256.0.0.1")).toBeUndefined();
		expect(parseIp4("10.0.0")).toBeUndefined();
	});

	it("isIp4 / isIp6 discriminate", () => {
		expect(isIp4("127.0.0.1")).toBe(true);
		expect(isIp4("::1")).toBe(false);
		expect(isIp6("::1")).toBe(true);
		expect(isIp6("2001:db8::1")).toBe(true);
		expect(isIp6("example.com")).toBe(false);
	});
});

describe("readHost — the authority is cut before userinfo is looked for ", () => {
	const E = "evil.example";
	it.each([
		`https://${E}/x@localhost`,
		`https://${E}/?q=a@github.com`,
		`https://${E}/@github.com`,
		`https://${E}#@github.com`,
		`https://${E}?@github.com`,
		`https://github.com@${E}/`,
		`https://a@b@${E}/`,
		`https:/${E}/x`,
		`https:///${E}/x`,
		`HTTPS://${E}`,
		`//${E}/x`,
		`${E}/x@localhost`,
		`${E}:8443/up`,
		`https://${E}./x`,
		"https://evil。example/",
		"https://%65vil.example/",
		"https://ev\til.example/",
	])("%j is evil.example", (raw) => {
		expect(readHost(raw)).toMatchObject({ kind: "host", host: { ascii: E, kind: "dns" } });
	});

	it("an @ in a package path is not userinfo", () => {
		expect(normalizeHost("https://registry.npmjs.org/@types/node")?.ascii).toBe("registry.npmjs.org");
	});

	it.each([
		["http://2130706433/", "127.0.0.1"],
		["http://0x7f000001/", "127.0.0.1"],
		["http://127.1/", "127.0.0.1"],
		["http://3405803785/", "203.0.113.9"],
		["http://１２７.0.0.1/", "127.0.0.1"],
	])("%s is the address %s", (raw, ip) => {
		expect(readHost(raw)).toMatchObject({ kind: "host", host: { ascii: ip, kind: "ip4" } });
	});

	it("IPv6 spellings compare equal", () => {
		expect(normalizeHost("http://[0:0:0:0:0:0:0:1]/")?.ascii).toBe("::1");
		expect(normalizeHost("http://[2001:DB8::0:1]/")?.ascii).toBe("2001:db8::1");
	});

	it.each([
		["a backslash (curl and browsers disagree)", `https://${E}\\@github.com`],
		["an octal address (some tools read it as decimal)", "http://0177.0.0.1/"],
		["an encoded delimiter in the host", "https://github.com%2f.evil.example/"],
		["an encoded delimiter before the @", `https://${E}%23@github.com%40/`],
		["no slashes after the scheme", `https:${E}`],
	])("%s is ambiguous, never a guess", (_name, raw) => {
		expect(readHost(raw).kind).toBe("ambiguous");
		expect(normalizeHost(raw)).toBeUndefined();
	});
});
