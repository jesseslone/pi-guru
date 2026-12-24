import { mkdtempSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addSiteToConfig, loadEffectiveConfig, setJudgeInConfig, setLevelInConfig } from "../src/config.ts";

const fresh = () => join(mkdtempSync(join(tmpdir(), "pi-guru-broken-")), "pi-guru.json");
const BROKEN = '{"judgeMode":"advise","hardDeny":["terraform"],"deniedSites":["evil.example"],}';

describe("an unreadable global config never loosens anything (#35 M3)", () => {
	it.each([BROKEN, "", "[]", "null", '"advise"'])("falls back to the strictest settings: %j", (text) => {
		const path = fresh();
		writeFileSync(path, text);
		const problems: string[] = [];
		const c = loadEffectiveConfig(path, undefined, false, (p) => problems.push(p));
		expect(c).toMatchObject({
			judgeMode: "advise",
			judgeThreshold: "low",
			readOnlyTools: [],
			trustedSites: [],
		});
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain(path);
	});

	it("keeps the last good settings when there were some", () => {
		const path = fresh();
		writeFileSync(
			path,
			JSON.stringify({ judgeMode: "off", hardDeny: ["terraform"], deniedSites: ["evil.example"] }),
		);
		loadEffectiveConfig(path);
		writeFileSync(path, BROKEN);
		expect(loadEffectiveConfig(path)).toMatchObject({
			judgeMode: "off",
			hardDeny: ["terraform"],
			deniedSites: ["evil.example"],
		});
	});

	it("keeps the last good settings when the file vanishes mid-session", () => {
		const path = fresh();
		writeFileSync(path, JSON.stringify({ judgeMode: "advise", hardDeny: ["terraform"] }));
		loadEffectiveConfig(path);
		unlinkSync(path);
		expect(loadEffectiveConfig(path)).toMatchObject({ judgeMode: "advise", hardDeny: ["terraform"] });
	});

	it("still gives a fresh install the defaults, with nothing to report", () => {
		const problems: string[] = [];
		const c = loadEffectiveConfig(fresh(), undefined, false, (p) => problems.push(p));
		expect(c).toMatchObject({ judgeMode: "auto", judgeThreshold: "medium" });
		expect(problems).toEqual([]);
	});

	it("reads a file that starts with a byte-order mark", () => {
		const path = fresh();
		writeFileSync(path, `\uFEFF${JSON.stringify({ judgeMode: "off" })}`);
		expect(loadEffectiveConfig(path).judgeMode).toBe("off");
	});

	it("reads settings in any letter case, and takes the strict value for one it does not know", () => {
		const path = fresh();
		writeFileSync(path, JSON.stringify({ judgeMode: "Advise", judgeThreshold: "Low" }));
		expect(loadEffectiveConfig(path)).toMatchObject({ judgeMode: "advise", judgeThreshold: "low" });
		writeFileSync(
			path,
			JSON.stringify({
				judgeMode: "strict",
				judgeThreshold: "lowest",
				reconsiderLevel: "all",
				unattendedRiskyLimit: 0,
			}),
		);
		const problems: string[] = [];
		expect(loadEffectiveConfig(path, undefined, false, (p) => problems.push(p))).toMatchObject({
			judgeMode: "advise",
			judgeThreshold: "low",
			reconsiderLevel: "medium",
			unattendedRiskyLimit: 1,
		});
		expect(problems.join("\n")).toMatch(/judgeMode[\s\S]*judgeThreshold[\s\S]*reconsiderLevel/);
	});

	it("reports a hard-deny rule that cannot be used", () => {
		const path = fresh();
		writeFileSync(path, JSON.stringify({ hardDeny: ["(terraform|tofu", "(a+)+", "ok"] }));
		const problems: string[] = [];
		loadEffectiveConfig(path, undefined, false, (p) => problems.push(p));
		expect(problems).toHaveLength(2);
		expect(problems[0]).toContain("(terraform|tofu");
	});
});

describe("a broken config file is never overwritten in place (#35 M3)", () => {
	it("is backed up before an explicit /judge change, which keeps the strict settings", () => {
		const path = fresh();
		writeFileSync(path, BROKEN);
		loadEffectiveConfig(path);
		setJudgeInConfig(path, "auto", "low");
		const backup = readdirSync(join(path, "..")).find((f) => f.startsWith("pi-guru.json.broken-"));
		expect(readFileSync(join(path, "..", backup as string), "utf8")).toBe(BROKEN);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			judgeMode: "auto",
			judgeThreshold: "low",
		});
	});

	it("keeps last good hard denies and sites through a /judge change", () => {
		const path = fresh();
		writeFileSync(path, JSON.stringify({ hardDeny: ["terraform"], deniedSites: ["evil.example"], mine: 1 }));
		loadEffectiveConfig(path);
		writeFileSync(path, BROKEN);
		setJudgeInConfig(path, "advise", "low");
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			judgeMode: "advise",
			hardDeny: ["terraform"],
			deniedSites: ["evil.example"],
			mine: 1,
		});
	});

	it("does not loosen the judge when only the level is changed", () => {
		const path = fresh();
		writeFileSync(path, BROKEN);
		setLevelInConfig(path, "technical");
		expect(loadEffectiveConfig(path)).toMatchObject({
			level: "technical",
			judgeMode: "advise",
			judgeThreshold: "low",
		});
	});

	it("is left alone by a remembered site", () => {
		const path = fresh();
		writeFileSync(path, BROKEN);
		addSiteToConfig(path, "deniedSites", "bad.example");
		expect(readFileSync(path, "utf8")).toBe(BROKEN);
	});

	it("writes through a link to the real file", () => {
		const real = fresh();
		writeFileSync(real, "{}");
		const link = fresh();
		symlinkSync(real, link);
		setJudgeInConfig(link, "off", "low");
		expect(JSON.parse(readFileSync(real, "utf8"))).toMatchObject({ judgeMode: "off" });
	});
});
