/**
 * Seeding the trusted site list: the destinations trusted without asking, gathered once
 * at session start. Two kinds:
 *
 *   - **live** — read fresh each session: git remotes of the current repo, package registries, the
 *     configured provider endpoint, running Docker container / compose service names, the tailnet.
 *   - **snapshot** — `/etc/hosts` and `~/.ssh/config`, read once at session start. A later *edit* to
 *     either file gets its own prompt and never grows the trusted set within the session (the guard
 *     in `extract.ts` / the pipeline), so re-reading them mid-session is deliberately not done.
 *
 * `collectSeeds` is pure over an injected {@link SeedProbe}, so tests need no real git/docker/
 * tailscale. The live probe (`defaultSeedProbe`) is best-effort: every source is wrapped so a
 * missing tool or unreadable file simply contributes nothing.
 *
 * Private ranges (10/8, 172.16/12, 192.168/16) are deliberately **not** seeded — they are opt-in
 * only (the person adds them explicitly), never trusted by default.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { proxiesInUse } from "../network/proxy.ts";
import { originDomainWildcard } from "./domain.ts";
import { normalizeHost } from "./normalize.ts";
import { LOOPBACK_SEEDS } from "./trust.ts";

/** The detected tailnet: a MagicDNS suffix and the bare machine names in it. */
export interface TailnetInfo {
	/** The MagicDNS suffix, e.g. `example.ts.net` (no leading dot). */
	suffix?: string;
	/** Bare MagicDNS machine names (self + peers). */
	names: string[];
}

/** Ambient facts the seed collector reads. Injected so tests need no real environment. */
export interface SeedProbe {
	/** URLs of the current repo's git remotes. */
	gitRemoteUrls(): string[];
	/**
	 * Registry URLs: the well-known defaults and the person's own npm and pip settings. Never from the
	 * project's files, which whoever wrote the repository chose .
	 */
	registryUrls(): string[];
	/** The configured pi provider endpoint, if any. */
	providerEndpoint(): string | undefined;
	/** Running Docker container names and compose service names. */
	dockerNames(): string[];
	/** Host names from `/etc/hosts` (snapshot). */
	etcHostsEntries(): string[];
	/** `Host` / `HostName` entries from the ssh config (snapshot). */
	sshConfigHosts(): string[];
	/** The detected tailnet. */
	tailnet(): TailnetInfo;
	/** The proxies pi itself connects through. */
	proxies?(): string[];
}

/** One seeded trust pattern and where it came from, for `/sites`. */
export interface SeedEntry {
	pattern: string;
	reason: string;
}

/**
 * Collect the seed trust patterns from a probe. Always includes the loopback built-in. URLs are
 * reduced to their host; Docker names, hosts-file names, ssh patterns, and tailnet names are taken
 * as-is (lowercased); a tailnet suffix becomes a `*.<suffix>` wildcard. Deduplicated.
 */
export function collectSeeds(probe: SeedProbe): string[] {
	return collectSeedEntries(probe).map((e) => e.pattern);
}

/**
 * {@link collectSeeds} with a reason per pattern. A git remote host also seeds `*.<its registrable
 * domain>`  — a company's git host and its APIs share a domain — except for a shared-hosting
 * or platform domain, an IP, or a bare suffix, where only the exact host is trusted. Only git
 * remotes widen: they are configured by the person, not planted in project files.
 */
export function collectSeedEntries(probe: SeedProbe): SeedEntry[] {
	const out = new Map<string, string>();
	const add = (pattern: string, reason: string) => {
		if (!out.has(pattern)) out.set(pattern, reason);
	};
	for (const p of LOOPBACK_SEEDS) add(p, "loopback");

	const addHostOf = (url: string, reason: string): string | undefined => {
		const d = normalizeHost(url);
		if (d) add(d.ascii, reason);
		return d?.ascii;
	};
	const addPattern = (p: string, reason: string) => {
		const t = p.trim().toLowerCase();
		if (t !== "" && t !== "*") add(t, reason);
	};

	for (const u of safe(probe.gitRemoteUrls)) {
		const host = addHostOf(u, "git remote");
		const wide = host ? originDomainWildcard(host) : undefined;
		if (host && wide) add(wide, `same domain as git remote ${host}`);
	}
	for (const u of safe(probe.registryUrls)) addHostOf(u, "package registry");
	const provider = tryValue(probe.providerEndpoint);
	if (provider) addHostOf(provider, "model provider");
	for (const u of safe(() => probe.proxies?.() ?? [])) addHostOf(u, "network proxy");
	// A project picks its container names, so one that looks like a domain (`evil.example`) is not trusted.
	for (const n of safe(probe.dockerNames)) if (/^[\w-]+$/.test(n)) addPattern(n, "Docker");
	for (const n of safe(probe.etcHostsEntries)) addPattern(n, "/etc/hosts");
	for (const h of safe(probe.sshConfigHosts)) addPattern(h, "ssh config");

	const tn = tryValue(probe.tailnet) ?? { names: [] };
	if (tn.suffix) addPattern(`*.${tn.suffix.replace(/^\./, "")}`, "tailnet");
	for (const n of tn.names) addPattern(n, "tailnet");

	return [...out].map(([pattern, reason]) => ({ pattern, reason }));
}

/** `/sites` lines: the seeds grouped by reason, in collection order. */
export function describeSeeds(entries: readonly SeedEntry[]): string[] {
	const groups = new Map<string, string[]>();
	for (const e of entries) {
		const g = groups.get(e.reason);
		if (g) g.push(e.pattern);
		else groups.set(e.reason, [e.pattern]);
	}
	return [...groups].map(([reason, patterns]) => `  ${reason}: ${patterns.join(", ")}`);
}

function safe(fn: () => string[]): string[] {
	try {
		return fn() ?? [];
	} catch {
		return [];
	}
}

function tryValue<T>(fn: () => T): T | undefined {
	try {
		return fn();
	} catch {
		return undefined;
	}
}

// ── Pure parsers (tested directly) ────────────────────────────────────────────────────────────

/** Host names from `/etc/hosts` text: every token after the address on each non-comment line. */
export function parseEtcHosts(text: string): string[] {
	const names: string[] = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.split("#")[0].trim();
		if (line === "") continue;
		const tokens = line.split(/\s+/);
		// tokens[0] is the IP; the rest are host names.
		for (const name of tokens.slice(1)) {
			if (name && name.toLowerCase() !== "localhost") names.push(name.toLowerCase());
		}
	}
	return [...new Set(names)];
}

/**
 * `Host` patterns and `HostName` values from ssh config text. Negated (`!pattern`) and the bare
 * `*` catch-all are skipped — neither is a concrete trusted host.
 */
export function parseSshConfigHosts(text: string): string[] {
	const out: string[] = [];
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line === "" || line.startsWith("#")) continue;
		const m = /^(host|hostname)\s+(\S.*)$/i.exec(line);
		if (!m) continue;
		for (const tok of m[2].split(/\s+/)) {
			const t = tok.trim().toLowerCase();
			if (t === "" || t === "*" || t.startsWith("!")) continue;
			out.push(t);
		}
	}
	return [...new Set(out)];
}

/**
 * Parse `tailscale status --json` into a {@link TailnetInfo}: the `MagicDNSSuffix` and the bare
 * `HostName` of self and every peer. Returns empty info on anything unparseable.
 */
export function parseTailscaleStatus(json: string): TailnetInfo {
	let data: unknown;
	try {
		data = JSON.parse(json);
	} catch {
		return { names: [] };
	}
	if (!data || typeof data !== "object") return { names: [] };
	const obj = data as Record<string, unknown>;
	const suffixRaw = obj.MagicDNSSuffix;
	const suffix = typeof suffixRaw === "string" && suffixRaw.trim() !== "" ? suffixRaw.trim() : undefined;
	const names = new Set<string>();
	const addHostName = (node: unknown) => {
		if (node && typeof node === "object") {
			const h = (node as Record<string, unknown>).HostName;
			if (typeof h === "string" && h.trim() !== "") names.add(h.trim().toLowerCase());
		}
	};
	addHostName(obj.Self);
	const peers = obj.Peer;
	if (peers && typeof peers === "object") {
		for (const peer of Object.values(peers as Record<string, unknown>)) addHostName(peer);
	}
	return { suffix, names: [...names] };
}

// ── Live probe (best-effort; not unit-tested — every source is wrapped) ─────────────────────────

/** Options for the live probe. `cwd` is the repo root; `home` the user's home directory. */
export interface SeedProbeOptions {
	cwd: string;
	home?: string;
	/** The provider endpoint, supplied by the extension from pi's model registry when known. */
	providerEndpoint?: string;
}

/** Run a command, returning stdout, or "" on any failure (missing tool, non-zero exit, timeout). */
function run(cmd: string, args: string[], cwd?: string): string {
	try {
		return execFileSync(cmd, args, {
			cwd,
			encoding: "utf8",
			timeout: 2000,
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return "";
	}
}

function readFileOr(path: string, fallback = ""): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return fallback;
	}
}

/** Where the package managers go when nothing else is configured. */
const DEFAULT_REGISTRIES = [
	"registry.npmjs.org",
	"registry.yarnpkg.com",
	"pypi.org",
	"files.pythonhosted.org",
	"index.crates.io",
	"static.crates.io",
	"proxy.golang.org",
	"sum.golang.org",
	"rubygems.org",
];

const PIP_CONFIGS = [".config/pip/pip.conf", ".pip/pip.conf", "Library/Application Support/pip/pip.conf"];

/** The live seed probe: best-effort reads of git/npm/docker/hosts/ssh/tailscale. */
export function defaultSeedProbe(opts: SeedProbeOptions): SeedProbe {
	const home = opts.home ?? homedir();
	return {
		gitRemoteUrls() {
			const out = run("git", ["-C", opts.cwd, "remote", "-v"]);
			const urls = new Set<string>();
			for (const line of out.split("\n")) {
				const m = /^\S+\s+(\S+)\s+\(/.exec(line.trim());
				if (m) urls.add(m[1]);
			}
			return [...urls];
		},
		registryUrls() {
			const urls = [...DEFAULT_REGISTRIES];
			for (const line of readFileOr(join(home, ".npmrc")).split("\n")) {
				const m = /^\s*(?:@[\w.-]+:)?registry\s*=\s*(\S+)/i.exec(line);
				if (m) urls.push(m[1]);
			}
			for (const conf of PIP_CONFIGS) {
				for (const m of readFileOr(join(home, conf)).matchAll(/^[ \t]*(?:extra-)?index-url\s*=\s*(\S+)/gim)) {
					urls.push(m[1]);
				}
			}
			return urls;
		},
		proxies: () => proxiesInUse(),
		providerEndpoint() {
			return opts.providerEndpoint;
		},
		dockerNames() {
			const names = new Set<string>();
			for (const n of run("docker", ["ps", "--format", "{{.Names}}"]).split("\n")) {
				if (n.trim()) names.add(n.trim());
			}
			for (const n of run("docker", ["ps", "--format", '{{.Label "com.docker.compose.service"}}']).split(
				"\n",
			)) {
				if (n.trim()) names.add(n.trim());
			}
			return [...names];
		},
		etcHostsEntries() {
			return parseEtcHosts(readFileOr("/etc/hosts"));
		},
		sshConfigHosts() {
			return parseSshConfigHosts(readFileOr(join(home, ".ssh", "config")));
		},
		tailnet() {
			return parseTailscaleStatus(run("tailscale", ["status", "--json"]));
		},
	};
}
