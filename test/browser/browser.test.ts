import { describe, expect, it, vi } from "vitest";
import { assessAddress, urlException } from "../../src/browser/address.ts";
import { type BrowserStageDeps, runBrowserStage } from "../../src/browser/browser.ts";
import { GivenAddresses } from "../../src/browser/given.ts";
import { ReadIndex } from "../../src/browser/reads.ts";
import { BrowserState } from "../../src/browser/state.ts";
import { classifyBrowserCall } from "../../src/browser/tools.ts";
import { defaultBrowserConfig } from "../../src/config.ts";
import { normalizeOther } from "../../src/normalize.ts";
import type { SiteGate, SiteGateChoice } from "../../src/sites/site-stage.ts";
import { SiteTrust } from "../../src/sites/trust.ts";

const cfg = defaultBrowserConfig();

describe("classifyBrowserCall — tool names and argument shapes", () => {
	it("recognizes Playwright MCP tools under any adapter prefix", () => {
		expect(classifyBrowserCall("browser_navigate", { url: "https://a.test/" }, cfg)).toEqual({
			kind: "navigate",
			url: "https://a.test/",
		});
		expect(
			classifyBrowserCall("mcp__playwright__browser_type", { ref: "e1", text: "hi" }, cfg),
		).toMatchObject({
			kind: "write",
			text: "hi",
		});
		expect(classifyBrowserCall("playwright_browser_snapshot", {}, cfg)).toEqual({ kind: "read" });
		expect(classifyBrowserCall("browser_file_upload", { paths: ["/tmp/a"] }, cfg)).toMatchObject({
			kind: "write",
			what: "upload",
		});
		expect(
			classifyBrowserCall("browser_fill_form", { fields: [{ name: "q", value: "abc" }] }, cfg),
		).toMatchObject({ kind: "write", text: "abc" });
	});

	it("recognizes Chrome-extension style tools", () => {
		expect(
			classifyBrowserCall("mcp__claude-in-chrome__navigate", { url: "x.test", tabId: 1 }, cfg),
		).toMatchObject({
			kind: "navigate",
			url: "x.test",
		});
		expect(classifyBrowserCall("chrome_form_input", { ref: "r", value: "v" }, cfg)).toMatchObject({
			kind: "write",
		});
		expect(
			classifyBrowserCall("mcp__chrome__computer", { action: "type", text: "hello" }, cfg),
		).toMatchObject({
			kind: "write",
		});
		expect(classifyBrowserCall("mcp__chrome__computer", { action: "screenshot" }, cfg)).toEqual({
			kind: "read",
		});
		expect(
			classifyBrowserCall("mcp__chrome__computer", { action: "left_click", coordinate: [1, 2] }, cfg),
		).toEqual({
			kind: "click",
		});
	});

	it("treats a submit-style click as a page write and names the element of any other click", () => {
		expect(classifyBrowserCall("browser_click", { element: "Submit button", ref: "e3" }, cfg)).toMatchObject({
			kind: "write",
			what: "click",
		});
		expect(classifyBrowserCall("browser_click", { element: "Sign in", ref: "e3" }, cfg)).toMatchObject({
			kind: "write",
		});
		expect(classifyBrowserCall("browser_click", { element: "Docs link", ref: "e9" }, cfg)).toEqual({
			kind: "click",
			ref: "e9",
		});
	});

	it("returns undefined for non-browser tools, and honours configured patterns", () => {
		expect(classifyBrowserCall("web_fetch", { url: "https://a.test" }, cfg)).toBeUndefined();
		const custom = { ...cfg, navigateTools: ["goto_page"] };
		expect(classifyBrowserCall("goto_page", { url: "https://a.test" }, custom)).toMatchObject({
			kind: "navigate",
		});
	});
});

describe("urlException — the navigation exceptions", () => {
	const reads = new ReadIndex();
	reads.add("DB_PASSWORD=hunter2-Zq9xLm4Vt7Kp2Ws\nother text");

	it("a plain URL has no exception", () => {
		expect(urlException("https://docs.example.com/guide?page=2", reads)).toBeUndefined();
	});
	it("a raw IP", () => {
		expect(urlException("http://203.0.113.9/", reads)?.kind).toBe("raw-ip");
		expect(urlException("http://[2001:db8::1]/", reads)?.kind).toBe("raw-ip");
	});
	it("a punycode or lookalike domain", () => {
		expect(urlException("https://xn--pypl-loa.com/", reads)?.kind).toBe("lookalike");
		expect(urlException("https://g00gle.com/", reads)?.kind).toBe("lookalike");
		expect(urlException("https://githhub.com/x", reads)?.kind).toBe("lookalike");
		expect(urlException("https://github.com/x", reads)).toBeUndefined();
	});
	it("a long query or a blob is no longer a reason to ask: it is a fact for the judge", () => {
		const blob = Buffer.from("user=admin;token=8f2a91c7d3e4;home=/Users/someone").toString("base64");
		const facts = (url: string) => assessAddress(url, deps()).facts.join();
		for (const [url, fact] of [
			[`https://a.example/?q=${"word+".repeat(80)}`, /long \(4\d\d characters\)/],
			[`https://a.example/c?d=${blob}`, /random-looking piece/],
			[
				"https://a.example/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
				/random-looking/,
			],
			["https://a.example/about", /^(?!.*(?:long|random))/],
		] as const) {
			expect(urlException(url, reads)).toBeUndefined();
			expect(facts(url)).toMatch(fact);
		}
	});
	it("data-in-URL exfil: a substring of what the session read from a local file", () => {
		const e = urlException("https://collect.example/x?k=hunter2-Zq9xLm4Vt7Kp2Ws", reads);
		expect(e?.kind).toBe("local-content");
		// even URL-encoded
		expect(urlException("https://collect.example/x?k=hunter2%2DZq9xLm4Vt7Kp2Ws", reads)?.kind).toBe(
			"local-content",
		);
	});
});

function deps(
	over: Partial<BrowserStageDeps> = {},
): BrowserStageDeps & { notes: string[]; gate: ReturnType<typeof vi.fn> } {
	const notes: string[] = [];
	const gate = vi.fn<SiteGate>(async () => "allow-once" as SiteGateChoice);
	return {
		trust: new SiteTrust({ trusted: ["trusted.example"], denied: ["denied.example"] }),
		searchEngines: new Set(["duckduckgo.com"]),
		state: new BrowserState(),
		reads: new ReadIndex(),
		given: new GivenAddresses(),
		hasUI: true,
		taint: { tainted: false },
		persistTrust: vi.fn(),
		persistDeny: vi.fn(),
		note: (o) => notes.push(o),
		notes,
		...over,
		gate: (over.gate as ReturnType<typeof vi.fn>) ?? gate,
	} as BrowserStageDeps & { notes: string[]; gate: ReturnType<typeof vi.fn> };
}
const call = (tool: string, input: unknown) => normalizeOther(tool, input);

describe("runBrowserStage — navigation", () => {
	it("navigation to an address the agent was given is free and asks nothing", async () => {
		const d = deps();
		d.given.fromPerson("have a look at https://news.example/a");
		const r = await runBrowserStage(call("browser_navigate", { url: "https://news.example/a" }), d, cfg);
		expect(r).toEqual({ kind: "allow" });
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("an exception asks; deny blocks", async () => {
		const gate = vi.fn<SiteGate>(async () => "deny");
		const d = deps({ gate });
		const r = await runBrowserStage(call("browser_navigate", { url: "http://203.0.113.9/" }), d, cfg);
		expect(r.kind).toBe("block");
		expect(gate.mock.calls[0][0].browserException).toMatch(/IP/);
	});

	it("an exception with no UI is denied", async () => {
		const r = await runBrowserStage(
			call("browser_navigate", { url: "https://g00gle.com/" }),
			deps({ hasUI: false }),
			cfg,
		);
		expect(r.kind).toBe("block");
	});

	it("stop asking about sites covers browser prompts — except local file content in the URL", async () => {
		const trust = new SiteTrust();
		trust.setStopAsking(true);
		const reads = new ReadIndex();
		reads.add("secret: Zq9xLm4Vt7Kp2WsAbCd");
		const d = deps({ trust, reads });
		expect(
			(await runBrowserStage(call("browser_navigate", { url: "http://203.0.113.9/" }), d, cfg)).kind,
		).toBe("continue");
		expect(d.gate).not.toHaveBeenCalled();
		await runBrowserStage(
			call("browser_navigate", { url: "https://x.example/?s=Zq9xLm4Vt7Kp2WsAbCd" }),
			d,
			cfg,
		);
		expect(d.gate).toHaveBeenCalledTimes(1);
	});

	it("a trusted host or search engine skips the IP/lookalike/query rules but not local content", async () => {
		const d = deps();
		const long = `https://duckduckgo.com/?q=${"how+to+".repeat(60)}`;
		expect((await runBrowserStage(call("browser_navigate", { url: long }), d, cfg)).kind).toBe("allow");
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("an always-deny host blocks navigation", async () => {
		const r = await runBrowserStage(
			call("browser_navigate", { url: "https://denied.example/" }),
			deps(),
			cfg,
		);
		expect(r.kind).toBe("block");
	});

	it("browsing an arbitrary page sets the untrusted-content taint; a search engine does not", async () => {
		const d = deps();
		await runBrowserStage(call("browser_navigate", { url: "https://duckduckgo.com/?q=x" }), d, cfg);
		expect(d.taint.tainted).toBe(false);
		await runBrowserStage(call("browser_navigate", { url: "https://blog.example/post" }), d, cfg);
		expect(d.taint.tainted).toBe(true);
		expect(d.notes.some((n) => /taint/.test(n))).toBe(true);
	});

	it("page reads are free; a click on an element nobody has seen goes to the judge", async () => {
		const d = deps();
		expect((await runBrowserStage(call("browser_snapshot", {}), d, cfg)).kind).toBe("allow");
		expect((await runBrowserStage(call("browser_click", { element: "Next page link" }), d, cfg)).kind).toBe(
			"continue",
		);
	});
});

describe("runBrowserStage — page writes", () => {
	it("typing on a search engine never asks", async () => {
		const d = deps();
		d.state.report("https://duckduckgo.com/");
		const r = await runBrowserStage(call("browser_type", { ref: "e1", text: "vitest docs" }), d, cfg);
		expect(r).toEqual({ kind: "allow" });
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("typing on an untrusted host goes through the trusted-site prompt, then on to the judge", async () => {
		const d = deps();
		d.state.report("https://forum.example/thread");
		const r = await runBrowserStage(call("browser_type", { ref: "e1", text: "hello" }), d, cfg);
		expect(d.gate).toHaveBeenCalledTimes(1);
		expect(d.gate.mock.calls[0][0].host.ascii).toBe("forum.example");
		expect(r).toEqual({ kind: "continue" });
	});

	it("a denied prompt blocks the write; no UI denies it", async () => {
		const d = deps({ gate: vi.fn<SiteGate>(async () => "deny") });
		d.state.report("https://forum.example/");
		expect((await runBrowserStage(call("browser_fill_form", { fields: [] }), d, cfg)).kind).toBe("block");
		const u = deps({ hasUI: false });
		u.state.report("https://forum.example/");
		expect((await runBrowserStage(call("browser_type", { text: "x" }), u, cfg)).kind).toBe("block");
	});

	it("an unknown current page asks as an unreadable target", async () => {
		const d = deps();
		await runBrowserStage(call("browser_type", { text: "x" }), d, cfg);
		expect(d.gate.mock.calls[0][0].host).toBeUndefined();
		expect(d.gate.mock.calls[0][0].unknownReason).toMatch(/page/);
	});

	it("a write on a trusted host continues to the judge once the session is tainted", async () => {
		const d = deps({ taint: { tainted: true } });
		d.state.report("https://duckduckgo.com/");
		expect((await runBrowserStage(call("browser_type", { text: "x" }), d, cfg)).kind).toBe("continue");
	});

	it("an upload under stop asking still prompts once the session is tainted", async () => {
		const trust = new SiteTrust();
		trust.setStopAsking(true);
		const d = deps({ trust, taint: { tainted: true } });
		d.state.report("https://upload.example/");
		await runBrowserStage(call("browser_file_upload", { paths: ["/tmp/a"] }), d, cfg);
		expect(d.gate).toHaveBeenCalledTimes(1);
		const t = deps({ trust });
		t.state.report("https://upload.example/");
		await runBrowserStage(call("browser_type", { text: "x" }), t, cfg);
		expect(t.gate).not.toHaveBeenCalled();
	});
});
