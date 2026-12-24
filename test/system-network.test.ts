/** The proxy and certificates a computer is set up with, by its owner or an administrator. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { addCertificates, useSystemCertificates } from "../src/network/certificates.ts";
import {
	type Env,
	exceptions,
	MAC_SCRIPT,
	proxiesInUse,
	type Run,
	serversIn,
	useSystemProxy,
} from "../src/network/proxy.ts";
import { collectSeeds } from "../src/sites/seed.ts";

const never: Run = () => {
	throw new Error("nothing should be run");
};
const answer =
	(answers: [RegExp, string][]): Run =>
	(file, args) => {
		const hit = answers.find(([re]) => re.test([file, ...args].join(" ")));
		if (!hit) throw new Error("not found");
		return hit[1];
	};

describe("a proxy given by the person", () => {
	it.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "ALL_PROXY"])("%s wins", (name) => {
		const env: Env = { [name]: "http://mine:1" };
		expect(useSystemProxy([], env, "win32", never)).toEqual({});
		expect(env).toEqual({ [name]: "http://mine:1" });
		expect(proxiesInUse(env)).toEqual(["http://mine:1"]);
	});
});

describe("Windows", () => {
	const registry = (more: string): [RegExp, string] => [/reg\.exe query HKCU\\Software\\Microsoft/, more];
	it("a proxy, with an inside model server reached directly", () => {
		const env: Env = {};
		const r = useSystemProxy(
			["http://llm:8080/v1"],
			env,
			"win32",
			answer([
				registry(
					"    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    proxy.corp:8080\r\n    ProxyOverride    REG_SZ    *.corp;10.*;<local>\r\n",
				),
				[/powershell\.exe/, "http://proxy.corp:8080/\r\nhttp://proxy.corp:8080/\r\nDIRECT\r\n"],
			]),
		);
		expect(r.problem).toBeUndefined();
		expect(env).toEqual({
			HTTPS_PROXY: "http://proxy.corp:8080",
			HTTP_PROXY: "http://proxy.corp:8080",
			NO_PROXY: "localhost,127.0.0.1,::1,.corp,llm",
		});
	});
	it("a proxy script set by policy", () => {
		const env: Env = {};
		const run = answer([
			[
				/reg\.exe query HKLM\\Software\\Policies/,
				"    AutoConfigURL    REG_SZ    http://wpad.corp/p.pac\r\n",
			],
			[/powershell\.exe/, "http://p.corp:81/\r\nhttp://p.corp:81/\r\n"],
		]);
		expect(useSystemProxy([], env, "win32", run).proxy).toBe("http://p.corp:81");
	});
	it("none: PowerShell is not started and nothing changes", () => {
		const env: Env = {};
		expect(
			useSystemProxy([], env, "win32", answer([registry("    ProxyEnable    REG_DWORD    0x0\r\n")])),
		).toEqual({});
		expect(env).toEqual({});
	});
	it("says so when the settings can't be read", () => {
		const run = answer([registry("    ProxyEnable    REG_DWORD    0x1\r\n")]);
		expect(useSystemProxy([], {}, "win32", run).problem).toMatch(/could not be read/);
	});
	it("a model address can't break out of the command", () => {
		let script = "";
		useSystemProxy(["http://a/';calc;'"], {}, "win32", (file, args) => {
			if (/reg\.exe$/.test(file)) return "ProxyEnable    REG_DWORD    0x1";
			script = args.at(-1) ?? "";
			return "DIRECT\nDIRECT\nDIRECT";
		});
		expect(script).toContain("'http://a/'';calc;'''");
	});
});

describe("macOS", () => {
	const kinds = (...hosts: (string | undefined)[]) =>
		JSON.stringify(
			hosts.map((h) =>
				h ? { type: "kCFProxyTypeHTTPS", host: h, port: 8080 } : { type: "kCFProxyTypeNone" },
			),
		);
	it("a proxy with exceptions", () => {
		const env: Env = {};
		const run = answer([
			[
				/scutil/,
				"<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n  }\n  HTTPSEnable : 1\n}",
			],
			[/osascript/, kinds("p.corp", undefined, undefined)],
		]);
		useSystemProxy(["http://llmbox:8000/v1"], env, "darwin", run);
		expect(env).toEqual({
			HTTPS_PROXY: "http://p.corp:8080",
			NO_PROXY: "localhost,127.0.0.1,::1,.local,llmbox",
		});
	});
	it("none", () => {
		const env: Env = {};
		expect(useSystemProxy([], env, "darwin", answer([[/scutil/, "HTTPSEnable : 0"]]))).toEqual({});
		expect(env).toEqual({});
	});
	it("a SOCKS proxy is not used, and it says so", () => {
		const r = useSystemProxy([], {}, "darwin", answer([[/scutil/, "  SOCKSEnable : 1"]]));
		expect(r.problem).toMatch(/SOCKS/);
	});
	it.runIf(process.platform === "darwin")("macOS itself answers, also for a proxy script", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-guru-pac-"));
		const pac = join(dir, "p.pac");
		writeFileSync(
			pac,
			'function FindProxyForURL(u, h) { return isPlainHostName(h) ? "DIRECT" : "PROXY p.corp:81"; }',
		);
		const ask = (settings: object) =>
			JSON.parse(
				execFileSync(
					"/usr/bin/osascript",
					[
						"-l",
						"JavaScript",
						"-e",
						MAC_SCRIPT,
						JSON.stringify(settings),
						"https://a.example/",
						"http://llmbox/",
					],
					{ encoding: "utf8" },
				),
			).map((a: { host?: string }) => a.host);
		expect(ask({ ProxyAutoConfigEnable: 1, ProxyAutoConfigURLString: `file://${pac}` })).toEqual([
			"p.corp",
			undefined,
		]);
		expect(ask({ HTTPSEnable: 1, HTTPSProxy: "q.corp", HTTPSPort: 8080 })).toEqual(["q.corp", undefined]);
		expect(ask({})).toEqual([undefined, undefined]);
		rmSync(dir, { recursive: true });
	});
});

describe("Linux", () => {
	const gnome = (mode: string) =>
		answer([
			[
				/gsettings/,
				`org.gnome.system.proxy mode '${mode}'\norg.gnome.system.proxy ignore-hosts ['localhost', '10.0.0.0/8', '*.corp']\norg.gnome.system.proxy.http host 'p.corp'\norg.gnome.system.proxy.http port 8080\norg.gnome.system.proxy.https host 'p.corp'\norg.gnome.system.proxy.https port 8443\n`,
			],
		]);
	it("GNOME's proxy and its exceptions", () => {
		const env: Env = { DISPLAY: ":0" };
		useSystemProxy(["http://10.1.2.3/v1", "https://api.example/"], env, "linux", gnome("manual"));
		expect(env.HTTPS_PROXY).toBe("http://p.corp:8443");
		expect(env.HTTP_PROXY).toBe("http://p.corp:8080");
		expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1,.corp,10.1.2.3");
	});
	it("a script can't be run there, and it says so", () => {
		expect(useSystemProxy([], { DISPLAY: ":0" }, "linux", gnome("auto")).problem).toMatch(/script/);
	});
	it("no desktop, no question", () => {
		expect(useSystemProxy([], {}, "linux", never)).toEqual({});
	});
});

it("the proxy in use is a trusted site, by its name only", () => {
	const none = () => [];
	const seeds = collectSeeds({
		gitRemoteUrls: none,
		registryUrls: none,
		providerEndpoint: () => undefined,
		dockerNames: none,
		etcHostsEntries: none,
		sshConfigHosts: none,
		tailnet: () => ({ names: [] }),
		proxies: () => proxiesInUse({ HTTPS_PROXY: "http://me:secret@proxy.corp:8080" }),
	});
	expect(seeds).toContain("proxy.corp");
	expect(seeds.join()).not.toContain("secret");
});

describe("lists", () => {
	it("exceptions with no NO_PROXY form are left out", () => {
		expect(exceptions(["*.A.corp", "<local>", "10.*", "10.0.0.0/8", "host", "", "http://x"])).toEqual([
			".a.corp",
			"host",
			"x",
		]);
	});
	it("model servers are read from models.json", () => {
		expect(serversIn('{"a":{"baseUrl": "http://llm:1/v1"},"b":{"baseUrl":"$X"}}')).toEqual([
			"http://llm:1/v1",
		]);
	});
});

describe("certificates", () => {
	const list = (certs: string[]) => new Set(certs.map((c) => c.replace(/\s/g, "")));
	const inUse = () => list(tls.getCACertificates("default"));
	const before = tls.getCACertificates("default");
	afterEach(() => tls.setDefaultCACertificates(before));
	it("are added to Node's own, never in place of them", () => {
		const kept = before.slice(1);
		tls.setDefaultCACertificates(kept);
		addCertificates([before[0]]);
		expect(inUse()).toEqual(list(before));
	});
	it("the computer's list is in use once ready", async () => {
		await useSystemCertificates();
		const now = inUse();
		expect([...list(before)].every((c) => now.has(c))).toBe(true);
		expect([...list(tls.getCACertificates("system"))].every((c) => now.has(c))).toBe(true);
	}, 60_000);
});

// Changes the machine's own proxy setting, so only on a throwaway one.
describe.runIf(process.platform === "win32" && process.env.GITHUB_ACTIONS)("Windows itself", () => {
	const KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
	const reg = (...args: string[]) => execFileSync("reg", args, { stdio: "ignore" });
	afterEach(() => {
		reg("add", KEY, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "0", "/f");
	});
	it("its proxy, with its exceptions", () => {
		reg("add", KEY, "/v", "ProxyServer", "/t", "REG_SZ", "/d", "proxy.corp:8080", "/f");
		reg("add", KEY, "/v", "ProxyOverride", "/t", "REG_SZ", "/d", "*.corp;10.*;<local>", "/f");
		reg("add", KEY, "/v", "ProxyEnable", "/t", "REG_DWORD", "/d", "1", "/f");
		const env: Env = { SystemRoot: process.env.SystemRoot };
		expect(useSystemProxy(["http://llm:1/", "http://10.1.2.3/", "https://api.example/"], env)).toEqual({
			proxy: "http://proxy.corp:8080",
			problem: undefined,
		});
		expect(env.HTTPS_PROXY).toBe("http://proxy.corp:8080");
		expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1,.corp,llm,10.1.2.3");
	});
});
