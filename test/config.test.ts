import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	addBlocklistOverride,
	addSiteToConfig,
	defaultBlocklistConfig,
	defaultBrowserConfig,
	loadConfigFile,
	loadEffectiveConfig,
	mergeConfigs,
	type PiGuruConfig,
	parseConfig,
	parseProjectConfig,
	setJudgeInConfig,
	setLevelInConfig,
} from "../src/config.ts";

describe("parseConfig", () => {
	it("defaults empty on junk, with the default explanation level and judge auto", () => {
		expect(parseConfig(null)).toEqual({
			readOnlyTools: [],
			hardDeny: [],
			level: "off",
			judgeMode: "auto",
			judgeThreshold: "medium",
			judgeLayout: "current",
			judgePrompt: "v5",
			judgeFacts: true,
			trustedSites: [],
			deniedSites: [],
			reconsiderLevel: "high",
			unattendedRiskyLimit: 3,
			backgroundTools: true,
			blocklist: defaultBlocklistConfig(),
			browser: defaultBrowserConfig(),
		});
		expect(parseConfig({ readOnlyTools: "nope", hardDeny: 3 })).toEqual({
			readOnlyTools: [],
			hardDeny: [],
			level: "off",
			judgeMode: "auto",
			judgeThreshold: "medium",
			judgeLayout: "current",
			judgePrompt: "v5",
			judgeFacts: true,
			trustedSites: [],
			deniedSites: [],
			reconsiderLevel: "high",
			unattendedRiskyLimit: 3,
			backgroundTools: true,
			blocklist: defaultBlocklistConfig(),
			browser: defaultBrowserConfig(),
		});
	});

	it("keeps only string entries", () => {
		expect(parseConfig({ readOnlyTools: ["a", 1, "b"], hardDeny: ["x"] })).toEqual({
			readOnlyTools: ["a", "b"],
			hardDeny: ["x"],
			level: "off",
			judgeMode: "auto",
			judgeThreshold: "medium",
			judgeLayout: "current",
			judgePrompt: "v5",
			judgeFacts: true,
			trustedSites: [],
			deniedSites: [],
			reconsiderLevel: "high",
			unattendedRiskyLimit: 3,
			backgroundTools: true,
			blocklist: defaultBlocklistConfig(),
			browser: defaultBrowserConfig(),
		});
	});
	it("reads a valid level and ignores an invalid one", () => {
		expect(parseConfig({ level: "technical" }).level).toBe("technical");
		expect(parseConfig({ level: "loud" }).level).toBe("off");
	});
	it("reads a valid judge mode and threshold, ignoring invalid ones", () => {
		expect(parseConfig({ judgeMode: "auto", judgeThreshold: "medium" })).toMatchObject({
			judgeMode: "auto",
			judgeThreshold: "medium",
		});
		expect(parseConfig({ judgeMode: "yolo", judgeThreshold: "high" })).toMatchObject({
			judgeMode: "auto",
			judgeThreshold: "medium",
		});
	});
	it("defaults judgePrompt to v5, reads v2, and ignores an unknown version", () => {
		expect(parseConfig({}).judgePrompt).toBe("v5");
		expect(parseConfig({ judgePrompt: "v2" }).judgePrompt).toBe("v2");
		expect(parseConfig({ judgePrompt: "v9" }).judgePrompt).toBe("v5");
	});
});

describe("mergeConfigs — tighten only", () => {
	const full = (over: Partial<PiGuruConfig>): PiGuruConfig => ({
		readOnlyTools: [],
		hardDeny: [],
		level: "intermediate",
		judgeMode: "off",
		judgeThreshold: "low",
		judgeLayout: "current",
		judgePrompt: "v1",
		judgeFacts: true,
		trustedSites: [],
		deniedSites: [],
		reconsiderLevel: "high",
		unattendedRiskyLimit: 3,
		backgroundTools: true,
		blocklist: defaultBlocklistConfig(),
		browser: defaultBrowserConfig(),
		...over,
	});

	const global: PiGuruConfig = full({
		readOnlyTools: ["web_search", "docs_lookup"],
		hardDeny: ["\\bfoo\\b"],
		level: "fundamental",
		judgeMode: "auto",
		judgeThreshold: "medium",
	});

	it("returns global when there is no project config", () => {
		expect(mergeConfigs(global, undefined)).toEqual(global);
	});

	it("lets the project shrink the read-only set (gate more)", () => {
		const project = full({ readOnlyTools: ["web_search"], judgeMode: "auto", judgeThreshold: "medium" });
		expect(mergeConfigs(global, project).readOnlyTools).toEqual(["web_search"]);
	});

	it("does not let the project add a read-only tool", () => {
		const project = full({
			readOnlyTools: ["web_search", "docs_lookup", "shell_exec"],
			judgeMode: "auto",
			judgeThreshold: "medium",
		});
		expect(mergeConfigs(global, project).readOnlyTools.sort()).toEqual(["docs_lookup", "web_search"]);
	});

	it("unions hard-deny rules and never drops one", () => {
		const project = full({
			readOnlyTools: ["web_search", "docs_lookup"],
			hardDeny: ["\\bbar\\b"],
			judgeMode: "auto",
			judgeThreshold: "medium",
		});
		expect(mergeConfigs(global, project).hardDeny.sort()).toEqual(["\\bbar\\b", "\\bfoo\\b"]);
	});

	it("keeps the global level: a project may not change the explanation level", () => {
		const project = full({
			readOnlyTools: ["web_search", "docs_lookup"],
			level: "technical",
			judgeMode: "auto",
		});
		expect(mergeConfigs(global, project).level).toBe("fundamental");
	});

	it("keeps the global judge layout: a project may not change it", () => {
		const globalStable = full({ judgeLayout: "prefix-stable" });
		const project = full({ judgeLayout: "shared-prefix" });
		expect(mergeConfigs(globalStable, project).judgeLayout).toBe("prefix-stable");
	});

	it("keeps the global judge prompt version: a project may not change it", () => {
		const globalV2 = full({ judgePrompt: "v2" });
		const project = full({ judgePrompt: "v1" });
		expect(mergeConfigs(globalV2, project).judgePrompt).toBe("v2");
	});

	it("lets a project tighten the judge mode (auto → advise) but not raise it", () => {
		const advise = full({
			readOnlyTools: ["web_search", "docs_lookup"],
			judgeMode: "advise",
			judgeThreshold: "medium",
		});
		expect(mergeConfigs(global, advise).judgeMode).toBe("advise");
		// A global of advise cannot be raised to auto by a project.
		const globalAdvise = full({ judgeMode: "advise" });
		const wantsAuto = full({ judgeMode: "auto" });
		expect(mergeConfigs(globalAdvise, wantsAuto).judgeMode).toBe("advise");
	});

	it("lets a project turn the judge off", () => {
		const off = full({
			readOnlyTools: ["web_search", "docs_lookup"],
			judgeMode: "off",
			judgeThreshold: "medium",
		});
		expect(mergeConfigs(global, off).judgeMode).toBe("off");
	});

	it("lets a project lower the threshold (medium → low) but not raise it", () => {
		const lower = full({
			readOnlyTools: ["web_search", "docs_lookup"],
			judgeMode: "auto",
			judgeThreshold: "low",
		});
		expect(mergeConfigs(global, lower).judgeThreshold).toBe("low");
		const globalLow = full({ judgeMode: "auto", judgeThreshold: "low" });
		const wantsMedium = full({ judgeMode: "auto", judgeThreshold: "medium" });
		expect(mergeConfigs(globalLow, wantsMedium).judgeThreshold).toBe("low");
	});
});

describe("loadConfigFile / loadEffectiveConfig", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-guru-config-"));

	it("returns undefined for a missing file", () => {
		expect(loadConfigFile(join(dir, "nope.json"))).toBeUndefined();
	});

	it("returns undefined for malformed JSON", () => {
		const p = join(dir, "bad.json");
		writeFileSync(p, "{ not json");
		expect(loadConfigFile(p)).toBeUndefined();
	});

	it("loads and merges global + project with tighten-only, keeping the global level", () => {
		const g = join(dir, "global.json");
		const p = join(dir, "project.json");
		writeFileSync(
			g,
			JSON.stringify({
				readOnlyTools: ["web_search", "docs_lookup"],
				hardDeny: ["\\bfoo\\b"],
				level: "technical",
			}),
		);
		writeFileSync(
			p,
			JSON.stringify({ readOnlyTools: ["web_search", "extra_tool"], hardDeny: ["\\bbar\\b"], level: "off" }),
		);
		const eff = loadEffectiveConfig(g, p, true);
		expect(eff.readOnlyTools).toEqual(["web_search"]);
		expect(eff.hardDeny.sort()).toEqual(["\\bbar\\b", "\\bfoo\\b"]);
		expect(eff.level).toBe("technical");
	});

	it("ignores the project config entirely when the project is not trusted", () => {
		const g = join(dir, "global-untrusted.json");
		const p = join(dir, "project-untrusted.json");
		writeFileSync(g, JSON.stringify({ hardDeny: ["\\bfoo\\b"] }));
		writeFileSync(p, JSON.stringify({ hardDeny: ["."] }));
		// projectTrusted defaults to false: the untrusted repo adds nothing.
		expect(loadEffectiveConfig(g, p).hardDeny).toEqual(["\\bfoo\\b"]);
		expect(loadEffectiveConfig(g, p, true).hardDeny.sort()).toEqual([".", "\\bfoo\\b"]);
	});

	it("leaves the global judge alone when the project file omits the judge fields", () => {
		const g = join(dir, "g-auto.json");
		const p = join(dir, "p-omit.json");
		writeFileSync(
			g,
			JSON.stringify({ judgeMode: "auto", judgeThreshold: "medium", readOnlyTools: ["web_search"] }),
		);
		writeFileSync(p, JSON.stringify({ hardDeny: ["\\bzap\\b"] }));
		const eff = loadEffectiveConfig(g, p, true);
		expect(eff.judgeMode).toBe("auto");
		expect(eff.judgeThreshold).toBe("medium");
		expect(eff.readOnlyTools).toEqual(["web_search"]);
		expect(eff.hardDeny).toContain("\\bzap\\b");
	});

	it("defaults when the global file is absent (explain off, judge auto/medium)", () => {
		expect(loadEffectiveConfig(join(dir, "none.json"))).toEqual({
			readOnlyTools: [],
			hardDeny: [],
			level: "off",
			judgeMode: "auto",
			judgeThreshold: "medium",
			judgeLayout: "current",
			judgePrompt: "v5",
			judgeFacts: true,
			trustedSites: [],
			deniedSites: [],
			reconsiderLevel: "high",
			unattendedRiskyLimit: 3,
			backgroundTools: true,
			blocklist: defaultBlocklistConfig(),
			browser: defaultBrowserConfig(),
		});
	});

	it("lets a project tighten the judge while a global enables auto/medium", () => {
		const g = join(dir, "global-judge.json");
		const p = join(dir, "project-judge.json");
		writeFileSync(g, JSON.stringify({ judgeMode: "auto", judgeThreshold: "medium" }));
		writeFileSync(p, JSON.stringify({ judgeMode: "advise", judgeThreshold: "low" }));
		const eff = loadEffectiveConfig(g, p, true);
		expect(eff.judgeMode).toBe("advise");
		expect(eff.judgeThreshold).toBe("low");
	});
});

describe("trusted / denied sites", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-guru-sites-"));

	it("parses trustedSites and deniedSites, keeping only strings", () => {
		const c = parseConfig({ trustedSites: ["github.com", 1, "*.example.com"], deniedSites: ["bad.example"] });
		expect(c.trustedSites).toEqual(["github.com", "*.example.com"]);
		expect(c.deniedSites).toEqual(["bad.example"]);
	});

	it("a project may add denied sites (union) but not trusted sites", () => {
		const g = join(dir, "g.json");
		const p = join(dir, "p.json");
		writeFileSync(g, JSON.stringify({ trustedSites: ["g.example"], deniedSites: ["bad-g.example"] }));
		writeFileSync(p, JSON.stringify({ trustedSites: ["sneaky.example"], deniedSites: ["bad-p.example"] }));
		const eff = loadEffectiveConfig(g, p, true);
		expect(eff.trustedSites).toEqual(["g.example"]); // project's trusted entry is ignored
		expect(eff.deniedSites.sort()).toEqual(["bad-g.example", "bad-p.example"]);
	});

	it("addSiteToConfig appends and de-dups, preserving other fields", () => {
		const path = join(dir, "add.json");
		writeFileSync(path, JSON.stringify({ level: "technical" }));
		addSiteToConfig(path, "trustedSites", "GitHub.com");
		addSiteToConfig(path, "trustedSites", "github.com"); // dup (lowercased)
		addSiteToConfig(path, "deniedSites", "bad.example");
		const c = loadConfigFile(path);
		expect(c?.trustedSites).toEqual(["github.com"]);
		expect(c?.deniedSites).toEqual(["bad.example"]);
		expect(c?.level).toBe("technical");
	});

	it("addSiteToConfig creates the file when absent", () => {
		const path = join(dir, "fresh.json");
		addSiteToConfig(path, "deniedSites", "x.example");
		expect(loadConfigFile(path)?.deniedSites).toEqual(["x.example"]);
	});
});

describe("setLevelInConfig", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-guru-setlevel-"));

	it("creates the file and persists the level", () => {
		const p = join(dir, "nested", "pi-guru.json");
		setLevelInConfig(p, "fundamental");
		expect(loadEffectiveConfig(p).level).toBe("fundamental");
	});

	it("preserves other fields when changing the level", () => {
		const p = join(dir, "keep.json");
		writeFileSync(
			p,
			JSON.stringify({ readOnlyTools: ["web_search"], hardDeny: ["\\bfoo\\b"], level: "off" }),
		);
		setLevelInConfig(p, "technical");
		const raw = JSON.parse(readFileSync(p, "utf8"));
		expect(raw).toEqual({ readOnlyTools: ["web_search"], hardDeny: ["\\bfoo\\b"], level: "technical" });
	});
});

describe("setJudgeInConfig", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-guru-setjudge-"));

	it("creates the file and persists mode and threshold", () => {
		const p = join(dir, "nested", "pi-guru.json");
		setJudgeInConfig(p, "auto", "medium");
		const eff = loadEffectiveConfig(p);
		expect(eff.judgeMode).toBe("auto");
		expect(eff.judgeThreshold).toBe("medium");
	});

	it("preserves other fields when changing the judge", () => {
		const p = join(dir, "keep.json");
		writeFileSync(p, JSON.stringify({ readOnlyTools: ["web_search"], level: "off" }));
		setJudgeInConfig(p, "advise", "low");
		const raw = JSON.parse(readFileSync(p, "utf8"));
		expect(raw).toEqual({
			readOnlyTools: ["web_search"],
			level: "off",
			judgeMode: "advise",
			judgeThreshold: "low",
		});
	});
});

describe("reconsiderLevel", () => {
	it("defaults to high and accepts high, medium and off", () => {
		expect(parseConfig({}).reconsiderLevel).toBe("high");
		expect(parseConfig({ reconsiderLevel: "medium" }).reconsiderLevel).toBe("medium");
		expect(parseConfig({ reconsiderLevel: "off" }).reconsiderLevel).toBe("off");
		expect(parseConfig({ reconsiderLevel: "low" }).reconsiderLevel).toBe("high");
	});

	it("is global-only: a project config cannot change it", () => {
		const global = parseConfig({ reconsiderLevel: "medium" });
		const merged = mergeConfigs(global, parseProjectConfig({ reconsiderLevel: "off" }));
		expect(merged.reconsiderLevel).toBe("medium");
	});
});

describe("blocklist and browser config", () => {
	it("defaults: blocklist on, the three default feeds, daily refresh, no overrides; browser defaults", () => {
		const c = parseConfig({});
		expect(c.blocklist.enabled).toBe(true);
		expect(c.blocklist.feeds.map((f) => f.name)).toEqual(["phishing-army", "hagezi-tif", "urlhaus"]);
		expect(c.blocklist.refreshHours).toBe(24);
		expect(c.blocklist.overrides).toEqual([]);
		expect(c.browser.navigateTools).toContain("*browser_navigate");
		expect(c.browser.searchEngines).toContain("duckduckgo.com");
	});

	it("reads configured feeds, dropping malformed entries, and other keys", () => {
		const c = parseConfig({
			blocklist: {
				enabled: false,
				refreshHours: 6,
				overrides: ["Ok.Example"],
				feeds: [
					{ name: "mine", url: "https://feeds.test/x.txt", format: "urls" },
					{ name: "bad", url: "https://feeds.test/y.txt", format: "csv" },
					{ url: "https://feeds.test/z.txt", format: "domains" },
					{ name: "off", url: "https://feeds.test/o.txt", format: "domains", enabled: false },
				],
			},
			browser: { writeTools: ["my_type"], searchEngines: ["search.example"] },
		});
		expect(c.blocklist).toEqual({
			enabled: false,
			refreshHours: 6,
			overrides: ["ok.example"],
			feeds: [
				{ name: "mine", url: "https://feeds.test/x.txt", format: "urls" },
				{ name: "off", url: "https://feeds.test/o.txt", format: "domains", enabled: false },
			],
		});
		expect(c.browser.writeTools).toEqual(["my_type"]);
		expect(c.browser.searchEngines).toEqual(["search.example"]);
		expect(c.browser.navigateTools).toContain("*browser_navigate");
	});

	it("a project config cannot change the blocklist or browser settings", () => {
		const g = parseConfig({});
		const p = parseProjectConfig({
			blocklist: { enabled: false, overrides: ["x.example"] },
			browser: { readTools: ["*"] },
		});
		const m = mergeConfigs(g, p);
		expect(m.blocklist).toEqual(g.blocklist);
		expect(m.browser).toEqual(g.browser);
	});

	it("addBlocklistOverride persists a normalized host, preserving other fields", () => {
		const d = mkdtempSync(join(tmpdir(), "pi-guru-cfg-"));
		const path = join(d, "pi-guru.json");
		writeFileSync(path, JSON.stringify({ level: "technical", blocklist: { refreshHours: 6 } }));
		addBlocklistOverride(path, "Bad.Example");
		addBlocklistOverride(path, "bad.example");
		const raw = JSON.parse(readFileSync(path, "utf8"));
		expect(raw.level).toBe("technical");
		expect(raw.blocklist).toEqual({ refreshHours: 6, overrides: ["bad.example"] });
	});
});

describe("unattendedRiskyLimit", () => {
	it("defaults to 3 and takes whole numbers from 1 to 50", () => {
		expect(parseConfig({}).unattendedRiskyLimit).toBe(3);
		expect(parseConfig({ unattendedRiskyLimit: 10 }).unattendedRiskyLimit).toBe(10);
		for (const bad of [0, -1, 2.5, 51, "10", null])
			expect(parseConfig({ unattendedRiskyLimit: bad }).unattendedRiskyLimit).toBe(3);
	});

	it("a project config cannot change it", () => {
		const global = parseConfig({ unattendedRiskyLimit: 2 });
		expect(mergeConfigs(global, parseProjectConfig({ unattendedRiskyLimit: 40 })).unattendedRiskyLimit).toBe(
			2,
		);
	});
});

describe("backgroundTools", () => {
	it("is on unless switched off, and a project may only switch it off", () => {
		expect(parseConfig({}).backgroundTools).toBe(true);
		expect(parseConfig({ backgroundTools: false }).backgroundTools).toBe(false);
		const on = parseConfig({});
		const off = parseConfig({ backgroundTools: false });
		expect(mergeConfigs(on, parseProjectConfig({ backgroundTools: false })).backgroundTools).toBe(false);
		expect(mergeConfigs(off, parseProjectConfig({ backgroundTools: true })).backgroundTools).toBe(false);
	});
});
