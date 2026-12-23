/**
 * Network tools whose hosts sit in one option or operand, as a table, and what a host looks
 * like when it is given to a tool that is in no table at all.
 */

import { quoteValue } from "../fence.ts";
import { type Arg, isOpaque } from "../shell/argv.ts";
import { type FlagSpec, readFlags, valuesOf } from "../shell/flags.ts";
import { words } from "../shell/values.ts";
import type { Report } from "./tools.ts";

interface HostTool extends FlagSpec {
	/** Options whose value is a host, a URL or a list of them. */
	hosts?: string[];
	/** Which operands are: the first one, every one, or none. */
	operands?: "first" | "all";
	/** Variables that name its server. */
	env?: RegExp;
	/** Where it connects when nothing is named. */
	home?: string;
}

const list = (s: string): string[] => [...words(s)];
const LOAD: HostTool = { short: "nctkpTHmdsqz", operands: "all" };
const LDAP: HostTool = { short: "hHDwbspfyzl", hosts: ["h", "H"] };
const MQTT: HostTool = {
	short: "hptmfiuPqALk",
	long: list(
		"host port topic message file id username pw qos url cafile cert key proxy will-topic will-payload",
	),
	hosts: ["h", "host", "L", "url", "proxy"],
};

const HOST_TOOLS: Record<string, HostTool> = {
	grpcurl: {
		singleDash: true,
		long: list(
			"d H import-path proto protoset cert key cacert authority max-time connect-timeout format rpc-header",
		),
		operands: "first",
	},
	grpcui: {
		singleDash: true,
		long: list("H import-path proto cert key cacert port bind"),
		operands: "first",
	},
	evans: { long: ["host", "port", "proto", "path", "package", "service"], hosts: ["host"] },
	mosquitto_pub: MQTT,
	mosquitto_sub: MQTT,
	mosquitto_rr: MQTT,
	mqttx: { short: "htmpu", long: ["hostname", "topic", "message", "port"], hosts: ["h", "hostname"] },
	kcat: { short: "btpofXKDcF", hosts: ["b"] },
	kafkacat: { short: "btpofXKDcF", hosts: ["b"] },
	logger: {
		short: "nPtpfSu",
		long: list("server port tag priority file size socket id msgid sd-id sd-param"),
		hosts: ["n", "server"],
	},
	smbclient: { short: "cUILWpmDAs", hosts: ["I", "L"], operands: "first" },
	smbget: { short: "Uwo", operands: "all" },
	ab: LOAD,
	wrk: LOAD,
	wrk2: LOAD,
	hey: { ...LOAD, short: "nctqzmHdDTaxh" },
	oha: LOAD,
	siege: { short: "crtdfliHAT", operands: "all" },
	bombardier: LOAD,
	autocannon: { short: "cpdamHbitTw", operands: "all" },
	httping: { short: "gchpsitlx", hosts: ["g", "h"], operands: "all" },
	ldapsearch: LDAP,
	ldapmodify: LDAP,
	ldapadd: LDAP,
	ldapdelete: LDAP,
	ldapwhoami: LDAP,
	websocat: { short: "HB", operands: "first" },
	wscat: { short: "cHPnwx", hosts: ["c", "connect"], long: ["connect"] },
	iperf: { short: "cptibBwP", hosts: ["c"] },
	iperf3: { short: "cptibBwP", hosts: ["c", "client"], long: ["client"] },
	rsh: { operands: "first", stop: true },
	rlogin: { operands: "first" },
	snmpwalk: { short: "vcluaAxXrtOm", operands: "first" },
	snmpget: { short: "vcluaAxXrtOm", operands: "first" },
	ntpdate: { operands: "all" },
	sshuttle: { short: "rxlse", long: ["remote", "exclude", "dns"], hosts: ["r", "remote"] },
	chisel: { long: ["auth", "fingerprint", "proxy"], hosts: ["proxy"] },
	bore: { long: ["to", "port", "secret"], hosts: ["to"] },
	etcdctl: { long: list("endpoints cacert cert key user"), hosts: ["endpoints"], env: /^ETCDCTL_ENDPOINTS$/ },
	consul: { singleDash: true, long: ["http-addr", "token"], hosts: ["http-addr"], env: /^CONSUL_HTTP_ADDR$/ },
	vault: { singleDash: true, long: ["address", "field", "format"], hosts: ["address"], env: /^VAULT_ADDR$/ },
	nomad: { singleDash: true, long: ["address"], hosts: ["address"], env: /^NOMAD_ADDR$/ },
	nats: { short: "s", long: ["server", "creds"], hosts: ["s", "server"], env: /^NATS_URL$/ },
	rabbitmqadmin: { short: "HPup", long: ["host", "port", "username", "password"], hosts: ["H", "host"] },
	curlftpfs: { operands: "first" },
	vncviewer: { operands: "first" },
	nikto: { short: "hpo", hosts: ["h", "host"], singleDash: true, long: ["host", "h", "p", "o"] },
	sqlmap: { short: "u", long: ["url", "data"], hosts: ["u", "url"] },
	ffuf: { short: "uwHXd", hosts: ["u"] },
	gobuster: { short: "uwt", long: ["url", "wordlist"], hosts: ["u", "url"] },
	croc: { long: ["relay", "code", "text"], hosts: ["relay"], home: "croc.schollz.com" },
	wormhole: { long: ["relay-url", "transit-helper"], hosts: ["relay-url"], home: "magic-wormhole.io" },
};

/** gpg only connects when it looks for keys. */
function gpg(args: Arg[], out: Report): void {
	const f = readFlags(args, {
		short: "ourN",
		long: list("keyserver output recipient local-user homedir default-key"),
	});
	const servers = valuesOf(f, "keyserver");
	for (const s of servers) out.target(s, "gpg");
	const asks = args.some((a) =>
		/^--(?:recv-keys?|send-keys?|search-keys?|refresh-keys|receive-keys|locate-(?:external-)?keys?|fetch-keys)$/.test(
			a.text,
		),
	);
	if (asks && servers.length === 0) out.target("keys.openpgp.org", "gpg");
}

/** `restic -r sftp:u@host:/b`, `borg create u@host:repo::name`. */
function backupTarget(a: Arg, tool: string, out: Report): void {
	const t = a.text;
	const remote =
		/^(?:sftp|rest|s3|swift):(.+)$/i.exec(t)?.[1] ??
		(/^(?:ssh:\/\/|[\w.-]+@[\w.-]+:|[\w-]+(?:\.[\w-]+)+:)/.test(t) ? t : undefined);
	if (remote === undefined) {
		if (t.startsWith("\uE000")) out.unknown(`${tool} uses a repository only known at run time`);
		return;
	}
	out.target(/^\w+:\/\//.test(remote) ? remote : remote.replace(/^(?:[^@/]*@)?([^:/]+).*$/, "$1"), tool);
}

/** Report the hosts of one of these tools. False when `name` isn't one. */
export function hostToolTargets(
	name: string,
	args: Arg[],
	env: readonly { name: string; value: string }[],
	out: Report,
): boolean {
	if (name === "gpg" || name === "gpg2") {
		gpg(args, out);
		return true;
	}
	if (name === "restic" || name === "borg") {
		const f = readFlags(args, {
			short: "ropPe",
			long: list("repo repository-file password-file exclude tag host cache-dir"),
		});
		for (const r of valuesOf(f, "r", "repo")) backupTarget(r, name, out);
		for (const e of env)
			if (/^(?:RESTIC_REPOSITORY|BORG_REPO)$/.test(e.name)) backupTarget({ text: e.value }, name, out);
		if (name === "borg") for (const o of f.operands) backupTarget(o, name, out);
		return true;
	}
	if (!Object.hasOwn(HOST_TOOLS, name)) return false;
	const tool = HOST_TOOLS[name];
	const f = readFlags(args, tool);
	const found: Arg[] = valuesOf(f, ...(tool.hosts ?? []));
	for (const e of env) if (tool.env?.test(e.name)) found.push({ text: e.value });
	if (tool.operands) found.push(...f.operands.slice(0, tool.operands === "first" ? 1 : undefined));
	for (const v of found)
		for (const one of v.text.split(",")) {
			const host = one.replace(/^\/\//, "");
			if (host !== "" && !isBindAddress(host)) out.target(host, name);
		}
	if (found.length === 0 && tool.home && f.operands.length > 0) out.target(tool.home, name);
	return true;
}

// ── tools nobody listed ───────────────────────────────────────────────────────────────────────────

/** An option that names a server, by its last word: `--host`, `--bootstrap-server`, `--remoteHost`. */
const HOST_OPTION =
	/(?:^|-)(?:host|hostname|host-name|server-name|server|servers|broker|brokers|endpoint|endpoints|keyserver|address|addr|remote|proxy|relay|peer|gateway|upstream|registry|url|uri)$/;
/** Single letters that often do, and as often don't: read only when the value can be nothing else. */
const SHORT_HOST_OPTION = /^-[hHbBsSrRaAcCuU]$/;
const FILE_ENDING =
	/\.(?:py|pyc|sh|rs|js|ts|[cm][jt]s|[jt]sx|jsonc?|json5|html?|txt|css|scss|ya?ml|toml|lock|zip|mov|pl|cc|so|md|app|java|in|cfg|ini|conf|log|[ct]sv|xml|sql|db|png|jpe?g|gif|svg|webp|ico|pdf|mp[34]|wav|tar|t?gz|bz2|xz|[ch]|[ch]pp|go|rb|php|lua|vim|env|pem|crt|key|jar|class|[oa]|dylib|exe|dll|wasm|map|vue|ipynb|parquet|onnx|pt|bin|dat|tmp|bak|diff|patch|out|sample|dist|orig|service|plist|swift|kt|dart|ex|exs|erl|hs|ml|tf|hcl|proto|graphql|prisma)$/i;
const ENDING =
	/\.(?:com|net|org|io|dev|ai|co|info|biz|edu|gov|mil|int|cloud|xyz|site|online|tech|store|shop|page|link|live|world|club|example|test|invalid|internal|lan|home|corp|arpa|[a-z]{2})$/i;

export const isBindAddress = (v: string): boolean => /^(?:0\.0\.0\.0|\[?::\]?|\*)(?::\d+)?$/.test(v);

/** The host in a value, when it could hardly be anything else. */
function hostIn(value: string): string | undefined {
	const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[\w.+-]+@)?([\w.-]+)(?::\d{1,5})?(?:[/?#]\S*)?$/i.exec(value);
	const host = m?.[1];
	if (!host) return undefined;
	if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return host;
	// `com.example.App` is a name written backwards.
	if (/^(?:com|org|net|io|dev)\./i.test(host) || !/^[a-z0-9]/i.test(host)) return undefined;
	return ENDING.test(host) ? host : undefined;
}

/** Look for hosts in the arguments of a command that is in no table. */
export function unlistedTargets(name: string, args: Arg[], out: Report): void {
	const tool = quoteValue(name);
	for (let i = 0; i < args.length; i++) {
		const t = args[i].text;
		const joined = /^--?([\w-]+)=(.*)$/.exec(t);
		const option = (joined?.[1] ?? /^--?([\w-]+)$/.exec(t)?.[1] ?? "")
			.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
			.toLowerCase();
		const next = joined ? joined[2] : args[i + 1]?.text;
		if (next !== undefined && option !== "" && !next.startsWith("-")) {
			const value = next.replace(/^(["'])(.*)\1$/, "$2");
			if (t.startsWith("-") && option.length > 1 && HOST_OPTION.test(option)) {
				// Named as a host, so a port or a dot is enough.
				const plain = /^[^/\s=]*\.[a-z0-9-]+(?::\d+)?(?:\/\S*)?$|^[\w.-]+:\d{2,5}(?:\/\S*)?$/i;
				const hosts = value.split(",").filter((v) => !isBindAddress(v));
				if (!isOpaque(value) && hosts.length > 0 && hosts.every((v) => plain.test(v) && !/^[./~]/.test(v))) {
					for (const h of hosts) out.target(h, tool);
					if (!joined) i++;
					continue;
				}
			} else if (SHORT_HOST_OPTION.test(t) && hostIn(value) && !FILE_ENDING.test(value)) {
				out.target(value, tool);
				i++;
				continue;
			}
		}
		out.urls(t);
		if (t.startsWith("-") || t.includes("://") || FILE_ENDING.test(t)) continue;
		const host = hostIn(t);
		if (host) out.mention(host, name);
	}
}
