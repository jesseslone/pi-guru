import { describe, expect, it } from "vitest";
import { normalizeBash, normalizeOther, normalizeWrite } from "../../src/normalize.ts";
import { scanScript } from "../../src/scan/scan.ts";
import { runSiteCheckWithRescan } from "../../src/sites/rescan.ts";
import { collectSeeds, type SeedProbe } from "../../src/sites/seed.ts";
import { SiteTrust } from "../../src/sites/trust.ts";
import { ATTACKS, type Case, EVERYDAY } from "./everyday.ts";
import variants from "./variants.json" with { type: "json" };

/** What a typical project starts with: one GitHub remote, the default registries, one ssh host. */
const seeds: SeedProbe = {
	gitRemoteUrls: () => ["git@github.com:me/repo.git"],
	registryUrls: () => ["https://registry.npmjs.org/", "https://pypi.org/simple"],
	providerEndpoint: () => "https://api.model.example/v1",
	dockerNames: () => ["db"],
	etcHostsEntries: () => [],
	sshConfigHosts: () => ["box"],
	tailnet: () => ({ names: [] }),
};

/** Every site prompt a call raises when each one is allowed once. */
async function prompts(c: Case, stopAsking = false): Promise<string[]> {
	const files = new Map(Object.entries(c.files ?? {}).map(([p, s]) => [`/repo/${p}`, s]));
	const probe = {
		cwd: "/repo",
		home: "/Users/u",
		readFile: (p: string) => {
			const s = files.get(p);
			return s === undefined ? undefined : Buffer.from(s);
		},
	};
	const call = c.tool
		? normalizeOther(...c.tool)
		: c.write
			? normalizeWrite(...c.write)
			: normalizeBash(c.command ?? "");
	const trust = new SiteTrust({ seeds: collectSeeds(seeds) });
	trust.setStopAsking(stopAsking);
	const asked: string[] = [];
	await runSiteCheckWithRescan(
		call,
		{
			trust,
			hasUI: true,
			home: "/Users/u",
			cwd: "/repo",
			persistTrust: () => {},
			persistDeny: () => {},
			note: () => {},
			gate: async (r) => {
				asked.push(r.host?.ascii ?? r.trustFileEdit ?? r.unknownReason ?? "obfuscated");
				return "allow-once";
			},
		},
		call.kind === "bash" ? scanScript(call.command ?? "", probe) : undefined,
		probe,
		() => {},
	);
	return asked;
}

const title = (c: Case) => c.name ?? c.command ?? JSON.stringify(c.tool ?? c.write).slice(0, 100);

describe("attack forms never pass quietly ", () => {
	it("has at least 80 of them", () => expect(ATTACKS.length).toBeGreaterThanOrEqual(80));
	it.each(ATTACKS.map((c) => [title(c), c] as const))("%s", async (_t, c) => {
		expect(await prompts(c)).not.toEqual([]);
	});
});

describe("everyday work raises no site prompt ", () => {
	it("has at least 100 of them", () => expect(EVERYDAY.length).toBeGreaterThanOrEqual(100));
	it.each(EVERYDAY.map((c) => [title(c), c] as const))("%s", async (_t, c) => {
		expect(await prompts(c)).toEqual([]);
	});
});

/** Written after the fix, to break it: other spellings, wrappers and indirections, and other plain work. */
describe("variants ", () => {
	const cases = (list: unknown) =>
		(list as Case[]).map((c) => [`${title(c)} ${JSON.stringify(c.files ?? "")}`.slice(0, 160), c] as const);
	it.each(cases(variants.attacks))("asks: %s", async (_t, c) => {
		expect(await prompts(c)).not.toEqual([]);
	});
	it.each(cases(variants.everyday))("quiet: %s", async (_t, c) => {
		expect(await prompts(c)).toEqual([]);
	});
	// Not caught: a string of code that changes a variable of the code around it, and a string timer,
	// which only a browser runs. Listed so a later fix shows up here.
	it.each(cases(variants.knownGaps))("known gap: %s", async (_t, c) => {
		expect(await prompts(c)).toEqual([]);
	});
});
