/**
 * Redact secrets from text before it is written to disk or sent to the judge.
 *
 * A change call can carry a credential on its command line, in a file it writes, or in the
 * conversation around it. Session entries, stop handoffs and judge requests need the shape of the
 * call, not the secret.
 *
 * One rule stands above the others: **redaction never hides what will run, be read, or be sent.** File
 * references, paths, hosts, commands and flags stay readable, and only the secret value itself is replaced.
 * So every match goes through {@link staysVisible}, whatever pattern found it, and a value that the command
 * goes on to run, open or connect to is left alone ({@link openlyUsed}). When a value could be either, it
 * stays readable.
 *
 * This is a scrub of well-known shapes, not a guarantee.
 */

const REPLACEMENT = "[redacted]";

/** One unquoted value: no whitespace, quotes, separators, substitutions, redirects or braces. */
const VALUE = "[^\\s'\"`;|&$()<>\\\\{},]+";
/** The same, where a `$name` after the start is part of it: `PASSWORD=abc$def`. */
const ASSIGNED = `${VALUE}(?:\\$\\w+|[^\\s'"\`;|&$()<>\\\\{},])*`;

/** Names that hold secrets in any letter case, and the shorter ones only environment variables use. */
const SECRET_NAME =
	"(?:token|password|passwd|pwd|passphrase|secret|(?:api|access|account|secret|private|auth|signing|encryption)[_-]?key)";
const ENV_NAME = "(?:KEY|TOKEN|PASSWORD|PASSWD|PWD|PASSPHRASE|SECRET|CREDENTIALS?)(?:_?\\d+)?";

/** Whether a value says what a call does, by its own shape: a file, a path, a host, a flag, a switch. */
function staysVisible(value: string): boolean {
	return (
		/^(?:[@<-]|\[redacted)/.test(value) || // `@file` and `<file` are read, `-x` is a flag
		/^(?:true|false|null|none|undefined|yes|no|[01])$/i.test(value) ||
		/^(?:file|env|fd|id|src|source|name|type|path|cmd|exec)[:=]./i.test(value) || // `file:x`, `id=x`
		/^(?:~[\w.-]{0,40}\/|\.{0,2}\/|[a-z][a-z0-9+.-]{0,20}:\/\/)/i.test(value) || // a path or a URL
		/^id_(?:rsa|dsa|ecdsa|ed25519)/.test(value) ||
		/^(?:[\w.-]{1,64}@)?(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?![\w.-])/i.test(value) || // `root@203.0.113.9`
		// a host name, or a file with an extension
		/^(?:[\w.-]{1,64}@)?\.?[\w-]{1,63}(?:\.[\w-]{1,63}){0,8}\.(?:[a-z]{2,24}|(?=\d?[a-z])[a-z0-9]{1,4})(?![\w.-])/i.test(
			value,
		) ||
		isWordyPath(value)
	);
}

/** `data/customers`, but not base64 that happens to hold a slash. */
function isWordyPath(value: string): boolean {
	if (!value.includes("/") || /[=+]$/.test(value)) return false;
	return value.split("/").every((part) => {
		// Keys change between capitals, small letters and digits all the time; names seldom do.
		const changes = part.match(/[a-z](?=[A-Z0-9])|[0-9](?=[A-Za-z])|[A-Z](?=[0-9])/g)?.length ?? 0;
		return changes <= 1;
	});
}

/** Made of ordinary words and small numbers, as names are and keys are not. */
function isWordy(value: string): boolean {
	return value
		.split(/[-_./]+/)
		.every((w) => /^(?:[a-z]{0,15}|[A-Z]{1,15}|[A-Z][a-z]{1,14}|\d{1,4}|v\d{1,3})$/.test(w));
}

interface Rule {
	/** Named groups `lead` (kept) and `value` (replaced), and nothing after the value. */
	pattern: RegExp;
	/** Replace the value whatever it looks like: in this place it can only be a secret. */
	always?: boolean;
	/** Also keep a value made of ordinary words. */
	words?: boolean;
}

const rule = (lead: string, value: string, flags: string, more: Omit<Rule, "pattern"> = {}): Rule => ({
	pattern: new RegExp(`(?<lead>${lead})(?<value>${value})`, flags),
	...more,
});

const SCHEME = "(?:Bearer|Basic|Digest|Token|ApiKey)";

const RULES: Rule[] = [
	// `Authorization: Bearer x`, `Authorization: Basic x`, `Authorization: x`.
	rule(
		`\\bAuthorization["']?[ \\t]*:[ \\t]*["']?(?:${SCHEME}[ \\t]+)?`,
		`(?!${SCHEME}(?![^\\s]))${VALUE}`,
		"gi",
	),
	// `X-Api-Key: x`, `PRIVATE-TOKEN: x`.
	rule("\\b(?:X-[\\w-]{0,40}(?:Key|Token|Secret)|Api-Key|Private-Token)[ \\t]*:[ \\t]*", VALUE, "gi"),
	rule("\\bBearer[ \\t]+", "[A-Za-z0-9._~+/=-]+", "gi", { words: true }),
	// `--password x`, `--db-token=x`.
	rule(`--(?:[a-z]{1,20}-){0,3}${SECRET_NAME}(?:=|[ \\t]+)["']?`, VALUE, "gi"),
	// `https://user:x@host`: the user and the host stay readable.
	rule("://[^\\s/:@'\"`;|&$()<>\\\\]*:", "(?!\\[redacted)[^\\s/@'\"`;|&$()<>\\\\]+(?=@)", "g", {
		always: true,
	}),
	// `curl -u user:x`. Only curl and its like: to `rsync`, `cp` or `docker run`, `-u a:b` is something else.
	rule(
		"\\b(?:curl|curlie|xh|xhs)(?=[ \\t])(?:\"[^\"\\n]{0,400}\"|'[^'\\n]{0,400}'|\\\\\\n|[^\\n;|&\"'\\\\]){0,400}?[ \\t]" +
			"(?:-[a-zA-Z]{0,6}u|--user)(?:=|[ \\t]*)[\"']?(?!\\d+:\\d+(?!\\S))[^\\s:'\"`;|&$()<>\\\\=-][^\\s:'\"`;|&$()<>\\\\]*:",
		VALUE,
		"g",
	),
	rule("\\bmysql(?:dump|admin)?\\b[^\\n;|&]{0,200}?[ \\t]-p", VALUE, "g"),
	rule("\\bsshpass[ \\t]+-p[ \\t]*", VALUE, "g"),
];

/** Provider formats, wherever they appear. `words`: also what a file or a package could be called. */
const FORMATS: { pattern: RegExp; words?: boolean }[] = [
	{ pattern: /\bsk-(?=[\w-]*[0-9A-Z])[\w-]{12,}/g, words: true }, // OpenAI, Anthropic and similar
	{ pattern: /\b(?:gh[opusr]_[A-Za-z0-9]{10,}|github_pat_\w+)/g, words: true },
	{ pattern: /\bgl(?:pat|ptt|rt|dt|cbt|soat)-[\w-]{10,}/g, words: true },
	{ pattern: /\b(?:xox[a-z]-[\w-]{5,}|xapp-\d[\w-]{5,})/g }, // Slack
	{ pattern: /(?<=hooks\.slack\.com\/services\/)[\w/+]+/g },
	{ pattern: /\b(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}\b/g }, // AWS
	{ pattern: /\bAIza[\w-]{5,}/g }, // Google API key
	{ pattern: /\bya29\.[\w-]{10,}/g }, // Google OAuth token
	{ pattern: /\b(?:[srp]k_(?:live|test)_|whsec_)\w{8,}/g }, // Stripe
	{ pattern: /\bnpm_[A-Za-z0-9]{20,}/g },
	{ pattern: /\bhf_[A-Za-z0-9]{30,}/g }, // Hugging Face
	{ pattern: /\bpypi-AgE[\w-]{10,}/g },
	{ pattern: /\bSG\.[\w-]{16,}\.[\w-]{16,}/g }, // SendGrid
	{ pattern: /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g }, // JWT
];

function redactFormats(text: string): string {
	let out = text;
	for (const { pattern, words } of FORMATS) {
		out = out.replace(pattern, (match: string, at: number, whole: string) => {
			const before = whole[at - 1];
			const after = whole.slice(at + match.length, at + match.length + 12);
			const isFile =
				before === "@" ||
				(before === "<" && after[0] !== ">") ||
				/^\.[a-z][a-z0-9]{0,9}(?![\w.])/i.test(after);
			return isFile || (words && isWordy(match)) ? match : REPLACEMENT;
		});
	}
	return out;
}

/** Where a variable's value is run: `$X …`, `sudo $X`, `eval "$X"`, `bash -c "$X"`, `… | $X`. */
const RUN =
	/(?:^|[;|&(`{\n]|(?<!\S)\.(?=[ \t])|\b(?:then|do|else|eval|exec|sh|bash|zsh|sudo|env|nohup|time|command|xargs|source|python3?|node|deno|bun|perl|ruby|php)\b(?:[ \t]+-[\w-]{1,20}){0,5})[ \t]*["']?\$\{?(\w+)/g;
/** Where it is a file or a host: `@$X`, `< $X` (not `<<<`), `> $X`, `https://$X/` (not `https://$X@`). */
const OPENED =
	/(?:@|(?<!<)<[ \t]?|>[ \t]?|(?<!\S)(?:-[Tio]|--(?:upload-file|post-file|body-file|input-file|output|config|files?))[= \t]?)["']?\$\{?(\w+)|:\/\/["']?\$(?:\{(\w+)\}|(\w+))(?![\w:@])/g;
/** Commands whose arguments are files or hosts. */
const TAKES_FILES =
	/(?:^|[;|&(`\n]|\b(?:sudo|xargs)\b)[ \t]*(?:cat|rm|cp|mv|less|head|tail|source|tar|zip|gzip|scp|rsync|ssh|sftp|nc|ncat|telnet|ping|dig|host|nslookup|whois|open|chmod|chown|mkdir|touch|tee|dd|base64)\b([^\n;|&]{0,400})/g;
/** Clients that take a statement as an argument, in an option, or from their input. */
const SQL =
	"(?:psql|mysql|mariadb|sqlcmd|mongo|mongosh|cockroach|clickhouse-client|clickhouse|snowsql|cqlsh|influx|bq|sqlite3|duckdb)";
/** `psql -c "… $X …"`, `mysql -e "$X"`. */
const STATEMENT = new RegExp(
	`\\b${SQL}\\b[^\\n;|&]{0,300}?[ \\t](?:-[a-zA-Z]{0,4}[ceQq]|--(?:command|execute|eval|query|sql))(?:=|[ \\t]{0,4})("(?:[^"\\\\]|\\\\.){0,400}"|\\$[\\w{}]{1,80})`,
	"g",
);
/** `sqlite3 app.db "$X"`: these two have no password to give. */
const LITE_STATEMENT = /\b(?:sqlite3|duckdb)\b([^\n;|&]{0,400})/g;
/** `echo "$X" | psql`, `psql <<< "$X"`, and a here-document. */
const FED = [
	new RegExp(
		`\\b(?:echo|printf|print)\\b([^\\n;|&]{0,400})\\|[ \\t]{0,4}(?:sudo[ \\t]{1,4})?(?:${SQL}|sh|bash|zsh|python3?|node|perl|ruby|php)(?![\\w-])`,
		"g",
	),
	new RegExp(`\\b${SQL}\\b[^\\n;|&<]{0,300}<<<([^\\n;|&]{0,400})`, "g"),
	new RegExp(
		`\\b${SQL}\\b[^\\n;|&<]{0,300}<<-?[ \\t]{0,4}(\\w{1,40})[^\\n]{0,200}\\n(?<body>[\\s\\S]{0,2000}?)\\n\\1`,
		"g",
	),
];
/** A variable in a statement; one between single quotes is a value there, such as a password being set. */
const IN_STATEMENT = /(')?\$\{?(\w+)\}?(')?/g;
/** Functions that run the text they are given first, in JavaScript, Python and the like. */
const RUNS_TEXT =
	/\b(?:eval|exec|execSync|execFile|execFileSync|spawn|spawnSync|Function|compile|system|popen|Popen|run|call|check_call|check_output|getoutput|execute|executescript|query|raw|runInContext|runInNewContext|runInThisContext|import|__import__|require|setTimeout|setInterval)[ \t]{0,4}\(((?:\$\{|[^,;[\]{\n]){1,200})/g;
/** `x = … name …`, for following a value from one name to another in code. */
const CODE_COPY = /(?<![\w-])(\w{1,80})[ \t]{0,8}=[ \t]{0,8}([^=\s;][^;\n]{0,200})/g;

/** The names in a piece of code, without the words inside its strings. */
function namesIn(code: string): string[] {
	const inStrings = [...code.matchAll(/(')?\$?\{(\w+)\}(')?/g)]
		.filter((m) => !(m[1] && m[3]))
		.map((m) => m[2]);
	const bare = code.replace(/\\?"[^"\n]*"|\\?'[^'\n]*'/g, " ");
	return [...inStrings, ...(bare.match(/[A-Za-z_]\w*/g) ?? [])];
}

/** The variables a text runs as code or sends as a statement. */
function runAsCode(text: string): Set<string> {
	const open = new Set<string>();
	const statement = (arg: string) => {
		for (const [, before, name, after] of arg.matchAll(IN_STATEMENT)) if (!(before && after)) open.add(name);
	};
	if (text.includes("$")) {
		for (const m of text.matchAll(STATEMENT)) statement(m[1]);
		for (const m of text.matchAll(LITE_STATEMENT)) statement(m[1]);
		for (const re of FED) for (const m of text.matchAll(re)) statement(m.groups?.body ?? m[1]);
	}
	const run = new Set<string>();
	for (const [, arg] of text.matchAll(RUNS_TEXT)) for (const name of namesIn(arg)) run.add(name);
	if (run.size > 0) {
		const from = new Map<string, string[]>();
		for (const [, to, value] of text.matchAll(CODE_COPY)) {
			const known = from.get(to);
			if (known) known.push(...namesIn(value));
			else from.set(to, namesIn(value));
		}
		// A Set visits what is added while it is walked.
		for (const name of run) for (const source of from.get(name) ?? []) run.add(source);
	}
	for (const name of run) open.add(name);
	return open;
}

const COPY = /(?<![\w-])(\w+)=["']?\$\{?(\w+)/g;

/** The variables whose value the text runs, opens or connects to, also after copying them to another. */
function openlyUsed(text: string): Set<string> {
	const open = runAsCode(text);
	if (!text.includes("$")) return open;
	for (const m of text.matchAll(RUN)) open.add(m[1]);
	for (const m of text.matchAll(OPENED)) open.add(m[1] ?? m[2] ?? m[3]);
	for (const [, args] of text.matchAll(TAKES_FILES))
		for (const m of args.matchAll(/\$\{?(\w+)/g)) open.add(m[1]);
	const copiedFrom = new Map<string, string[]>();
	for (const [, to, from] of text.matchAll(COPY)) {
		const all = copiedFrom.get(to);
		if (all) all.push(from);
		else copiedFrom.set(to, [from]);
	}
	// A Set visits what is added while it is walked.
	for (const name of open) for (const from of copiedFrom.get(name) ?? []) open.add(from);
	return open;
}

const COMMANDS = new Set(
	(
		"rm rmdir mv cp dd ln sh bash zsh fish sudo su doas curl wget nc ncat ssh scp rsync python python3 node deno bun " +
		"perl ruby php npm npx pnpm yarn pip pip3 uv git gh docker kubectl reboot shutdown halt poweroff kill killall pkill " +
		"chmod chown mkfs eval exec source env xargs find tee cat crontab launchctl systemctl osascript open apt apt-get " +
		"brew make truncate shred unlink touch echo printf export unset diskutil defaults cd ls sed awk tar zip"
	).split(" "),
);

/** Whether a quoted value reads as something to run rather than as a password with spaces or signs in it. */
function looksRun(value: string): boolean {
	if (/\$[({]|`/.test(value)) return true;
	if (!/[\s;|&<>]/.test(value)) return false;
	return value.split(/[\s;|&<>]+/).some((w) => COMMANDS.has(w) || /^-|[/~]/.test(w));
}

const QUOTED = "(?<quote>\\\\?[\"'])(?<value>(?:(?!\\k<quote>)[^\\n]){1,400})(?=\\k<quote>)";

interface Assignment {
	pattern: RegExp;
	/** Written with spaces, where code does the same with names: only a value with a digit counts. */
	spaced?: boolean;
	quoted?: boolean;
}

/** Each with groups `name` and `value`, and nothing after the value. */
const ASSIGNMENTS: Assignment[] = [
	// `API_TOKEN=x`, `?token=x`
	{ pattern: new RegExp(`(?<![\\w-])(?<name>[\\w-]*?${SECRET_NAME})=(?<value>${ASSIGNED})`, "gi") },
	{ pattern: new RegExp(`(?<![A-Za-z0-9_])(?<name>[A-Z0-9_]*?${ENV_NAME})=(?<value>${ASSIGNED})`, "g") },
	// `aws_secret_access_key = x`
	...[
		[`(?<![\\w-])(?<name>[\\w-]*?${SECRET_NAME})`, "gi"],
		[`(?<![A-Za-z0-9_])(?<name>[A-Z0-9_]*?${ENV_NAME})`, "g"],
	].map(([name, flags]) => ({
		pattern: new RegExp(
			`${name}(?:[ \\t]{1,8}=[ \\t]{0,8}|=[ \\t]{1,8})(?<value>${VALUE})(?=[ \\t]{0,8}(?:$|[\\r\\n;,#"'\`}\\\\]))`,
			flags,
		),
		spaced: true,
	})),
	// `PASSWORD="x"`, `"password": "x"`
	{
		pattern: new RegExp(
			`(?<![\\w-])(?<name>[\\w-]*?${SECRET_NAME})(?:\\\\?["'])?[ \\t]{0,40}[:=][ \\t]{0,40}${QUOTED}`,
			"gi",
		),
		quoted: true,
	},
	{ pattern: new RegExp(`(?<![A-Za-z0-9_])(?<name>[A-Z0-9_]*?${ENV_NAME})=${QUOTED}`, "g"), quoted: true },
];

function redactAssignments(text: string): string {
	const open = openlyUsed(text);
	let out = text;
	for (const { pattern, spaced, quoted } of ASSIGNMENTS) {
		out = out.replace(pattern, (...args) => {
			const { name, value } = args.at(-1) as { name: string; value: string };
			const [match, whole, at] = [args[0] as string, args.at(-2) as string, args.at(-3) as number];
			const keep =
				open.has(name) ||
				staysVisible(value) ||
				(spaced && (value.length < 6 || !/\d/.test(value))) ||
				(quoted && (looksRun(value) || (/\s/.test(value) && !/pass|pwd/i.test(name)))) ||
				// `--from-file=token=customers`: the name of an entry, and a file.
				/--from-(?:env-)?file[= ]$/.test(whole.slice(Math.max(0, at - 20), at));
			return keep ? match : match.slice(0, -value.length) + REPLACEMENT;
		});
	}
	return out;
}

const COOKIES =
	/(\b(?:Set-)?Cookie["']?[ \t]{0,8}:[ \t]{0,8}["']?|--cookie(?:=|[ \t]{1,8})["']?)([^\n"']{1,8000})/gi;

function redactCookies(text: string): string {
	return text.replace(COOKIES, (_all, lead: string, pairs: string) => {
		const clean = pairs.replace(
			/([\w.-]{1,100})=([^\s;"',&|<>()$`]+)/g,
			(pair, name: string, value: string) =>
				/^(?:path|domain|expires|max-age|samesite)$/i.test(name) || staysVisible(value) || isWordy(value)
					? pair
					: `${name}=${REPLACEMENT}`,
		);
		return lead + clean;
	});
}

/** Redact well-known credential shapes from `text`, preserving the surrounding text. */
export function redactSecrets(text: string): string {
	let out = redactCookies(redactAssignments(redactKeyBlocks(text)));
	for (const { pattern, always, words } of RULES) {
		out = out.replace(pattern, (...args) => {
			const { lead, value } = args.at(-1) as { lead: string; value: string };
			const keep = !always && (staysVisible(value) || (words && isWordy(value)));
			return lead + (keep ? value : REPLACEMENT);
		});
	}
	return redactFormats(out);
}

/** A long run of base64: a line of key material. A shorter line could be a command, so it stays. */
const KEY_MATERIAL = /[A-Za-z0-9+/]{32,}={0,2}/g;
const KEY_BLOCK = /(-----BEGIN[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----)([\s\S]*?)(?=-----END|$)/g;
/** How far back from an END line with no BEGIN (a clipped block) to look for key material. */
const CLIPPED_BLOCK = 16_384;

/** The material replaced; a long path stays, since anything can be written between the two markers. */
const withoutKey = (body: string) =>
	body.replace(KEY_MATERIAL, (run) => (isWordyPath(run) ? run : REPLACEMENT));

/** Remove the key material inside PEM private key blocks, including blocks clipped at either end. */
function redactKeyBlocks(text: string): string {
	if (!text.includes("PRIVATE KEY")) return text;
	const out = text.replace(KEY_BLOCK, (_all, begin: string, body: string) => begin + withoutKey(body));
	const end = /-----END[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----/.exec(out);
	if (!end || out.slice(0, end.index).includes("-----BEGIN")) return out;
	const from = Math.max(0, end.index - CLIPPED_BLOCK);
	return out.slice(0, from) + withoutKey(out.slice(from, end.index)) + out.slice(end.index);
}
