/**
 * Where a command connects: one entry per network tool, saying which of its arguments name
 * a host. An argument in a network position is a host even without a scheme (`curl example.com/x`,
 * `ssh box`); one that can't be read makes the target unknown. A command with no entry is still
 * searched for full URLs, and {@link LOCAL} lists the ones whose URLs are only text.
 */

import { onDrive } from "../disk-path.ts";
import { upTo } from "../linear.ts";
import { type Arg, arg, isOpaque, toArg, toText } from "../shell/argv.ts";
import { type FlagSpec, type Flags, has, readFlags, valuesOf } from "../shell/flags.ts";
import type { ShellCommand } from "../shell/walk.ts";
import { GIT_COMMAND_KEY } from "../shell/wrappers.ts";
import { OPAQUE, readHost } from "../sites/normalize.ts";
import type { Cmd, View } from "./engine.ts";
import { hostToolTargets, unlistedTargets } from "./network-tools.ts";

/** What the tools report to. */
export interface Report {
	/** A token in a network position: a URL or `[user@]host[:port][/path]`. */
	target(token: Arg | string, tool: string): void;
	/** Text that may contain full URLs. */
	urls(text: string): void;
	unknown(reason: string): void;
	/** Shell text the command runs here. */
	shell(text: string): void;
	argv(args: Arg[]): void;
	wrote(path: string): void;
	/** Files in the working tree may differ from what is on disk now. */
	treeChanged(by: string): void;
	/** Something shaped like a host, given to a tool nobody knows. */
	mention(host: string, tool: string): void;
}

type Tool = (args: Arg[], out: Report, cmd: Cmd) => void;

/** Commands that only handle text or local files: a URL in their arguments is not a connection. */
export const LOCAL = new Set(
	`: [ [[ test true false echo printf cat tac head tail less more bat grep egrep fgrep zgrep rg ag ack sed gsed
	awk gawk mawk nawk cut tr sort uniq wc nl paste column fold fmt comm diff cmp delta tee ls eza exa tree stat file
	touch mkdir rmdir rm mv cp ln install chmod chown chgrp basename dirname realpath readlink pwd which type whence
	whereis date cal sleep seq expr bc jq yq fx tar zip unzip gzip gunzip bzip2 xz zstd 7z base64 base32 xxd od hexdump
	strings md5 md5sum shasum sha1sum sha256sum b2sum cksum uname hostname whoami id groups env printenv set unset
	shift read return exit break continue wait jobs fg bg kill pkill pgrep ps top htop lsof df du free uptime history
	alias unalias hash umask ulimit clear tput stty man info help say pbcopy pbpaste cksum split csplit patch
	dd truncate mktemp trap let shopt complete compgen getopts prettier eslint biome tsc shellcheck shfmt ruff black
	mypy flake8 isort pylint pyright gofmt rustfmt clang-format codespell markdownlint cspell cloc tokei vi vim nvim
	nano emacs code subl`.split(/\s+/),
);

/** Report `[user@]host:path` operands of scp and rsync; anything else is a local path. */
function remotePath(a: Arg, tool: string, out: Report): void {
	const t = a.text;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
		out.target(a, tool);
		return;
	}
	if (/^[./~]/.test(t) || onDrive(t) || t.startsWith("\\\\")) return;
	const colon = t.startsWith("[") || t.includes("@[") ? t.indexOf(":", t.indexOf("]")) : t.indexOf(":");
	const slash = t.indexOf("/");
	if (colon > 0 && (slash === -1 || colon < slash)) {
		const left = t.slice(0, colon);
		out.target(left.slice(left.lastIndexOf("@") + 1), tool);
	} else if (t === OPAQUE || (isOpaque(a) && slash === -1 && !/\.\w+$/.test(t))) {
		out.unknown(`${tool} copies to or from a place only known at run time`);
	}
}

/** Options that name a proxy, or send the request somewhere other than the URL says. */
const CURL_HOSTS = [
	"proxy",
	"x",
	"preproxy",
	"proxy1.0",
	"socks4",
	"socks4a",
	"socks5",
	"socks5-hostname",
	"doh-url",
	"dns-servers",
	"ipfs-gateway",
	"url",
];

const CURL: FlagSpec = {
	abbreviates: true,
	short: "AbcCdDeEFHKmoPQrtTuUwxXyYz",
	long: `abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config connect-timeout connect-to
	continue-at cookie cookie-jar create-file-mode crlfile curves data data-ascii data-binary data-raw data-urlencode
	delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url dump-header ech egd-file engine etag-compare
	etag-save expect100-timeout form form-string ftp-account ftp-alternative-to-user ftp-method ftp-port ftp-ssl-ccc-mode
	happy-eyeballs-timeout-ms haproxy-clientip header hostpubmd5 hostpubsha256 hsts interface ip-tos ipfs-gateway json
	keepalive-cnt keepalive-time key key-type krb libcurl limit-rate local-port login-options mail-auth mail-from
	mail-rcpt max-filesize max-redirs max-time netrc-file noproxy oauth2-bearer output output-dir parallel-max pass
	pinnedpubkey preproxy proto proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type
	proxy-ciphers proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey proxy-service-name
	proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 pubkey quote random-file
	range rate referer request request-target resolve retry retry-delay retry-max-time sasl-authzid service-name socks4
	socks4a socks5 socks5-gssapi-service socks5-hostname speed-limit speed-time stderr telnet-option tftp-blksize
	time-cond tls-max tls13-ciphers tlsauthtype tlspassword tlsuser trace trace-ascii trace-config unix-socket
	upload-file url url-query user user-agent variable vlan-priority write-out`.split(/\s+/),
};

/** What a curl command sends out of a file or its input, and what else it is given. */
export function curlSends(args: Arg[]): { flag: string; value: string }[] {
	const out: { flag: string; value: string }[] = [];
	for (const { name, value } of readFlags(args, CURL).flags) {
		const flag = name.length === 1 ? `-${name}` : `--${name}`;
		const v = value?.text;
		if (v === undefined) continue;
		if (name === "T" || name === "upload-file") out.push({ flag, value: v });
		else if (/^(?:d|data|data-ascii|data-binary|json)$/.test(name)) {
			if (v.startsWith("@")) out.push({ flag, value: v.slice(1) });
			else if (isOpaque(v)) out.push({ flag, value: "" });
		} else if (name === "data-urlencode") {
			const m = /^[^=@]*@(.+)$/.exec(v);
			if (m) out.push({ flag, value: m[1] });
			else if (isOpaque(v)) out.push({ flag, value: "" });
		} else if (name === "F" || name === "form") {
			const m = /^[^=]*=[@<]([^;]+)/.exec(v);
			if (m) out.push({ flag, value: m[1] });
		}
	}
	return out;
}

/** Every host a command names, as text; `undefined` among them for one that can't be read. */
export function hostsNamed(name: string, cmd: Cmd): (string | undefined)[] {
	const found: (string | undefined)[] = [];
	const read = (token: string): void => {
		const r = readHost(token);
		found.push(r.kind === "host" ? r.host.ascii : undefined);
	};
	toolTargets(name, cmd, {
		target: (t) => read(typeof t === "string" ? t : t.text),
		unknown: () => found.push(undefined),
		urls() {},
		shell() {},
		argv() {},
		wrote() {},
		treeChanged() {},
		mention() {},
	});
	return found;
}

const LOOPBACK = /^(?:localhost|[\w.-]+\.localhost|127(?:\.\d{1,3}){3}|::1|0\.0\.0\.0)$/;

/** Does it connect to this machine and nowhere else, as far as its own words say? */
export function onlyHere(c: ShellCommand): boolean {
	const argv = [arg(c.name), ...c.args.map(toArg)];
	const env = Object.entries(c.env).map(([name, v]) => ({ name, value: toText(v[0] ?? "") }));
	const hosts = hostsNamed(c.name, { argv, env, state: { place: "here", stdin: { kind: "none" } } as View });
	return hosts.length > 0 && hosts.every((h) => h !== undefined && LOOPBACK.test(h));
}

const curl: Tool = (args, out) => {
	const f = readFlags(args, CURL);
	for (const v of valuesOf(f, ...CURL_HOSTS)) for (const one of v.text.split(",")) out.target(one, "curl");
	if (valuesOf(f, "K", "config").length > 0) out.unknown("curl reads its options from a file");
	// `--resolve host:port:addr` and `--connect-to h:p:host:port` send a trusted name elsewhere.
	for (const v of valuesOf(f, "resolve")) {
		const addresses = v.text.replace(/^[+-]?[^:]*:[^:]*:?/, "");
		for (const one of addresses.split(",")) if (one !== "") out.target(one, "curl");
	}
	for (const v of valuesOf(f, "connect-to")) {
		const to = /^(?:\[[^\]]*\]|[^:]*):[^:]*:(.*)$/.exec(v.text)?.[1];
		if (to === undefined) out.unknown("curl connects somewhere other than its URL says");
		else if (!/^:?\d*$/.test(to)) out.target(to, "curl");
	}
	for (const o of f.operands) out.target(o, "curl");
	for (const v of valuesOf(f, "o", "output", "D", "dump-header", "c", "cookie-jar")) out.wrote(v.text);
	if (has(f, "O", "remote-name", "remote-name-all", "J")) {
		for (const o of f.operands) out.wrote(lastSegment(o.text));
	}
};

const lastSegment = (url: string): string => upTo(url, /[?#]/).split("/").pop() || OPAQUE;

const WGET: FlagSpec = {
	short: "aABDeiIloOPQRtTUwX",
	long: `append-output output-file input-file base config tries output-document start-pos timeout dns-timeout
	connect-timeout read-timeout limit-rate wait waitretry quota bind-address dns-servers prefer-family user password
	directory-prefix cut-dirs default-page header compression max-redirect proxy-user proxy-password referer save-headers
	user-agent post-data post-file method body-data body-file local-encoding remote-encoding load-cookies save-cookies
	secure-protocol certificate private-key ca-certificate ca-directory level accept reject accept-regex reject-regex
	domains exclude-domains include-directories exclude-directories execute progress report-speed`.split(/\s+/),
};

const wget: Tool = (args, out) => {
	const f = readFlags(args, WGET);
	if (has(f, "i", "input-file")) out.unknown("wget reads its URLs from a file");
	if (has(f, "config")) out.unknown("wget reads its options from a file");
	for (const v of valuesOf(f, "e", "execute")) {
		const proxy = /_proxy\s*=\s*(\S+)/i.exec(v.text);
		if (proxy) out.target(proxy[1], "wget");
		else if (isOpaque(v)) out.unknown("wget takes an option only known at run time");
	}
	for (const v of valuesOf(f, "dns-servers", "B", "base")) out.target(v, "wget");
	for (const o of f.operands) out.target(o, "wget");
	const saved = valuesOf(f, "O", "output-document");
	for (const v of saved) out.wrote(v.text);
	if (saved.length === 0) {
		const dir = valuesOf(f, "P", "directory-prefix")[0]?.text;
		for (const o of f.operands) out.wrote((dir ? `${dir}/` : "") + lastSegment(o.text));
	}
};

const HTTPIE: FlagSpec = {
	short: "aAops",
	long: [
		"auth",
		"auth-type",
		"output",
		"print",
		"style",
		"session",
		"session-read-only",
		"proxy",
		"timeout",
		"verify",
		"cert",
		"cert-key",
		"format-options",
		"pretty",
		"max-redirects",
		"raw",
		"boundary",
		"ssl",
		"ciphers",
		"default-scheme",
		"response-charset",
		"response-mime",
	],
};

const httpie: Tool = (args, out) => {
	const f = readFlags(args, HTTPIE);
	for (const v of valuesOf(f, "proxy")) out.target(v.text.replace(/^[a-z]+:(?=[a-z]+:\/\/)/i, ""), "http");
	const [first, second] = f.operands;
	const url = first && /^[A-Z]+$/.test(first.text) && second ? second : first;
	// `:3000/path` is this machine.
	if (url && !/^:(?:\d|\/|$)/.test(url.text)) out.target(url, "http");
};

const SSH: FlagSpec = { short: "BbcDEeFIiJLlmOopQRSWwP", stop: true };

/** `-o Name=value` options shared by ssh, scp, sftp and friends. */
function sshOptions(f: Flags, tool: string, out: Report): void {
	for (const v of valuesOf(f, "o")) {
		const m = /^\s*(\w+)\s*[=\s]\s*([\s\S]*)$/.exec(v.text);
		const name = m?.[1].toLowerCase();
		if (!m || !name) {
			if (isOpaque(v)) out.unknown(`${tool} takes an option only known at run time`);
		} else if (name === "proxycommand" || name === "localcommand" || name === "knownhostscommand") {
			if (m[2].toLowerCase() !== "none") out.shell(m[2].replace(/%[a-zA-Z]/g, OPAQUE));
		} else if (name === "proxyjump") jumps(m[2], tool, out);
		else if (name === "hostname") out.target(m[2], tool);
		else if (name === "include") out.unknown(`${tool} reads its options from a file`);
	}
	if (tool !== "ssh-keyscan") for (const v of valuesOf(f, "J")) jumps(v.text, tool, out);
	if (
		valuesOf(f, "F").some((v) => !/^(?:\/dev\/null|none)$/.test(v.text) && !/\/\.ssh\/config$/.test(v.text))
	)
		out.unknown(`${tool} reads its options from another config file`);
}

function jumps(list: string, tool: string, out: Report): void {
	if (list.toLowerCase() !== "none") for (const hop of list.split(",")) out.target(hop, tool);
}

const ssh: Tool = (args, out, cmd) => {
	const f = readFlags(args, SSH);
	sshOptions(f, "ssh", out);
	for (const v of valuesOf(f, "W")) out.target(v, "ssh");
	// ssh takes options after the host as well.
	const [host, ...rest] = f.operands;
	if (!host) return;
	out.target(host, "ssh");
	const after = readFlags(rest, SSH);
	sshOptions(after, "ssh", out);
	if (after.operands.length === 0) return;
	cmd.state.place = "remote";
	out.shell(after.operands.map((a) => a.text).join(" "));
	cmd.state.place = "here";
};

const scp: Tool = (args, out) => {
	const f = readFlags(args, { short: "cDFiJloPSX" });
	sshOptions(f, "scp", out);
	for (const v of valuesOf(f, "S")) out.shell(v.text);
	for (const o of f.operands) remotePath(o, "scp", out);
	const to = f.operands.at(-1);
	if (f.operands.length > 1 && to && (!to.text.includes(":") || onDrive(to.text))) out.wrote(to.text);
};

const sftp: Tool = (args, out) => {
	const f = readFlags(args, { short: "BbcDFiJloPRsSX" });
	sshOptions(f, "sftp", out);
	const host = f.operands[0];
	if (host) out.target(/^\w+:\/\//.test(host.text) ? host : host.text.replace(/^([^:[]*):.*/, "$1"), "sftp");
};

const RSYNC: FlagSpec = {
	short: "efBTM",
	long: `rsh rsync-path exclude include exclude-from include-from files-from filter backup-dir suffix chmod chown usermap groupmap block-size max-delete max-size min-size partial-dir timeout contimeout temp-dir compare-dest copy-dest link-dest compress-choice compress-level skip-compress address port sockopts out-format log-file log-file-format password-file bwlimit stop-after stop-at write-batch only-write-batch read-batch protocol iconv checksum-seed checksum-choice remote-option info debug modify-window`.split(
		" ",
	),
};

const rsync: Tool = (args, out) => {
	const f = readFlags(args, RSYNC);
	for (const v of valuesOf(f, "e", "rsh")) out.shell(v.text);
	for (const o of f.operands) remotePath(o, "rsync", out);
	const to = f.operands.at(-1);
	if (f.operands.length > 1 && to && (!to.text.includes(":") || onDrive(to.text))) out.wrote(to.text);
};

const nc: Tool = (args, out) => {
	const f = readFlags(args, {
		short: "pswiXxOITqecGmMDVPgLA",
		long: [
			"proxy",
			"proxy-type",
			"proxy-auth",
			"source-port",
			"source",
			"wait",
			"idle-timeout",
			"exec",
			"sh-exec",
			"lua-exec",
		],
	});
	for (const v of valuesOf(f, "x", "proxy")) out.target(v, "nc");
	for (const v of valuesOf(f, "e", "c", "exec", "sh-exec")) out.shell(v.text);
	if (has(f, "l", "listen", "U")) return;
	const host = f.operands.find((o) => !/^\d+(?:-\d+)?$/.test(o.text));
	if (host) out.target(host, "nc");
	else if (f.operands.length > 1) out.target(f.operands[0], "nc");
};

/** The first operand, or every operand, is a host or URL. */
const operands =
	(spec: FlagSpec, which: "first" | "all", tool: string, extra: string[] = []): Tool =>
	(args, out) => {
		const f = readFlags(args, spec);
		for (const v of valuesOf(f, ...extra)) out.target(v, tool);
		for (const o of which === "first" ? f.operands.slice(0, 1) : f.operands) out.target(o, tool);
	};

const BUILT_NAME = "looks up a name built at run time (a lookup can carry data out)";

/** DNS record types, classes and options that sit among the names given to `dig` and `drill`. */
const RECORD_TYPE =
	/^(?:a|aaaa|any|axfr|caa|cname|dnskey|ds|hinfo|https|ixfr(?:=\d+)?|mx|naptr|ns|nsec|nsec3|ptr|rrsig|soa|spf|srv|sshfp|svcb|tlsa|txt|in|ch|hs|type\d+)$/i;

/** A DNS lookup or probe: every operand leaves the machine as a name. */
const lookup =
	(tool: string, valueFlags: string[]): Tool =>
	(args, out) => {
		for (let i = 0; i < args.length; i++) {
			const a = args[i];
			const t = a.text;
			if (isOpaque(a)) {
				out.unknown(`${tool} ${BUILT_NAME}`);
				continue;
			}
			if (tool === "whois" && t === "-h") {
				if (args[i + 1]) out.target(args[++i], tool);
				continue;
			}
			if (t === "-f" && tool === "dig") out.unknown("dig reads its names from a file");
			if (tool === "dig" && (t === "-q" || t === "-x")) continue;
			if (t.startsWith("-")) {
				if (valueFlags.includes(t)) i++;
			} else if (t.startsWith("@")) out.target(t.slice(1), tool);
			else if (!t.startsWith("+") && !/^\d+$/.test(t) && !RECORD_TYPE.test(t)) out.target(t, tool);
		}
	};

const PING_FLAGS = [
	"-c",
	"-i",
	"-W",
	"-w",
	"-s",
	"-t",
	"-I",
	"-l",
	"-p",
	"-Q",
	"-S",
	"-M",
	"-m",
	"-G",
	"-g",
	"-h",
	"-k",
	"-b",
	"-z",
	"-T",
];
const TRACE_FLAGS = ["-m", "-q", "-w", "-p", "-f", "-i", "-s", "-z", "-N", "-t", "-g", "-M", "-P", "-A"];

const getent: Tool = (args, out) => {
	const [db, ...names] = readFlags(args, { short: "s" }).operands;
	if (!db || !/^a?hosts(?:v[46])?$/.test(db.text)) return;
	for (const n of names) {
		if (isOpaque(n)) out.unknown(`getent ${BUILT_NAME}`);
		else out.target(n, "getent");
	}
};

const resolvectl =
	(tool: string): Tool =>
	(args, out) => {
		const { operands: ops } = readFlags(args, {
			short: "itcp",
			long: ["interface", "type", "class", "protocol"],
		});
		if (tool === "resolvectl" && ops[0]?.text !== "query") return;
		for (const n of tool === "resolvectl" ? ops.slice(1) : ops) {
			if (isOpaque(n)) out.unknown(`${tool} ${BUILT_NAME}`);
			else out.target(n, tool);
		}
	};

const openssl: Tool = (args, out) => {
	if (args[0]?.text === "ocsp") for (const a of args) out.urls(a.text);
	if (args[0]?.text !== "s_client") return;
	const f = readFlags(args.slice(1), {
		singleDash: true,
		long: [
			"connect",
			"host",
			"servername",
			"proxy",
			"port",
			"cert",
			"key",
			"CAfile",
			"CApath",
			"starttls",
			"alpn",
			"cipher",
			"verify",
		],
	});
	for (const v of valuesOf(f, "connect", "host", "servername", "proxy")) out.target(v, "openssl");
	for (const o of f.operands) out.target(o, "openssl");
};

/** socat address types whose first field is a remote host. */
const SOCAT_REMOTE =
	/^(tcp[46]?|udp[46]?|tcp[46]?-connect|udp[46]?-(?:connect|sendto|datagram)|openssl(?:-connect)?|ssl|sctp[46]?(?:-connect)?|dccp[46]?(?:-connect)?|socks4a?|socks5|proxy(?:-connect)?):([\s\S]+)$/i;

const socat: Tool = (args, out) => {
	for (const a of readFlags(args, { short: "bdLWltT" }).operands) {
		const run = /^(?:exec|system|shell):([\s\S]*)$/i.exec(a.text);
		if (run) out.shell(upTo(run[1], /,(?:pty|stderr|setsid|sigint|sane|ctty|raw|echo=\d)\b/i));
		if (a.text === OPAQUE) out.unknown("socat connects to an address only known at run time");
		const m = SOCAT_REMOTE.exec(a.text);
		if (!m) continue;
		const fields = m[2].split(",")[0].split(":");
		const hosts = /^(?:socks|proxy)/i.test(m[1]) ? fields.slice(0, 2) : fields.slice(0, 1);
		if (m[2].startsWith("[")) out.target(m[2].slice(0, m[2].indexOf("]") + 1), "socat");
		else for (const h of hosts) if (h !== "") out.target(h, "socat");
	}
};

/** Apply one git setting, from `-c key=value` or `git config key value`. One that is a command is run by the reader. */
function gitSetting(key: string, value: string, out: Report): void {
	const k = key.toLowerCase();
	const instead = /^url\.(.*)\.(?:push)?insteadof$/i.exec(key);
	if (instead) {
		gitRemote(arg(instead[1]), out);
	} else if (GIT_COMMAND_KEY.test(k)) return;
	else if (k === "core.hookspath" || k === "init.templatedir" || k.startsWith("include")) {
		if (value !== "/dev/null") out.unknown(`git ${k} makes later git commands run or read other files`);
	} else if (/^(?:http\.(?:.*\.)?proxy|https\.proxy|remote\..*\.proxy)$/.test(k)) {
		if (value !== "") out.target(value, "git");
	} else if (/^(?:remote|submodule|branch)\..*\.(?:url|pushurl|remote|pushremote)$/.test(k)) {
		gitRemote(arg(value), out);
	} else if (!/^user\./.test(k)) out.urls(value);
	else if (isOpaque(key)) out.unknown("git takes a setting only known at run time");
}

/** A repository argument: a URL, `[user@]host:path`, `ext::command`, a path, or a remote's name. */
function gitRemote(a: Arg, out: Report): void {
	const t = a.text;
	const helper = /^([a-z0-9]+)::([\s\S]*)$/i.exec(t);
	if (helper) {
		if (helper[1] !== "ext") gitRemote(arg(helper[2]), out);
	} else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) out.target(a, "git");
	else if (/^[./~]/.test(t)) return;
	else if (t === OPAQUE || (isOpaque(a) && t.startsWith(OPAQUE) && !/^\uE000[/\\]/.test(t)))
		out.unknown("git uses a repository address only known at run time");
	else remotePath(a, "git", out);
}

const GIT_CLONE = {
	short: "bcjou",
	long: [
		"branch",
		"origin",
		"config",
		"depth",
		"jobs",
		"upload-pack",
		"reference",
		"reference-if-able",
		"template",
		"separate-git-dir",
		"filter",
		"shallow-since",
		"shallow-exclude",
		"server-option",
		"bundle-uri",
		"revision",
	],
};
const GIT_SYNC = {
	short: "ojuXs",
	long: [
		"repo",
		"receive-pack",
		"exec",
		"push-option",
		"upload-pack",
		"depth",
		"deepen",
		"shallow-since",
		"shallow-exclude",
		"jobs",
		"server-option",
		"refmap",
		"negotiation-tip",
		"strategy",
		"strategy-option",
	],
};

/** Subcommands after which the files on disk may not be the ones the scan read. */
const GIT_CHANGES_FILES = new Set([
	"pull",
	"merge",
	"rebase",
	"cherry-pick",
	"revert",
	"am",
	"apply",
	"restore",
	"read-tree",
	"checkout-index",
]);

const git: Tool = (args, out) => {
	const top = readFlags(args, {
		short: "Cc",
		long: ["git-dir", "work-tree", "namespace", "super-prefix", "config-env"],
		stop: true,
	});
	for (const v of valuesOf(top, "c")) {
		const eq = v.text.indexOf("=");
		if (eq === -1 && isOpaque(v)) out.unknown("git takes a setting only known at run time");
		else
			gitSetting(v.text.slice(0, eq === -1 ? undefined : eq), eq === -1 ? "true" : v.text.slice(eq + 1), out);
	}
	if (has(top, "config-env")) out.unknown("git takes a setting from the environment");
	const sub = top.operands[0]?.text;
	const rest = top.operands.slice(1);
	if (sub === undefined) return;
	switch (sub) {
		case "clone": {
			const f = readFlags(rest, GIT_CLONE);
			for (const v of valuesOf(f, "c", "config")) gitSetting(...settingPair(v.text), out);
			for (const v of valuesOf(f, "bundle-uri")) out.target(v, "git");
			if (f.operands[0]) gitRemote(f.operands[0], out);
			return;
		}
		case "push":
		case "fetch":
		case "pull":
		case "ls-remote":
		case "fetch-pack":
		case "send-pack": {
			const f = readFlags(rest, GIT_SYNC);
			const remote = valuesOf(f, "repo")[0] ?? f.operands[0];
			// `fetch --multiple a b` names several.
			for (const r of has(f, "multiple") ? f.operands : remote ? [remote] : []) gitRemote(r, out);
			if (sub === "pull") out.treeChanged("git pull");
			return;
		}
		case "remote": {
			const f = readFlags(rest, { short: "tm" });
			if (/^(?:add|set-url)$/.test(f.operands[0]?.text ?? ""))
				for (const u of f.operands.slice(2)) gitRemote(u, out);
			return;
		}
		case "submodule": {
			const f = readFlags(rest, {
				short: "b",
				long: ["branch", "name", "reference", "depth", "jobs"],
				stop: false,
			});
			const action = f.operands[0]?.text;
			if (action === "add" && f.operands[1]) gitRemote(f.operands[1], out);
			if (action === "set-url" && f.operands[2]) gitRemote(f.operands[2], out);
			return;
		}
		case "config": {
			const f = readFlags(rest, {
				short: "ft",
				long: ["file", "blob", "type", "default", "comment", "value", "url"],
			});
			for (const v of valuesOf(f, "f", "file")) out.wrote(v.text);
			const ops = f.operands.map((o) => o.text);
			if (ops[0] === "set") ops.shift();
			if (ops.length >= 2 && !/^(?:get|unset|list)$/.test(ops[0])) gitSetting(ops[0], ops[1], out);
			return;
		}
		case "archive":
			for (const v of valuesOf(
				readFlags(rest, { short: "o", long: ["remote", "exec", "format", "output", "prefix"] }),
				"remote",
			))
				gitRemote(v, out);
			return;
		case "send-email":
			out.unknown("git send-email mails the patches out");
			return;
		case "checkout":
		case "switch": {
			const f = readFlags(rest, { short: "bBcC", long: ["orphan", "conflict", "create"] });
			// Creating a branch from here leaves the files alone.
			if (has(f, "b", "B", "c", "C", "create", "orphan") && f.operands.length === 0) return;
			break;
		}
		case "reset":
			if (rest.some((a) => a.text === "--hard" || a.text === "--merge" || a.text === "--keep"))
				out.treeChanged("git reset");
			return;
		case "stash":
			if (/^(?:pop|apply)$/.test(rest[0]?.text ?? "")) out.treeChanged("git stash");
			return;
	}
	if (GIT_CHANGES_FILES.has(sub) || sub === "checkout" || sub === "switch") out.treeChanged(`git ${sub}`);
};

function settingPair(text: string): [string, string] {
	const eq = text.indexOf("=");
	return eq === -1 ? [text, "true"] : [text.slice(0, eq), text.slice(eq + 1)];
}

const GH: FlagSpec = {
	short: "tbFHBlarRqTnmcfpdeLsSwjXPuo",
	long: `title body body-file head base label assignee reviewer repo jq template notes notes-file milestone project field
	raw-field header method input hostname host commit ref branch tag target limit state search author web-commit-signoff
	description homepage visibility gitignore license source remote team env org secret-type key-file subject reason
	workflow event status user created json cache preview dir pattern output file name filename message
	match-head-commit author-email discussion-category start-tag notes-start-tag clobber-name owner topic language
	sort order size extension`.split(/\s+/),
};

const gh: Tool = (args, out, cmd) => {
	const f = readFlags(args, GH);
	const [group, action, ...rest] = f.operands.map((o) => o.text);
	if (group === undefined || /^(?:config|alias|completion|help|version|status-check)$/.test(group)) return;
	const host =
		valuesOf(f, "hostname", "host")[0] ??
		cmd.env.filter((e) => e.name === "GH_HOST").map((e) => arg(e.value))[0];
	const repo = valuesOf(f, "R", "repo")[0]?.text.split("/");
	if (host) out.target(host, "gh");
	else if (repo?.length === 3) out.target(repo[0], "gh");
	else if (/^https?:\/\//i.test(action ?? "")) out.target(action ?? "", "gh");
	else if (
		group === "repo" &&
		action === "clone" &&
		/^(?:\w+:\/\/|[^/]+\/[^/]+\/|[^/]*:)/.test(rest[0] ?? "")
	) {
		if (/^[^/:]+\/[^/]+\/[^/]+$/.test(rest[0])) out.target(rest[0].split("/")[0], "gh");
		else gitRemote(arg(rest[0]), out);
	} else out.target("github.com", "gh");
	for (const r of rest) if (/^https?:\/\//i.test(r)) out.target(r, "gh");
	if (/^(?:pr|repo)$/.test(group) && /^(?:checkout|co|sync)$/.test(action ?? ""))
		out.treeChanged(`gh ${group} ${action}`);
};

/** The registry an image name points at, when it names one: `registry.example/img`, `localhost:5000/img`. */
export function imageRegistry(image: Arg, tool: string, out: Report): void {
	const t = image.text.replace(/^(?:docker|oci|docker-daemon|docker-archive|containers-storage):\/\//, "");
	if (t.startsWith(OPAQUE)) {
		// `$IMAGE` could name any registry; `$NAME:tag` too.
		out.unknown(`${tool} uses an image name only known at run time`);
		return;
	}
	const slash = t.indexOf("/");
	if (slash === -1) return;
	const first = t.slice(0, slash);
	if (/[.:]/.test(first) || first === "localhost" || isOpaque(first)) out.target(first, tool);
}

const DOCKER_TOP: FlagSpec = {
	short: "Hcl",
	long: [
		"host",
		"context",
		"config",
		"log-level",
		"tlscacert",
		"tlscert",
		"tlskey",
		"url",
		"connection",
		"identity",
		"namespace",
		"address",
	],
	stop: true,
};
const DOCKER_RUN: FlagSpec = {
	short: "aceghlmpuvw",
	long: `add-host annotation attach blkio-weight cap-add cap-drop cgroup-parent cgroupns cidfile cpu-period cpu-quota
	cpu-shares cpus cpuset-cpus cpuset-mems device device-cgroup-rule detach-keys dns dns-option dns-search domainname
	entrypoint env env-file expose gpus group-add health-cmd health-interval health-retries health-start-period
	health-timeout hostname ip ip6 ipc isolation kernel-memory label label-file link link-local-ip log-driver log-opt
	mac-address memory memory-reservation memory-swap memory-swappiness mount name network net network-alias oom-score-adj
	pid pids-limit platform publish pull restart runtime security-opt shm-size stop-signal stop-timeout storage-opt sysctl
	tmpfs ulimit user userns uts volume volume-driver volumes-from workdir index`.split(/\s+/),
	stop: true,
};
const DOCKER_BUILD: FlagSpec = {
	short: "ftco",
	long: [
		"file",
		"tag",
		"build-arg",
		"build-context",
		"cache-from",
		"cache-to",
		"platform",
		"target",
		"output",
		"progress",
		"network",
		"label",
		"secret",
		"ssh",
		"iidfile",
		"metadata-file",
		"builder",
		"add-host",
		"shm-size",
		"ulimit",
	],
};
const COMPOSE: FlagSpec = {
	short: "fp",
	long: ["file", "project-name", "project-directory", "env-file", "profile", "ansi", "parallel", "progress"],
	stop: true,
};

const docker =
	(tool: string): Tool =>
	(args, out, cmd) => {
		const top = readFlags(args, DOCKER_TOP);
		for (const v of valuesOf(top, "H", "host", "url", "address"))
			if (!v.text.startsWith("unix:")) out.target(v, tool);
		let [sub, ...rest] = top.operands;
		if (!sub) return;
		if (/^(?:container|image|buildx|builder|manifest)$/.test(sub.text) && rest[0]) [sub, ...rest] = rest;
		if (sub.text === "compose") {
			composeCommand(rest, out, cmd);
			return;
		}
		if (/^(?:run|create|exec)$/.test(sub.text)) {
			const f = readFlags(rest, DOCKER_RUN);
			const [target, ...inner] = f.operands;
			if (!target) return;
			// `--add-host name:address` sends a trusted name elsewhere.
			for (const v of valuesOf(f, "add-host")) {
				const address = v.text.replace(/^[^:=]*[:=]/, "");
				if (address !== "host-gateway") out.target(address, tool);
			}
			if (sub.text !== "exec") imageRegistry(target, tool, out);
			const entry = valuesOf(f, "entrypoint")[0];
			const env = valuesOf(f, "e", "env").flatMap((v) => {
				const eq = v.text.indexOf("=");
				return eq > 0 ? [{ name: v.text.slice(0, eq), value: v.text.slice(eq + 1) }] : [];
			});
			// An image named after a tool runs it: `docker run curlimages/curl example.com`.
			const image =
				target.text
					.replace(/[:@][^/]*$/, "")
					.split("/")
					.pop() ?? "";
			const isTool = sub.text !== "exec" && !entry && Object.hasOwn(TOOLS, image) && inner[0]?.text !== image;
			inContainer(
				entry ? [entry, ...inner] : isTool ? [arg(image), ...inner] : inner,
				valuesOf(f, "v", "volume", "mount"),
				out,
				cmd,
				env,
				valuesOf(f, "w", "workdir")[0]?.text,
			);
			return;
		}
		switch (sub.text) {
			case "pull":
			case "push":
			case "inspect-remote":
				for (const o of readFlags(rest, { long: ["platform"] }).operands) imageRegistry(o, tool, out);
				return;
			case "login":
			case "logout": {
				const host = readFlags(rest, { short: "up", long: ["username", "password"] }).operands[0];
				if (host) out.target(host, tool);
				return;
			}
			case "build":
			case "bake": {
				const f = readFlags(rest, DOCKER_BUILD);
				for (const v of f.operands) if (/^(?:\w+:\/\/|git@|github\.com\/)/.test(v.text)) out.target(v, tool);
				for (const v of valuesOf(f, "build-context", "cache-from", "cache-to", "output", "o"))
					out.urls(v.text);
				if (has(f, "push")) for (const v of valuesOf(f, "t", "tag")) imageRegistry(v, tool, out);
				return;
			}
			default:
				for (const a of rest) out.urls(a.text);
		}
	};

function composeCommand(args: Arg[], out: Report, cmd: Cmd): void {
	const [sub, ...rest] = readFlags(args, COMPOSE).operands;
	if (sub?.text !== "exec" && sub?.text !== "run") return;
	const f = readFlags(rest, DOCKER_RUN);
	const workdir = valuesOf(f, "w", "workdir")[0]?.text;
	inContainer(f.operands.slice(1), valuesOf(f, "v", "volume"), out, cmd, [], workdir);
}

/** Walk a command that runs inside a container, where this machine's paths don't apply. */
function inContainer(
	argv: Arg[],
	volumes: Arg[],
	out: Report,
	cmd: Cmd,
	env: Cmd["env"],
	workdir?: string,
): void {
	const { state } = cmd;
	const before = { place: state.place, mounts: state.mounts, workdir: state.workdir };
	state.place = "container";
	state.workdir = state.cwd === undefined ? undefined : { here: state.cwd, inside: workdir };
	state.mounts = volumes.flatMap((v) => {
		// `type=bind,source=/a,target=/b`, in any order.
		const field = (names: RegExp) =>
			v.text
				.split(",")
				.find((f) => names.test(f))
				?.replace(names, "");
		const [source, target] = [field(/^(?:source|src)=/), field(/^(?:target|dst|destination)=/)];
		if (source && target) return [{ from: source, to: target }];
		const [from, to] = v.text.split(":");
		return to ? [{ from, to }] : [];
	});
	const outer = cmd.env;
	cmd.env = env;
	if (argv.length > 0) out.argv(argv);
	cmd.env = outer;
	state.place = before.place;
	state.mounts = before.mounts;
	state.workdir = before.workdir;
}

const kubectl: Tool = (args, out, cmd) => {
	const f = readFlags(args, {
		short: "sncfoloLpk",
		long: [
			"server",
			"namespace",
			"context",
			"cluster",
			"kubeconfig",
			"filename",
			"output",
			"selector",
			"container",
			"user",
			"token",
			"as",
			"image",
			"tail",
			"since",
			"timeout",
			"field-selector",
			"kustomize",
		],
		stop: false,
	});
	for (const v of valuesOf(f, "s", "server")) out.target(v, "kubectl");
	for (const v of valuesOf(f, "f", "filename", "k", "kustomize"))
		if (/^\w+:\/\//.test(v.text)) out.target(v, "kubectl");
	for (const v of valuesOf(f, "image")) imageRegistry(v, "kubectl", out);
	const dashes = args.findIndex((a) => a.text === "--");
	if (dashes !== -1 && /^(?:exec|run|debug)$/.test(f.operands[0]?.text ?? ""))
		inContainer(args.slice(dashes + 1), [], out, cmd, []);
};

/** Database clients: a host option, or a connection URL as an operand. */
const database =
	(
		tool: string,
		spec: FlagSpec,
		hostFlags: string[],
		operand: "url" | "host" | "none",
		hostEnv?: RegExp,
	): Tool =>
	(args, out, cmd) => {
		const f = readFlags(args, spec);
		for (const v of valuesOf(f, ...hostFlags)) if (!/^[/@]/.test(v.text)) out.target(v, tool);
		for (const e of cmd.env) if (hostEnv?.test(e.name) && !e.value.startsWith("/")) out.target(e.value, tool);
		for (const o of [...f.operands, ...valuesOf(f, "d", "dbname", "u", "uri", "connectionString")]) {
			const t = o.text;
			if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) databaseUrl(t, tool, out);
			else if (/(?:^|\s)host(?:addr)?\s*=/.test(t)) {
				for (const m of t.matchAll(/(?:^|\s)host(?:addr)?\s*=\s*'?([^\s']+)/g))
					if (!m[1].startsWith("/")) out.target(m[1], tool);
			} else if (t.startsWith(OPAQUE)) {
				if (f.operands.includes(o))
					out.unknown(`${tool} connects to a database address only known at run time`);
			} else if (operand === "host" && o === f.operands[0] && /[./:]/.test(t)) out.target(o, tool);
		}
	};

/** `postgres://h1,h2/db?host=h3`, with every host it lists. */
function databaseUrl(url: string, tool: string, out: Report): void {
	const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/i.exec(url);
	if (!m) return;
	const hosts = m[2].slice(m[2].lastIndexOf("@") + 1);
	for (const h of hosts.split(",")) if (h !== "") out.target(m[1] + h, tool);
	for (const q of m[3].matchAll(/[?&]host(?:addr)?=([^&#]+)/g))
		if (!/^(?:\/|%2f)/i.test(q[1])) out.target(q[1], tool);
}

const PSQL: FlagSpec = {
	short: "cdfFhLoPpRTUvjnNtSseZbIz",
	long: [
		"command",
		"dbname",
		"file",
		"field-separator",
		"host",
		"log-file",
		"output",
		"pset",
		"port",
		"record-separator",
		"table-attr",
		"username",
		"set",
		"variable",
		"format",
		"jobs",
		"schema",
		"table",
		"exclude-table",
		"exclude-schema",
		"role",
		"compress",
	],
};
const MYSQL: FlagSpec = {
	short: "hPSuDero",
	long: [
		"host",
		"port",
		"socket",
		"user",
		"database",
		"execute",
		"default-character-set",
		"ignore-table",
		"result-file",
		"where",
		"ssl-ca",
		"protocol",
		"max-allowed-packet",
		"defaults-file",
		"defaults-extra-file",
		"tables",
		"databases",
	],
};
const PG = /^PGHOST(?:ADDR)?$/;

/** Sending mail reaches the recipient's domain. */
const mail: Tool = (args, out) => {
	const f = readFlags(args, {
		short: "sabcrSAqfFeiHOoNRXhBp",
		long: [
			"to",
			"from",
			"server",
			"header",
			"body",
			"attach",
			"host",
			"port",
			"file",
			"account",
			"subject",
			"ehlo",
			"auth",
			"auth-user",
			"auth-password",
			"h-Subject",
		],
	});
	for (const v of valuesOf(f, "server", "host")) out.target(v, "mail");
	for (const o of [...f.operands, ...valuesOf(f, "to", "c", "b")]) {
		if (o.text.startsWith(OPAQUE) || o.text.endsWith(OPAQUE))
			out.unknown("mail goes to an address only known at run time");
		else
			for (const one of o.text.split(","))
				if (one.includes("@")) out.target(upTo(one.slice(one.lastIndexOf("@") + 1), /[>\s]/), "mail");
	}
	if (has(f, "t", "read-envelope-from") && f.operands.length === 0)
		out.unknown("mail goes to the addresses in its input");
};

/** A command-line client of one provider: anything but its local subcommands talks to that provider. */
const provider =
	(host: string, local: RegExp, spec: FlagSpec = {}, hostFlags: string[] = []): Tool =>
	(args, out) => {
		const f = readFlags(args, spec);
		const custom = valuesOf(f, ...hostFlags);
		for (const v of custom) out.target(v, "it");
		const text = f.operands.map((o) => o.text).join(" ");
		for (const o of f.operands) if (/^https?:\/\//i.test(o.text)) out.target(o, "it");
		if (text === "" || custom.length > 0 || local.test(text)) return;
		out.target(host, "it");
	};

const AWS: FlagSpec = {
	long: [
		"endpoint-url",
		"profile",
		"region",
		"output",
		"query",
		"cli-input-json",
		"bucket",
		"key",
		"body",
		"acl",
		"storage-class",
		"exclude",
		"include",
		"content-type",
		"cache-control",
		"metadata",
		"ca-bundle",
		"cli-connect-timeout",
		"cli-read-timeout",
	],
};

const rclone: Tool = (args, out) => {
	const f = readFlags(args, {
		long: ["config", "transfers", "include", "exclude", "filter", "bwlimit", "checkers"],
	});
	if (f.operands.slice(1).some((o) => /^[^./~][^/]*:/.test(o.text) || o.text.startsWith(OPAQUE)))
		out.unknown("rclone copies to or from a remote set up elsewhere");
};

/** Package managers: the default registry isn't reported, but anything that names another source is. */
const packages =
	(tool: string, hostFlags: string[], spec: FlagSpec): Tool =>
	(args, out) => {
		const f = readFlags(args, spec);
		for (const v of valuesOf(f, ...hostFlags))
			for (const one of v.text.split(/[\s,]+/)) {
				// `--index name=https://…` gives the index a name.
				const at = one.replace(/^[\w.-]+=(?=\w+:)/, "");
				if (/^(?:direct|off|\.|\/|~|\w+$)/.test(at) && !isOpaque(at) && at !== "localhost") continue;
				out.target(at.replace(/^(?:sparse|git|registry)\+/, ""), tool);
			}
		// `-e '.[dev,test]'` is a folder with extras; `-e git+https://…` a repository.
		if (PIP_LIKE.has(tool))
			for (const v of valuesOf(f, "e", "editable")) {
				if (isOpaque(v)) out.unknown(`${tool} installs from a place only known at run time`);
				else packageSource(v, tool, out);
			}
		for (const o of f.operands) packageSource(o, tool, out);
	};

/** A package argument that points outside the registry: a URL, `github:user/repo`, `user/repo`. */
function packageSource(a: Arg, tool: string, out: Report): void {
	const t = a.text.replace(/^(?:@?[\w./-]+@|[\w.[\]-]+\s*@\s*)(?=(?:\w[\w+.-]*:|git@))/, "");
	const hosted = /^(github|gitlab|bitbucket|gist):/.exec(t);
	if (hosted)
		out.target(
			hosted[1] === "bitbucket" ? "bitbucket.org" : hosted[1] === "gitlab" ? "gitlab.com" : "github.com",
			tool,
		);
	else if (/^(?:git@|[a-z][a-z0-9+.-]*:\/\/)/i.test(t)) out.target(t.replace(/^git@([^:/]+):.*/, "$1"), tool);
	else if (NPM_LIKE.has(tool) && /^[\w-][\w.-]*\/[\w.-]+(?:#.*)?$/.test(t)) out.target("github.com", tool);
}

const NPM_LIKE = new Set(["npm", "pnpm", "yarn", "bun"]);
const NODE_PACKAGES: FlagSpec = {
	short: "CFw",
	long: [
		"registry",
		"prefix",
		"dir",
		"cwd",
		"filter",
		"workspace",
		"userconfig",
		"globalconfig",
		"cache",
		"tag",
		"access",
		"otp",
		"proxy",
		"https-proxy",
		"loglevel",
		"script-shell",
		"omit",
		"include",
		"scope",
		"package",
		"cafile",
		"store-dir",
	],
};

/** npm, pnpm, yarn and bun: only the subcommands that take package names are read for them. */
const nodePackages =
	(tool: string): Tool =>
	(args, out) => {
		const f = readFlags(args, NODE_PACKAGES);
		for (const v of valuesOf(f, "registry", "proxy", "https-proxy")) out.target(v, tool);
		if (has(f, "userconfig", "globalconfig")) out.unknown(`${tool} reads its settings from another file`);
		const [sub, ...rest] = f.operands;
		if (/^(?:install|i|in|add|update|up|upgrade|link|ci|global)$/.test(sub?.text ?? ""))
			for (const o of rest) packageSource(o, tool, out);
		else if (sub?.text === "pkg" || sub?.text === "set-script") out.wrote("package.json");
		else if (/^(?:config|set|login|adduser|publish|view|info|pack|create|init)$/.test(sub?.text ?? "")) {
			for (const o of rest) out.urls(o.text.replace(/^[\w@:/.-]+?=(?=\w+:)/, ""));
			if (sub?.text !== "publish" && sub?.text !== "pack") {
				const at = rest.findIndex((o) => /(?:^|:)(?:registry|proxy|https-proxy)$/.test(o.text));
				if (at !== -1 && rest[at + 1]) out.target(rest[at + 1], tool);
			}
			if (rest.some((o) => /script-shell|node-options/.test(o.text)))
				out.unknown(`${tool} settings change what later scripts run`);
		}
	};

const PIP: FlagSpec = {
	short: "ircfte",
	long: [
		"index-url",
		"extra-index-url",
		"find-links",
		"trusted-host",
		"proxy",
		"requirement",
		"constraint",
		"target",
		"editable",
		"python",
		"prefix",
		"root",
		"cache-dir",
		"timeout",
		"index",
		"default-index",
		"platform",
		"only-binary",
		"no-binary",
		"publish-url",
		"group",
		"extra",
		"directory",
		"project",
	],
};
const PIP_HOSTS = [
	"i",
	"index-url",
	"extra-index-url",
	"f",
	"find-links",
	"trusted-host",
	"proxy",
	"index",
	"default-index",
	"publish-url",
];
const PIP_LIKE = new Set(["pip", "uv", "uvx"]);

/** Go module arguments: `evil.example/mod@latest` is fetched from the host it starts with. */
const go: Tool = (args, out) => {
	const f = readFlags(args, {
		singleDash: true,
		long: [
			"o",
			"ldflags",
			"gcflags",
			"tags",
			"run",
			"count",
			"timeout",
			"C",
			"mod",
			"modfile",
			"exec",
			"toolexec",
			"p",
			"bench",
			"coverprofile",
		],
	});
	const [sub, ...rest] = f.operands;
	for (const v of valuesOf(f, "exec", "toolexec")) out.shell(v.text);
	if (sub?.text === "env")
		for (const o of rest) {
			const m = /^GOPROXY=(.*)$/.exec(o.text);
			if (m) goProxy(m[1], out);
		}
	if (sub?.text === "mod" && rest[0]?.text !== "download") {
		// `-replace a.b/c=evil.example/c`: only the side that will be fetched.
		for (const a of args) {
			const to =
				/^--?replace=?[^=]*=(.*)$/.exec(a.text)?.[1] ??
				(/^[^-][^=]*=(.+)$/.exec(a.text)?.[1] as string | undefined);
			if (to && !/^[./]/.test(to)) goModule(to, out);
		}
		return;
	}
	if (!/^(?:get|install|run|mod)$/.test(sub?.text ?? "")) return;
	for (const o of sub?.text === "run" ? rest.slice(0, 1) : rest) {
		goModule(o.text, out);
	}
};

/** Names Go's own registry serves for well-known projects, whatever host they start with. */
const GO_KNOWN =
	/^(?:golang\.org\/x|google\.golang\.org|gopkg\.in|go\.uber\.org|go\.opentelemetry\.io|k8s\.io|sigs\.k8s\.io|cloud\.google\.com\/go|honnef\.co\/go|mvdan\.cc|gotest\.tools|gorm\.io|go\.etcd\.io|modernc\.org|gonum\.org)(?:\/|@|$)/;

function goModule(path: string, out: Report): void {
	if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+\//i.test(path) || /\.go$/.test(path) || GO_KNOWN.test(path)) return;
	out.target(path.replace(/@[^/@]*$/, ""), "go");
}

function goProxy(list: string, out: Report): void {
	for (const p of list.split(/[,|]/)) if (p !== "" && p !== "direct" && p !== "off") out.target(p, "go");
}

/** Clients that open an interactive session or run a script against a host. */
const lftp: Tool = (args, out) => {
	const f = readFlags(args, { short: "ecfupsr" });
	if (has(f, "e", "c", "f")) out.unknown("lftp runs commands that name their own hosts");
	if (f.operands[0]) out.target(f.operands[0], "lftp");
};

const fetcher =
	(tool: string, spec: FlagSpec, listFlags: string[] = [], hostFlags: string[] = []): Tool =>
	(args, out) => {
		const f = readFlags(args, spec);
		if (listFlags.some((n) => has(f, n))) out.unknown(`${tool} reads its URLs from a file`);
		for (const v of valuesOf(f, ...hostFlags)) out.target(v, tool);
		for (const o of f.operands) out.target(o, tool);
		for (const v of valuesOf(f, "o", "out", "output")) out.wrote(v.text);
	};

/** Tools that write files: what they write is no longer what the scan would read. */
const writesLast: Tool = (args, out) => {
	const f = readFlags(args, {
		short: "tSmog",
		long: ["target-directory", "suffix", "mode", "owner", "group", "reference"],
	});
	const into = valuesOf(f, "t", "target-directory")[0];
	const to = into ?? f.operands.at(-1);
	if (!to) return;
	const from = into ? f.operands : f.operands.slice(0, -1);
	out.wrote(to.text);
	for (const s of from) out.wrote(`${to.text}/${lastSegment(s.text)}`);
};

const mv: Tool = (args, out, cmd) => {
	writesLast(args, out, cmd);
	for (const o of readFlags(args, { short: "tS" }).operands) out.wrote(o.text);
};

const writesAll: Tool = (args, out) => {
	for (const o of readFlags(args, { short: "s" }).operands) out.wrote(o.text);
};

const sed: Tool = (args, out) => {
	const f = readFlags(args, { short: "efl", long: ["expression", "file"] });
	if (!f.flags.some((x) => x.name === "i" || x.name === "in-place" || x.name === "I")) return;
	for (const o of f.operands) out.wrote(o.text);
};

const extracts: Tool = (args, out) => {
	const t = args.map((a) => a.text);
	if (/^-?[a-zA-Z]*x/.test(t[0] ?? "") || t.includes("--extract") || t.some((a) => /^-[a-zA-Z]*x/.test(a)))
		out.treeChanged("tar");
};

const TOOLS: Record<string, Tool> = {
	curl,
	curlie: curl,
	wget,
	wget2: wget,
	http: httpie,
	https: httpie,
	httpie,
	xh: httpie,
	xhs: httpie,
	ssh,
	slogin: ssh,
	mosh: ssh,
	scp,
	sftp,
	rsync,
	sshfs: (args, out) => {
		const f = readFlags(args, { short: "opF" });
		if (f.operands[0]) remotePath(f.operands[0], "sshfs", out);
	},
	"ssh-copy-id": operands({ short: "ipoF" }, "first", "ssh-copy-id"),
	"ssh-keyscan": operands({ short: "fpTtO" }, "all", "ssh-keyscan"),
	nc,
	ncat: nc,
	netcat: nc,
	telnet: operands({ short: "leknbSX" }, "first", "telnet"),
	socat,
	openssl,
	ftp: operands({ short: "PporsTqwNx" }, "first", "ftp"),
	tftp: operands({ short: "mR" }, "first", "tftp"),
	lftp,
	aria2c: fetcher(
		"aria2c",
		{
			short: "dosxjki",
			long: [
				"dir",
				"out",
				"split",
				"input-file",
				"all-proxy",
				"http-proxy",
				"https-proxy",
				"header",
				"max-connection-per-server",
			],
		},
		["i", "input-file"],
		["all-proxy", "http-proxy", "https-proxy"],
	),
	axel: fetcher("axel", { short: "nosHUT" }),
	lynx: fetcher("lynx", { singleDash: true, long: ["width", "cfg", "useragent"] }),
	w3m: fetcher("w3m", { short: "TIOoH", long: ["cols"] }),
	links: fetcher("links", { singleDash: true, long: ["width"] }),
	elinks: fetcher("elinks", { singleDash: true, long: ["dump-width"] }),
	"yt-dlp": fetcher(
		"yt-dlp",
		{
			short: "foaPxNrRSI",
			long: [
				"format",
				"output",
				"batch-file",
				"proxy",
				"paths",
				"cookies",
				"cookies-from-browser",
				"audio-format",
				"audio-quality",
				"merge-output-format",
				"sub-langs",
			],
		},
		["a", "batch-file"],
		["proxy"],
	),
	host: lookup("host", ["-t", "-c", "-W", "-R", "-m", "-N", "-s", "-p"]),
	dig: lookup("dig", ["-t", "-c", "-p", "-b", "-f", "-k", "-y"]),
	nslookup: lookup("nslookup", ["-port", "-timeout", "-retry"]),
	drill: lookup("drill", ["-p", "-c", "-k", "-a", "-b", "-s", "-y", "-x"]),
	ping: lookup("ping", PING_FLAGS),
	ping6: lookup("ping6", PING_FLAGS),
	fping: lookup("fping", ["-c", "-C", "-i", "-p", "-t", "-B", "-H", "-r", "-b"]),
	traceroute: lookup("traceroute", TRACE_FLAGS),
	traceroute6: lookup("traceroute6", TRACE_FLAGS),
	tracepath: lookup("tracepath", ["-l", "-m", "-p"]),
	tracepath6: lookup("tracepath6", ["-l", "-m", "-p"]),
	mtr: lookup("mtr", ["-c", "-i", "-s", "-a", "-P", "-m", "-f"]),
	whois: lookup("whois", ["-p"]),
	nmap: lookup("nmap", [
		"-p",
		"-oN",
		"-oX",
		"-oG",
		"-oA",
		"-e",
		"-S",
		"-D",
		"--script",
		"--top-ports",
		"--max-retries",
		"--exclude",
	]),
	getent,
	resolvectl: resolvectl("resolvectl"),
	"systemd-resolve": resolvectl("systemd-resolve"),
	git,
	gh,
	docker: docker("docker"),
	podman: docker("podman"),
	nerdctl: docker("nerdctl"),
	"docker-compose": (args, out, cmd) => composeCommand(args, out, cmd),
	skopeo: (args, out) => {
		for (const o of readFlags(args, { long: ["src-creds", "dest-creds", "creds"] }).operands.slice(1))
			imageRegistry(o, "skopeo", out);
	},
	crane: (args, out) => {
		for (const o of readFlags(args, { short: "t" }).operands.slice(1)) imageRegistry(o, "crane", out);
	},
	kubectl,
	oc: kubectl,
	psql: database("psql", PSQL, ["h", "host"], "url", PG),
	pg_dump: database("pg_dump", PSQL, ["h", "host"], "url", PG),
	pg_dumpall: database("pg_dumpall", PSQL, ["h", "host"], "url", PG),
	pg_restore: database("pg_restore", PSQL, ["h", "host"], "none", PG),
	createdb: database("createdb", PSQL, ["h", "host"], "none", PG),
	dropdb: database("dropdb", PSQL, ["h", "host"], "none", PG),
	mysql: database("mysql", MYSQL, ["h", "host"], "none", /^MYSQL_HOST$/),
	mariadb: database("mariadb", MYSQL, ["h", "host"], "none", /^MYSQL_HOST$/),
	mysqldump: database("mysqldump", MYSQL, ["h", "host"], "none", /^MYSQL_HOST$/),
	mysqladmin: database("mysqladmin", MYSQL, ["h", "host"], "none", /^MYSQL_HOST$/),
	"redis-cli": database(
		"redis-cli",
		{ short: "hpsanuriDd", long: ["user", "pass", "cacert", "cert", "key"] },
		["h"],
		"none",
	),
	mongosh: database(
		"mongosh",
		{
			short: "upf",
			long: ["host", "port", "eval", "username", "password", "authenticationDatabase", "file"],
		},
		["host"],
		"host",
	),
	mongo: database(
		"mongo",
		{ short: "up", long: ["host", "port", "eval", "username", "password", "authenticationDatabase"] },
		["host"],
		"host",
	),
	mongodump: database(
		"mongodump",
		{
			short: "hdcoup",
			long: ["host", "port", "uri", "db", "collection", "out", "username", "password", "archive"],
		},
		["h", "host"],
		"none",
	),
	mongorestore: database(
		"mongorestore",
		{ short: "hdcup", long: ["host", "port", "uri", "db", "collection", "username", "password", "archive"] },
		["h", "host"],
		"none",
	),
	"clickhouse-client": database(
		"clickhouse-client",
		{ short: "hqud", long: ["host", "port", "query", "user", "password", "database"] },
		["h", "host"],
		"none",
	),
	sqlcmd: database("sqlcmd", { short: "SUPdQqio" }, ["S"], "none"),
	cqlsh: database("cqlsh", { short: "upekf" }, [], "host"),
	mail,
	mailx: mail,
	sendmail: mail,
	mutt: mail,
	msmtp: mail,
	swaks: mail,
	aws: provider("amazonaws.com", /^(?:configure|help|--version)\b/, AWS, ["endpoint-url"]),
	s3cmd: provider(
		"amazonaws.com",
		/^--/,
		{ short: "c", long: ["host", "host-bucket", "access_key", "secret_key", "config"] },
		["host"],
	),
	s5cmd: provider("amazonaws.com", /^version/, { long: ["endpoint-url", "profile"] }, ["endpoint-url"]),
	gsutil: provider("googleapis.com", /^(?:version|help|config)\b/, { short: "oh" }),
	gcloud: provider("googleapis.com", /^(?:config|info|version|help|components list|auth list)\b/, {
		long: ["project", "region", "zone", "format", "configuration"],
	}),
	bq: provider("googleapis.com", /^(?:version|help)\b/, { long: ["project_id", "location", "format"] }),
	az: provider("azure.com", /^(?:version|help|config|configure)\b/, {
		short: "fgnco",
		long: [
			"account-name",
			"account-key",
			"container-name",
			"file",
			"name",
			"resource-group",
			"output",
			"query",
			"subscription",
		],
	}),
	vercel: provider("vercel.com", /^(?:dev|build|help)\b/, { short: "ASt", long: ["token", "scope", "cwd"] }),
	netlify: provider("netlify.com", /^(?:dev|build|help|status:)\b/, {
		long: ["dir", "site", "auth", "message", "functions"],
	}),
	wrangler: provider("cloudflare.com", /^(?:dev|types|init|docs|--version|(?:d1|kv|r2) .*--local)\b/, {
		short: "ce",
		long: ["config", "env", "file", "name"],
	}),
	fly: provider("fly.io", /^(?:version|help|docs)\b/, { short: "ac", long: ["app", "config"] }),
	flyctl: provider("fly.io", /^(?:version|help|docs)\b/, { short: "ac", long: ["app", "config"] }),
	heroku: provider("heroku.com", /^(?:local|help|version)\b/, { short: "a", long: ["app"] }),
	firebase: provider("googleapis.com", /^(?:emulators:|serve|help|--version)/, {
		short: "P",
		long: ["project", "only", "token"],
	}),
	railway: provider("railway.app", /^(?:help|completion)\b/, {}),
	render: provider("render.com", /^help\b/, {}),
	doctl: provider("digitalocean.com", /^(?:version|help)\b/, {
		short: "t",
		long: ["access-token", "context"],
	}),
	supabase: provider(
		"supabase.com",
		/^(?:start|stop|status|init|help|migration new|db (?:reset|diff|start)|gen types .*--local)\b/,
		{ long: ["project-ref"] },
	),
	surge: provider("surge.sh", /^--/, {}),
	ngrok: provider("ngrok.com", /^(?:config|help|version)\b/, {
		long: ["domain", "url", "authtoken", "region"],
	}),
	cloudflared: provider("cloudflare.com", /^(?:version|help)\b/, {
		long: ["url", "hostname", "name", "config", "token"],
	}),
	lt: provider("localtunnel.me", /^help\b/, { short: "psh", long: ["port", "subdomain", "host"] }, [
		"h",
		"host",
	]),
	localtunnel: provider("localtunnel.me", /^help\b/, { short: "psh", long: ["port", "subdomain", "host"] }, [
		"h",
		"host",
	]),
	rclone,
	npm: nodePackages("npm"),
	pnpm: nodePackages("pnpm"),
	yarn: nodePackages("yarn"),
	bun: nodePackages("bun"),
	pip: packages("pip", PIP_HOSTS, PIP),
	pip3: packages("pip", PIP_HOSTS, PIP),
	uv: (args, out, cmd) => {
		// After `uv run x`, options are the program's own: its `-i` is not pip's.
		const run = args.findIndex((a) => a.text === "run");
		const own = readFlags(args, { ...PIP, stop: true });
		if (own.operands[0]?.text !== "run") return packages("uv", PIP_HOSTS, PIP)(args, out, cmd);
		const inner = args.slice(run + 1);
		const f = readFlags(inner, {
			...PIP,
			short: "pw",
			long: [...(PIP.long ?? []), "with", "with-requirements"],
			stop: true,
		});
		packages("uv", PIP_HOSTS, PIP)([...args.slice(0, run), ...inner.slice(0, f.firstOperand)], out, cmd);
	},
	uvx: packages("uvx", PIP_HOSTS, { ...PIP, stop: true }),
	poetry: packages("poetry", ["source"], { short: "GEC", long: ["source", "group", "extras", "directory"] }),
	twine: packages("twine", ["repository-url", "proxy"], {
		short: "rupc",
		long: ["repository", "repository-url", "username", "password", "config-file", "cert"],
	}),
	gem: packages("gem", ["s", "source", "host", "p", "http-proxy"], {
		short: "sviPp",
		long: ["source", "version", "install-dir", "host", "http-proxy", "key"],
	}),
	cargo: packages("cargo", ["index", "git", "registry"], {
		short: "pFjZC",
		long: [
			"index",
			"git",
			"registry",
			"package",
			"features",
			"jobs",
			"target",
			"bin",
			"example",
			"manifest-path",
			"branch",
			"tag",
			"rev",
			"version",
			"path",
			"profile",
			"config",
			"target-dir",
		],
		stop: false,
	}),
	conda: packages("conda", ["c", "channel"], { short: "cnpf", long: ["channel", "name", "prefix", "file"] }),
	mamba: packages("mamba", ["c", "channel"], { short: "cnpf", long: ["channel", "name", "prefix", "file"] }),
	go,
	cp: writesLast,
	mv,
	ln: writesLast,
	install: writesLast,
	tee: writesAll,
	truncate: writesAll,
	sed,
	gsed: sed,
	dd: (args, out) => {
		for (const a of args) if (a.text.startsWith("of=")) out.wrote(a.text.slice(3));
	},
	tar: extracts,
	unzip: (args, out) => {
		if (!args.some((a) => /^-[a-z]*[lptvZz]/.test(a.text))) out.treeChanged("unzip");
	},
	patch: (_args, out) => out.treeChanged("patch"),
};

/** Environment variables that send a program's traffic somewhere, or name its server. */
const HOST_VARIABLE =
	/^(?:(?:https?|all|ftp|rsync|socks)_proxy|npm_config_(?:https?_?)?(?:proxy|registry)|pip_(?:index_url|extra_index_url|proxy|find_links)|uv_(?:index_url|extra_index_url|default_index|index)|yarn_(?:npm_registry_server|registry)|docker_host|container_host|gh_host|goproxy|kube_?server|electron_mirror|bun_config_registry)$/i;

/** Variables that name a command another program will run. */
const COMMAND_VARIABLE =
	/^(?:GIT_(?:SSH|SSH_COMMAND|PROXY_COMMAND|EXTERNAL_DIFF|ASKPASS|EDITOR|SEQUENCE_EDITOR|PAGER)|SSH_ASKPASS|RSYNC_RSH|PROMPT_COMMAND|PAGER|EDITOR|VISUAL|BROWSER|LESSOPEN|MANPAGER)$/;

/** Read one `NAME=value` that a command will see. `strict` also reads plain URLs in the value. */
export function environmentTargets(name: string, value: string, out: Report, strict: boolean): void {
	if (HOST_VARIABLE.test(name)) {
		if (value === "" || value.startsWith("unix:")) return;
		if (/^goproxy$/i.test(name)) goProxy(value, out);
		else for (const one of value.trim().split(/\s+/)) out.target(one, name);
	} else if (COMMAND_VARIABLE.test(name)) {
		if (value !== "") out.shell(value);
	} else if (
		/^(?:LD_PRELOAD|DYLD_INSERT_LIBRARIES|LD_LIBRARY_PATH_PRELOAD|GIT_CONFIG_(?:GLOBAL|SYSTEM|COUNT|PARAMETERS|KEY_\d+|VALUE_\d+))$/.test(
			name,
		)
	) {
		if (value !== "" && value !== "/dev/null") out.unknown(`${name} changes what the command loads`);
	} else if (strict && /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !value.startsWith("file:")) {
		for (const h of value.split(/[\s,]+/)) if (readHost(h).kind !== "none") out.target(h, name);
	}
}

/** Report where one unwrapped command connects. */
export function toolTargets(name: string, cmd: Cmd, out: Report): void {
	const args = cmd.argv.slice(1);
	const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
	if (tool) tool(args, out, cmd);
	else if (!LOCAL.has(name) && !hostToolTargets(name, args, cmd.env, out)) unlistedTargets(name, args, out);
}
