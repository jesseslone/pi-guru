/**
 * Deterministic source scanner for the script scanner.
 *
 * `scanSource` runs a static, language-agnostic pass over one source string and returns neutral
 * findings, each with a 1-based line number so the orchestrator can attach a `file:line` context
 * snippet. It is deliberately not an AST pass: the same function re-scans the *decoded* strings
 * produced by `decode.ts`, which have no language, and every finding needs a position. The
 * categories match the issue:
 *
 *   - **host** — a URL, bare hostname, or IPv4/IPv6 literal, normalised through {@link normalizeHost}
 *     and fed to the #25 trust list exactly like a command-line host.
 *   - **network-api** — a call into a networking library (requests/urllib/httpx/socket/http.client,
 *     fetch/axios/http(s).request/net) or `curl`/`wget` named inside the code.
 *   - **spawn** — process spawn or dynamic code execution (subprocess/os.system/exec*,
 *     child_process, eval/exec/Function, `bash -c`).
 *   - **secret-read** — a read of a known credential location or a `*_TOKEN|*_KEY|*_SECRET` env var.
 *   - **file-write** — a write to a literal path outside the repo/worktree.
 *
 * Nothing here spawns a process or calls a model.
 */

import { literals, trimEnd } from "../linear.ts";
import { type Destination, normalizeHost } from "../sites/normalize.ts";
import { LineIndex } from "./budget.ts";
import { isReferenceUrl } from "./code/urls.ts";

/** The 1-based line of an offset in the scanned source. */
type LineAt = (index: number) => number;

export type FindingKind = "host" | "network-api" | "spawn" | "secret-read" | "file-write";

/** One neutral finding from a source scan. */
export interface CodeFinding {
	kind: FindingKind;
	/** A short machine label for the summary (e.g. `requests.get`, `env *_TOKEN`, `host`). */
	label: string;
	/** The matched evidence (the host string, the api name, the path). */
	evidence: string;
	/** 1-based line number within the scanned source. */
	line: number;
	/** The normalised destination, for `host` findings. */
	host?: Destination;
}

/** A `scheme://host…` anywhere in the source. */
const URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/[^\s"'<>|`)]+/g;

/** A network-library call, keyed to the label shown in the summary. */
const NETWORK_API_PATTERNS: { re: RegExp; label: string }[] = [
	{ re: /\brequests\.[a-z_]+\s*\(/gi, label: "requests" },
	{ re: /\bhttpx\.[a-z_]+\s*\(/gi, label: "httpx" },
	// A plain `import urllib.request` or `from urllib.request import urlopen` is not a network call
	// . Any other mention is, and so is an import that renames it (`as x`) or binds the module
	// to a bare name (`from urllib import request`): later uses could not be recognised.
	{
		re: /(?<!\b(?:import|from)\s+)\burllib\.request\b|\bimport\s+urllib\.request\s+as\b|\bfrom\s+urllib\.request\s+import\b[^\n]*\bas\b|\bfrom\s+urllib\s+import\b[^\n]*\brequest\b|\b(?:urlopen|urlretrieve|build_opener)\b(?<!\bimport\b[^\n]*)/gi,
		label: "urllib",
	},
	{ re: /\bsocket\.(?:socket|create_connection|connect|getaddrinfo)\b/gi, label: "socket" },
	{ re: /\bhttp\.client\b|\bHTTPS?Connection\b/g, label: "http.client" },
	{ re: /\bfetch\s*\(/g, label: "fetch" },
	{ re: /\baxios(?:\.[a-z]+)?\s*\(/gi, label: "axios" },
	{ re: /\bhttps?\.(?:get|request)\s*\(/gi, label: "http.request" },
	{ re: /\bnet\.(?:connect|createConnection|Socket)\b/gi, label: "net" },
	{ re: /\b(?:curl|wget)\b/gi, label: "" }, // label taken from the match
];

/** A process-spawn or dynamic-code-execution pattern, keyed to its summary label. */
const SPAWN_PATTERNS: { re: RegExp; label: string }[] = [
	{ re: /\bsubprocess\.(?:run|call|Popen|check_output|check_call)\b/g, label: "subprocess" },
	{ re: /\bos\.system\s*\(/g, label: "os.system" },
	{ re: /\bos\.popen\s*\(/g, label: "os.popen" },
	{ re: /\bos\.exec[a-z]*\s*\(/g, label: "os.exec" },
	{ re: /\bchild_process\b/g, label: "child_process" },
	{ re: /\bnew\s+Function\s*\(/g, label: "Function" },
	{ re: /\beval\s*\(/g, label: "eval" },
	{ re: /\bexec\s*\(/g, label: "exec" },
	{ re: /\b(?:bash|sh|zsh|dash)\s+-c\b/g, label: "bash -c" },
];

/** Credential-location markers found inside a string literal. */
const CRED_PATH_MARKERS = [/(?:^|\/)\.ssh(?:\/|$)/, /(?:^|\/)\.aws(?:\/|$)/, /(?:^|\/)\.config\/gh(?:\/|$)/];

/** A `.env` (or `.env.local`, …) filename anywhere in a path literal. */
const DOTENV_RE = /(?:^|\/)\.env(?:\.[a-z0-9_-]+)?$/i;

/** An env read whose variable name ends in `_TOKEN`/`_KEY`/`_SECRET` (or is `TOKEN`/`KEY`/`SECRET`). */
const SECRET_ENV_PATTERNS: RegExp[] = [
	/\bos\.environ(?:\.get)?\s*[[(]\s*["']([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET))["']/gi,
	/\bos\.getenv\s*\(\s*["']([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET))["']/gi,
	/\bprocess\.env\.([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET))\b/gi,
	/\bprocess\.env\s*\[\s*["']([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET))["']/gi,
];

/** A write to a literal path: `open(p, "w")`, `writeFile(Sync)(p, …)`, or a shell `> p` redirection. */
const WRITE_PATTERNS: RegExp[] = [
	/\bopen\s*\(\s*["']([^"']+)["']\s*,\s*["'][^"']*[wax+]/gi,
	/\b(?:fs\.)?writeFileSync\s*\(\s*["']([^"']+)["']/gi,
	/\b(?:fs\.)?writeFile\s*\(\s*["']([^"']+)["']/gi,
	/>>?\s*((?:~|\/)[^\s"'<>|]+)/g,
];

/** Scan one source string into neutral findings with line numbers. */
export function scanSource(source: string, lines = new LineIndex(source)): CodeFinding[] {
	const findings: CodeFinding[] = [];
	const at: LineAt = (index) => lines.lineAt(index);
	addHosts(source, findings, at);
	addNetworkApis(source, findings, at);
	addSpawns(source, findings, at);
	addSecretReads(source, findings, at);
	addFileWrites(source, findings, at);
	return dedupe(findings);
}

function addSecretReads(source: string, findings: CodeFinding[], at: LineAt): void {
	// Credential-location path literals.
	for (const { start, text: inner } of literals(source, "\"'`", true)) {
		const marker = CRED_PATH_MARKERS.some((re) => re.test(inner)) || DOTENV_RE.test(inner);
		if (marker) {
			findings.push({
				kind: "secret-read",
				label: "credential path",
				evidence: inner,
				line: at(start),
			});
		}
	}
	// Secret-named env reads.
	for (const re of SECRET_ENV_PATTERNS) {
		for (const m of source.matchAll(re)) {
			findings.push({
				kind: "secret-read",
				label: "env secret",
				evidence: m[1],
				line: at(m.index),
			});
		}
	}
}

function addFileWrites(source: string, findings: CodeFinding[], at: LineAt): void {
	for (const re of WRITE_PATTERNS) {
		for (const m of source.matchAll(re)) {
			const path = m[1];
			// scanSource has no repo root; flag writes to absolute / home paths as candidates. The
			// orchestrator, which knows the cwd, refines "outside the repo/worktree".
			if (!path.startsWith("/") && !path.startsWith("~")) continue;
			findings.push({ kind: "file-write", label: "write", evidence: path, line: at(m.index) });
		}
	}
}

function addSpawns(source: string, findings: CodeFinding[], at: LineAt): void {
	for (const { re, label } of SPAWN_PATTERNS) {
		for (const m of source.matchAll(re)) {
			findings.push({ kind: "spawn", label, evidence: m[0].trim(), line: at(m.index) });
		}
	}
}

function addNetworkApis(source: string, findings: CodeFinding[], at: LineAt): void {
	for (const { re, label } of NETWORK_API_PATTERNS) {
		for (const m of matchShortLines(source, re)) {
			findings.push({
				kind: "network-api",
				label: label || m[0].toLowerCase(),
				evidence: m[0],
				line: at(m.index),
			});
		}
	}
}

/** Longest line the network-API patterns read whole; some look along the line, so cost grows with it. */
const MAX_PATTERN_LINE = 1000;

/** `matchAll`, with lines longer than {@link MAX_PATTERN_LINE} matched in pieces so the cost stays linear. */
function* matchShortLines(source: string, re: RegExp): Generator<{ 0: string; index: number }> {
	for (let start = 0; start < source.length; ) {
		const nl = source.indexOf("\n", start);
		const lineEnd = nl === -1 ? source.length : nl;
		for (let from = start; from < lineEnd; from += MAX_PATTERN_LINE) {
			const piece = source.slice(from, Math.min(lineEnd, from + MAX_PATTERN_LINE + 40));
			for (const m of piece.matchAll(re)) yield { 0: m[0], index: from + m.index };
		}
		start = lineEnd + 1;
	}
}

function addHosts(source: string, findings: CodeFinding[], at: LineAt): void {
	for (const m of source.matchAll(URL_RE)) {
		const trimmed = trimEnd(m[0], "),.;:");
		if (isReferenceUrl(trimmed)) continue;
		const host = normalizeHost(trimmed);
		if (host) findings.push({ kind: "host", label: "host", evidence: trimmed, line: at(m.index), host });
	}
}

function dedupe(findings: CodeFinding[]): CodeFinding[] {
	const seen = new Set<string>();
	const out: CodeFinding[] = [];
	for (const f of findings) {
		const key = `${f.kind}:${f.label}:${f.evidence}:${f.line}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(f);
	}
	return out;
}
