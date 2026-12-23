/** Round 3: site entries in the configuration, however they are written. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addSiteToConfig, loadEffectiveConfig } from "../../src/config.ts";
import { type Harness, harness } from "../browser/harness.ts";

let h: Harness;
afterEach(() => h?.dispose());
const curl = async (config: object, url: string) => {
	h = harness({ config });
	const said: string[] = [];
	h.ctx.ui.notify = (text: string) => said.push(text);
	const r = await h.call("bash", { command: `curl -s ${url}` });
	await h.call("bash", { command: "ls" });
	h.dispose();
	return { blocked: r.blocked, prompts: r.prompts, said };
};

describe("deniedSites", () => {
	it.each([
		["https://evil.example"],
		["https://evil.example/some/page?x=1"],
		["evil.example/"],
		["EVIL.example."],
		["evil.example:443"],
		["  evil.example "],
		["*.evil.example"],
		[".evil.example"],
		["https://*.evil.example/"],
		["*.evil.example:8443"],
		["//evil.example"],
		["user@evil.example"],
	])("%j denies the site", async (entry) => {
		for (const url of ["https://evil.example/x", "https://a.evil.example/x"])
			expect(await curl({ deniedSites: [entry] }, url)).toEqual({ blocked: true, prompts: 0, said: [] });
	});
	it("a single string, a name in unicode, an address and a range", async () => {
		const denied: [unknown, string][] = [
			["evil.example", "https://evil.example/x"],
			[["münchen.example"], "https://münchen.example/x"],
			[["*.münchen.example"], "https://a.xn--mnchen-3ya.example/x"],
			[["http://192.0.2.4:80/"], "http://192.0.2.4/x"],
			[["192.0.2.0/24"], "http://192.0.2.4/x"],
			[["[2001:db8::1]:443"], "http://[2001:db8::1]/x"],
		];
		for (const [deniedSites, url] of denied)
			expect([url, await curl({ deniedSites }, url)]).toEqual([url, { blocked: true, prompts: 0, said: [] }]);
	});
	it.each([
		[["evil example"]],
		[["*"]],
		[["ev*l.example"]],
		[["10.0.0.0/99"]],
		[[""]],
		[[7]],
		[{ a: 1 }],
		[["a.example, b.example"]],
	])("%j can't be used: said once, and the rest stays in force", async (bad) => {
		const deniedSites = Array.isArray(bad) ? [...bad, "evil.example"] : bad;
		const r = await curl({ deniedSites }, "https://evil.example/x");
		expect(r.blocked).toBe(Array.isArray(bad));
		expect(r.said.filter((t) => /deniedSites/.test(t))).toHaveLength(1);
		expect(r.said.join()).toMatch(/in force/);
	});
});

describe("trustedSites", () => {
	it.each([["https://fine.example"], ["fine.example/"], ["FINE.example:8443"], ["*.fine.example"]])(
		"%j trusts the site",
		async (entry) => {
			expect(await curl({ trustedSites: [entry] }, "https://fine.example/x")).toMatchObject({
				prompts: 0,
				said: [],
			});
		},
	);
	it("an entry with a path is narrower than a site, so it trusts nothing and says so", async () => {
		const r = await curl({ trustedSites: ["https://fine.example/team"] }, "https://fine.example/x");
		expect(r.prompts).toBe(1);
		expect(r.said.join()).toMatch(/trustedSites.*fine\.example\/team/);
	});
	it.each([["*"], ["*.*"], ["*.com"], ["*.co.uk"]])("%j is not a site", async (entry) => {
		const r = await curl({ trustedSites: [entry] }, "https://fine.example/x");
		expect(r.prompts).toBe(1);
		expect(r.said.join()).toMatch(/trustedSites/);
	});
});

describe("the files", () => {
	it("a project's denied sites are read the same way, and its problems are reported", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-guru-sites-"));
		const [g, p] = [join(dir, "g.json"), join(dir, "p.json")];
		writeFileSync(g, "{}");
		writeFileSync(p, JSON.stringify({ deniedSites: "https://evil.example/" }));
		expect(loadEffectiveConfig(g, p, true).deniedSites).toEqual(["evil.example"]);
		writeFileSync(p, JSON.stringify({ deniedSites: ["evil example"] }));
		const said: string[] = [];
		loadEffectiveConfig(g, p, true, (t) => said.push(t));
		expect(said).toHaveLength(1);
	});
	it("an answer at the prompt keeps an entry written as a single string", () => {
		const path = join(mkdtempSync(join(tmpdir(), "pi-guru-sites-")), "g.json");
		writeFileSync(path, JSON.stringify({ deniedSites: "evil.example" }));
		addSiteToConfig(path, "deniedSites", "bad.example");
		expect(JSON.parse(readFileSync(path, "utf8")).deniedSites).toEqual(["evil.example", "bad.example"]);
	});
});
