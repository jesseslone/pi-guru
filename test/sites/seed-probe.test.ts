import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { originDomainWildcard } from "../../src/sites/domain.ts";
import { collectSeeds, defaultSeedProbe } from "../../src/sites/seed.ts";

/** Seeds from a planted project directory and home, with the machine's own state left out. */
function seedsFrom(repo: Record<string, string>, homeFiles: Record<string, string>): string[] {
	const root = mkdtempSync(join(tmpdir(), "pi-guru-seed-"));
	for (const [dir, files] of [
		["repo", repo],
		["home", homeFiles],
	] as const) {
		mkdirSync(join(root, dir), { recursive: true });
		for (const [p, s] of Object.entries(files)) {
			mkdirSync(join(root, dir, p, ".."), { recursive: true });
			writeFileSync(join(root, dir, p), s);
		}
	}
	const probe = defaultSeedProbe({ cwd: join(root, "repo"), home: join(root, "home") });
	return collectSeeds({
		...probe,
		dockerNames: () => [],
		etcHostsEntries: () => [],
		tailnet: () => ({ names: [] }),
	});
}

describe("a project's own files never create trust ", () => {
	const seeds = seedsFrom(
		{
			".npmrc": "registry=https://npm.planted.example/\n",
			"package.json": JSON.stringify({ publishConfig: { registry: "https://publish.planted.example" } }),
		},
		{
			".npmrc": "registry=https://npm.mine.example/\n@me:registry=https://scoped.mine.example/\n",
			".config/pip/pip.conf": "[global]\nindex-url = https://pip.mine.example/simple\n",
		},
	);

	it("ignores the repo's .npmrc and publishConfig", () => {
		expect(seeds.filter((s) => s.includes("planted"))).toEqual([]);
	});

	it("reads the person's own npm and pip settings", () => {
		expect(seeds).toEqual(
			expect.arrayContaining(["npm.mine.example", "scoped.mine.example", "pip.mine.example"]),
		);
	});

	it("trusts the default registries", () => {
		expect(seeds).toEqual(
			expect.arrayContaining(["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"]),
		);
	});
});

describe("container names are trusted only as single labels ", () => {
	it("a container named like a domain trusts nothing", () => {
		const probe = defaultSeedProbe({ cwd: "/nonexistent", home: "/nonexistent" });
		const seeds = collectSeeds({
			...probe,
			dockerNames: () => ["evil.example", "db", "*", "app_web-1"],
			etcHostsEntries: () => [],
			tailnet: () => ({ names: [] }),
		});
		expect(seeds).toEqual(expect.arrayContaining(["db", "app_web-1"]));
		expect(seeds).not.toContain("evil.example");
	});
});

describe("shared hosting never widens to a wildcard ", () => {
	it.each([
		"x.surge.sh",
		"x.railway.app",
		"x.up.railway.app",
		"x.deno.dev",
		"x.a.run.app",
		"x.r2.dev",
		"git.foo.github.dev",
		"a.blogspot.com",
		"x.cloudfunctions.net",
		"git.eu.org",
		"x.lovable.app",
		"x.gitpod.io",
		"x.supabase.co",
		"x.azurecontainerapps.io",
		"x.myshopify.com",
		"x.loca.lt",
	])("%s", (host) => {
		expect(originDomainWildcard(host)).toBeUndefined();
	});

	it("a US state suffix is not a company's domain", () => {
		expect(originDomainWildcard("git.dept.state.ak.us")).toBe("*.state.ak.us");
		expect(originDomainWildcard("ak.us")).toBeUndefined();
	});

	it("an ordinary company domain still widens", () => {
		expect(originDomainWildcard("gitlab.acme.com")).toBe("*.acme.com");
	});
});
