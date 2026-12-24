/**
 * The proxy this computer is set to use. pi reads a proxy from the environment or its own `httpProxy`
 * setting only, so one set by an administrator or in the system settings would be missed. This asks the
 * system and fills in `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`, as pi does for its setting. A proxy
 * the person already gave always wins.
 *
 * The system answers per address (it may have an exception list, or a script that decides), and the
 * variables hold one proxy. So it is asked about an outside address and about every model server the
 * person configured, and the servers it reaches directly go into `NO_PROXY`.
 */

import { execFileSync } from "node:child_process";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;
/** Runs a program and returns what it printed; throws when it fails. */
export type Run = (file: string, args: string[], timeout: number) => string;

export interface SystemProxy {
	/** For each address asked about: its proxy, or undefined when it is reached directly. */
	proxies: (string | undefined)[];
	/** Names the system reaches directly, as `NO_PROXY` writes them. */
	direct: string[];
	/** Set when there is a proxy that can't be used, in words for the person. */
	problem?: string;
}

export interface ProxyChange {
	proxy?: string;
	problem?: string;
}

const OUTSIDE = ["https://example.com/", "http://example.com/"];
const LOOPBACK = ["localhost", "127.0.0.1", "::1"];
const HINT = "If pi can't connect, set \"httpProxy\" in pi's settings.";

const runProgram: Run = (file, args, timeout) =>
	execFileSync(file, args, {
		encoding: "utf8",
		timeout,
		stdio: ["ignore", "pipe", "ignore"],
		windowsHide: true,
	});

/** Fill in the proxy variables from the system's settings, unless some are there already. */
export function useSystemProxy(
	modelServers: readonly string[],
	env: Env = process.env,
	platform: NodeJS.Platform = process.platform,
	run: Run = runProgram,
): ProxyChange {
	if (Object.entries(env).some(([k, v]) => /^(?:https?|all)_proxy$/i.test(k) && v)) return {};
	const urls = [...OUTSIDE, ...modelServers];
	let found: SystemProxy | undefined;
	try {
		if (platform === "win32") found = windowsProxy(urls, env, run);
		else if (platform === "darwin") found = macProxy(urls, run);
		else if (platform === "linux") found = linuxProxy(urls, env, run);
	} catch {
		return { problem: `The proxy settings of this computer could not be read. ${HINT}` };
	}
	if (!found) return {};
	const [secure, plain, ...servers] = found.proxies;
	if (!secure && !plain) return { problem: found.problem };
	if (secure) env.HTTPS_PROXY = secure;
	if (plain) env.HTTP_PROXY = plain;
	const key = env.no_proxy ? "no_proxy" : "NO_PROXY";
	const direct = modelServers.filter((_, i) => !servers[i]).flatMap((u) => hostOf(u) ?? []);
	const given = (env[key] ?? "").split(/[\s,]+/).filter(Boolean);
	env[key] = [...new Set([...given, ...LOOPBACK, ...found.direct, ...direct])].join(",");
	return { proxy: secure ?? plain, problem: found.problem };
}

/** The proxies in the environment, which the person or their administrator chose. */
export function proxiesInUse(env: Env = process.env): string[] {
	return Object.entries(env).flatMap(([k, v]) => (/^(?:https?|all)_proxy$/i.test(k) && v ? [v] : []));
}

/** The servers named by `baseUrl` in pi's `models.json`. */
export function serversIn(modelsJson: string): string[] {
	const urls = [...modelsJson.matchAll(/"baseUrl"\s*:\s*"(https?:\/\/[^"\s]{1,500})"/g)].map((m) => m[1]);
	return [...new Set(urls)].filter((u) => hostOf(u) !== undefined).slice(0, 50);
}

function hostOf(url: string): string | undefined {
	try {
		return new URL(url).hostname.replace(/^\[|\]$/g, "") || undefined;
	} catch {
		return undefined;
	}
}

/** `host:port` or a URL as a proxy URL; undefined for a kind pi can't use. */
function proxyUrl(text: string): string | undefined {
	const t = text.trim();
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `http://${t}`);
		return /^https?:$/.test(url.protocol) && url.hostname ? url.href.replace(/\/$/, "") : undefined;
	} catch {
		return undefined;
	}
}

/** An exception list as `NO_PROXY` writes it. Ranges and patterns it has no form for are left out. */
export function exceptions(list: readonly string[]): string[] {
	return list
		.map((e) =>
			e
				.trim()
				.toLowerCase()
				.replace(/^[a-z]+:\/\//, "")
				.replace(/^\*(?=\.)/, ""),
		)
		.filter((e) => e !== "" && !/[*<>/\s,;]/.test(e));
}

const SOCKS = `This computer uses a SOCKS proxy, which pi can't use. ${HINT}`;

// --- Windows ---------------------------------------------------------------

const SETTINGS = "Microsoft\\Windows\\CurrentVersion\\Internet Settings";
const WINDOWS_KEYS = [
	`HKCU\\Software\\${SETTINGS}`,
	`HKLM\\Software\\${SETTINGS}`,
	`HKCU\\Software\\Policies\\${SETTINGS}`,
	`HKLM\\Software\\Policies\\${SETTINGS}`,
];

/** Windows works out policy, exceptions and proxy scripts itself; the registry only says if there is any. */
function windowsProxy(urls: string[], env: Env, run: Run): SystemProxy | undefined {
	const system = join(env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows", "System32");
	const settings = WINDOWS_KEYS.map((key) => {
		try {
			return run(join(system, "reg.exe"), ["query", key], 3000);
		} catch {
			return ""; // most computers have no policy key
		}
	}).join("\n");
	if (!/ProxyEnable\s+REG_DWORD\s+0x0*1\b|AutoConfigURL\s+REG_\w+\s+\S/i.test(settings)) return undefined;
	const quoted = urls.map((u) => `'${u.replaceAll("'", "''")}'`).join(",");
	const script = `$ErrorActionPreference='Stop';$p=[Net.WebRequest]::GetSystemWebProxy();foreach($u in @(${quoted})){$a=$p.GetProxy([Uri]$u);if($a -eq $null -or $p.IsBypassed([Uri]$u)){'DIRECT'}else{$a.AbsoluteUri}}`;
	const lines = run(
		join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
		["-NoProfile", "-NonInteractive", "-Command", script],
		15_000,
	)
		.trim()
		.split(/\r?\n/);
	if (lines.length !== urls.length) throw new Error("unexpected answer");
	const proxies = lines.map((l) => (l === "DIRECT" ? undefined : proxyUrl(l)));
	const overrides = [...settings.matchAll(/ProxyOverride\s+REG_SZ\s+(.*)/gi)].flatMap((m) => m[1].split(";"));
	const socks = !proxies[0] && /ProxyServer\s+REG_SZ\s+.*socks=/i.test(settings);
	return { proxies, direct: exceptions(overrides), problem: socks ? SOCKS : undefined };
}

// --- macOS -----------------------------------------------------------------

/** Asks macOS which proxy each address uses, running the proxy script if one is set. */
export const MAC_SCRIPT = `function run(argv) {
	ObjC.import("Foundation");
	ObjC.import("CFNetwork");
	ObjC.bindFunction("CFNetworkCopySystemProxySettings", ["id", []]);
	ObjC.bindFunction("CFNetworkCopyProxiesForURL", ["id", ["id", "id"]]);
	ObjC.bindFunction("CFNetworkCopyProxiesForAutoConfigurationScript", ["id", ["id", "id", "void *"]]);
	const settings = argv[0] ? $(JSON.parse(argv[0])) : $.CFNetworkCopySystemProxySettings();
	const scripts = {};
	const load = (at) => (scripts[at] ??= $.NSString.stringWithContentsOfURLEncodingError($.NSURL.URLWithString(at), 4, null));
	return JSON.stringify(argv.slice(1).map((address) => {
		const url = $.NSURL.URLWithString(address);
		let first = ObjC.deepUnwrap($.CFNetworkCopyProxiesForURL(url, settings))[0];
		if (/AutoConfiguration/.test(first.kCFProxyTypeKey)) {
			const inline = first.kCFProxyAutoConfigurationJavaScriptKey;
			const script = inline ? $(inline) : load(ObjC.deepUnwrap($.CFNetworkCopyProxiesForURL(url, settings).objectAtIndex(0).objectForKey("kCFProxyAutoConfigurationURLKey").absoluteString));
			first = ObjC.deepUnwrap($.CFNetworkCopyProxiesForAutoConfigurationScript(script, url, null))[0];
		}
		return { type: first.kCFProxyTypeKey, host: first.kCFProxyHostNameKey, port: first.kCFProxyPortNumberKey };
	}));
}`;

function macProxy(urls: string[], run: Run): SystemProxy | undefined {
	const settings = run("/usr/sbin/scutil", ["--proxy"], 3000);
	const on = (key: string) => new RegExp(`\\b${key}\\s*:\\s*1\\b`).test(settings);
	if (!on("HTTPSEnable") && !on("HTTPEnable") && !on("ProxyAutoConfigEnable")) {
		if (on("SOCKSEnable")) return { proxies: [], direct: [], problem: SOCKS };
		return undefined;
	}
	const answer = JSON.parse(
		run("/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_SCRIPT, "", ...urls], 15_000),
	) as { type: string; host?: string; port?: number }[];
	if (answer.length !== urls.length) throw new Error("unexpected answer");
	const proxies = answer.map(({ type, host, port }) =>
		/HTTPS?$/.test(type) && host
			? proxyUrl(`${isIP(host) === 6 ? `[${host}]` : host}:${port || 80}`)
			: undefined,
	);
	const listed = /ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/.exec(settings)?.[1] ?? "";
	return {
		proxies,
		direct: exceptions([...listed.matchAll(/^\s*\d+\s*:\s*(\S+)/gm)].map((m) => m[1])),
		problem: /SOCKS/.test(answer[0].type) ? SOCKS : undefined,
	};
}

// --- Linux -----------------------------------------------------------------

/** GNOME keeps a proxy outside the environment. Elsewhere on Linux the variables are the setting. */
function linuxProxy(urls: string[], env: Env, run: Run): SystemProxy | undefined {
	if (!env.DBUS_SESSION_BUS_ADDRESS && !env.DISPLAY && !env.WAYLAND_DISPLAY) return undefined;
	let text: string;
	try {
		text = run("gsettings", ["list-recursively", "org.gnome.system.proxy"], 3000);
	} catch {
		return undefined; // not GNOME
	}
	const value = (schema: string, key: string) =>
		new RegExp(`^org\\.gnome\\.system\\.proxy${schema} ${key} (.*)$`, "m")
			.exec(text)?.[1]
			.replace(/^'|'$/g, "") ?? "";
	const mode = value("", "mode");
	if (mode === "auto")
		return {
			proxies: [],
			direct: [],
			problem: `This computer finds its proxy with a script, which pi-guru can't run on Linux. ${HINT}`,
		};
	if (mode !== "manual") return undefined;
	const of = (kind: string) => {
		const host = value(`\\.${kind}`, "host");
		const port = value(`\\.${kind}`, "port");
		return host && port !== "0" ? proxyUrl(`${host}:${port}`) : undefined;
	};
	const ignored = [...value("", "ignore-hosts").matchAll(/'([^']*)'/g)].map((m) => m[1]);
	const [http, https] = [of("http"), of("https")];
	return {
		proxies: urls.map((u) =>
			isExcepted(hostOf(u) ?? "", ignored) ? undefined : /^https:/i.test(u) ? https : http,
		),
		direct: exceptions(ignored),
		problem: !http && !https && value("\\.socks", "host") ? SOCKS : undefined,
	};
}

function isExcepted(host: string, list: readonly string[]): boolean {
	const family = isIP(host) === 6 ? "ipv6" : "ipv4";
	return list.some((entry) => {
		const e = entry.trim().toLowerCase();
		const range = /^([\d.]+|[\da-f:]+)\/(\d{1,3})$/.exec(e);
		if (range) {
			if (!isIP(host)) return false;
			try {
				const block = new BlockList();
				block.addSubnet(range[1], Number(range[2]), isIP(range[1]) === 6 ? "ipv6" : "ipv4");
				return block.check(host, family);
			} catch {
				return false;
			}
		}
		const name = e.replace(/^\*?\./, "");
		return host === name || (name !== "" && host.endsWith(`.${name}`));
	});
}
