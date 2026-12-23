import { describe, expect, it } from "vitest";
import {
	collectSeedEntries,
	collectSeeds,
	describeSeeds,
	parseEtcHosts,
	parseSshConfigHosts,
	parseTailscaleStatus,
	type SeedProbe,
	type TailnetInfo,
} from "../../src/sites/seed.ts";

const emptyProbe: SeedProbe = {
	gitRemoteUrls: () => [],
	registryUrls: () => [],
	providerEndpoint: () => undefined,
	dockerNames: () => [],
	etcHostsEntries: () => [],
	sshConfigHosts: () => [],
	tailnet: () => ({ names: [] }),
};

function probe(over: Partial<SeedProbe>): SeedProbe {
	return { ...emptyProbe, ...over };
}

describe("collectSeeds", () => {
	it("always includes the loopback built-in", () => {
		const seeds = collectSeeds(emptyProbe);
		expect(seeds).toContain("localhost");
		expect(seeds).toContain("127.0.0.0/8");
		expect(seeds).toContain("::1");
	});

	it("reduces git remote and registry URLs to their host", () => {
		const seeds = collectSeeds(
			probe({
				gitRemoteUrls: () => ["git@github.com:owner/repo.git", "https://gitlab.example.com/g/r.git"],
				registryUrls: () => ["https://registry.example.org/"],
			}),
		);
		expect(seeds).toContain("github.com");
		expect(seeds).toContain("gitlab.example.com");
		expect(seeds).toContain("registry.example.org");
	});

	it("includes the provider endpoint host", () => {
		expect(collectSeeds(probe({ providerEndpoint: () => "https://api.provider.example/v1" }))).toContain(
			"api.provider.example",
		);
	});

	it("takes docker, hosts, and ssh names as-is", () => {
		const seeds = collectSeeds(
			probe({
				dockerNames: () => ["web", "db"],
				etcHostsEntries: () => ["internal.example"],
				sshConfigHosts: () => ["appbox", "*.lab.example"],
			}),
		);
		expect(seeds).toEqual(
			expect.arrayContaining(["web", "db", "internal.example", "appbox", "*.lab.example"]),
		);
	});

	it("turns a tailnet suffix into a wildcard and adds bare names", () => {
		const tn: TailnetInfo = { suffix: "example.ts.net", names: ["laptop", "server"] };
		const seeds = collectSeeds(probe({ tailnet: () => tn }));
		expect(seeds).toContain("*.example.ts.net");
		expect(seeds).toContain("laptop");
		expect(seeds).toContain("server");
	});

	it("never seeds private ranges by default", () => {
		const seeds = collectSeeds(emptyProbe);
		expect(seeds).not.toContain("10.0.0.0/8");
		expect(seeds).not.toContain("192.168.0.0/16");
	});

	it("survives a throwing probe source", () => {
		const seeds = collectSeeds(
			probe({
				dockerNames: () => {
					throw new Error("docker not running");
				},
			}),
		);
		expect(seeds).toContain("localhost");
	});
});

describe("collectSeedEntries — domain of the git origin ", () => {
	it("trusts hosts sharing the registrable domain of a git remote, with a reason", () => {
		const entries = collectSeedEntries(probe({ gitRemoteUrls: () => ["git@git.acme.example:team/app.git"] }));
		expect(entries).toContainEqual({ pattern: "git.acme.example", reason: "git remote" });
		const wide = entries.find((e) => e.pattern === "*.acme.example");
		expect(wide?.reason).toMatch(/same domain as git remote git\.acme\.example/);
		expect(collectSeeds(probe({ gitRemoteUrls: () => ["https://git.acme.example/t/a.git"] }))).toContain(
			"*.acme.example",
		);
	});

	it("trusts only the exact host for a platform remote", () => {
		const seeds = collectSeeds(probe({ gitRemoteUrls: () => ["git@github.com:owner/repo.git"] }));
		expect(seeds).toContain("github.com");
		expect(seeds.filter((s) => s.startsWith("*."))).toEqual([]);
	});

	it("does not widen registries, the provider endpoint, or hosts-file names", () => {
		const seeds = collectSeeds(
			probe({
				registryUrls: () => ["https://npm.acme.example/"],
				providerEndpoint: () => "https://api.provider.example/v1",
				etcHostsEntries: () => ["box.lan.example"],
			}),
		);
		expect(seeds.filter((s) => s.startsWith("*."))).toEqual([]);
	});

	it("labels every seed with where it came from", () => {
		const entries = collectSeedEntries(
			probe({ registryUrls: () => ["https://registry.example.org/"], dockerNames: () => ["web"] }),
		);
		expect(entries).toContainEqual({ pattern: "registry.example.org", reason: "package registry" });
		expect(entries).toContainEqual({ pattern: "web", reason: "Docker" });
		expect(entries).toContainEqual({ pattern: "localhost", reason: "loopback" });
	});
});

describe("describeSeeds", () => {
	it("groups seeds by reason for /sites, keeping the domain-of-origin reason visible", () => {
		const lines = describeSeeds(
			collectSeedEntries(
				probe({ gitRemoteUrls: () => ["git@git.acme.example:t/a.git"], dockerNames: () => ["web"] }),
			),
		);
		expect(lines).toContain("  git remote: git.acme.example");
		expect(lines).toContain("  same domain as git remote git.acme.example: *.acme.example");
		expect(lines).toContain("  Docker: web");
		expect(lines).toContain("  loopback: localhost, 127.0.0.0/8, ::1");
	});
});

describe("parseEtcHosts", () => {
	it("collects host names, dropping comments and localhost", () => {
		const text = [
			"# a comment",
			"127.0.0.1 localhost",
			"10.0.0.5 build.internal ci.internal",
			"",
			"   ",
		].join("\n");
		expect(parseEtcHosts(text)).toEqual(["build.internal", "ci.internal"]);
	});

	it("strips a trailing inline comment", () => {
		expect(parseEtcHosts("192.168.1.2 printer # the office printer")).toEqual(["printer"]);
	});
});

describe("parseSshConfigHosts", () => {
	it("collects Host patterns and HostName values, skipping * and negations", () => {
		const text = [
			"Host appbox",
			"  HostName app.example.com",
			"Host *.lab.example !secret.lab.example",
			"Host *",
			"  ForwardAgent yes",
		].join("\n");
		const hosts = parseSshConfigHosts(text);
		expect(hosts).toEqual(expect.arrayContaining(["appbox", "app.example.com", "*.lab.example"]));
		expect(hosts).not.toContain("*");
		expect(hosts).not.toContain("!secret.lab.example");
	});
});

describe("parseTailscaleStatus", () => {
	it("reads the suffix and bare host names", () => {
		const json = JSON.stringify({
			MagicDNSSuffix: "example.ts.net",
			Self: { HostName: "laptop" },
			Peer: { k1: { HostName: "server" }, k2: { HostName: "pi" } },
		});
		const tn = parseTailscaleStatus(json);
		expect(tn.suffix).toBe("example.ts.net");
		expect(tn.names.sort()).toEqual(["laptop", "pi", "server"]);
	});

	it("returns empty info on junk", () => {
		expect(parseTailscaleStatus("not json")).toEqual({ names: [] });
		expect(parseTailscaleStatus("")).toEqual({ names: [] });
	});
});
