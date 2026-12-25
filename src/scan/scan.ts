/**
 * The script-scan orchestrator: ties the resolver, the source scanner, and the decoder
 * into one structured {@link ScriptScan} the site stage and the judge summary consume.
 *
 * For a script-running command it resolves the sources that will run, scans each for hosts and risky
 * APIs, decodes each to a fixed point and re-scans every decoded string, then classifies the result:
 * which hosts were named (and whether a host or network API was visible only after decoding —
 * "obfuscated"), whether a network API has a target built at runtime ("dynamic"), and which parts
 * could not be read at all. Every finding carries a `file:line` context snippet, quoted as data for
 * the judge and shown at the site prompt.
 *
 * Deterministic and side-effect-free beyond the injected filesystem probe: no model, no execution.
 */

import { createHash } from "node:crypto";
import type { Destination } from "../sites/normalize.ts";
import { Budget, LineIndex } from "./budget.ts";
import { type CodeFinding, type FindingKind, scanSource } from "./code-scan.ts";
import { decodeToFixedPoint } from "./decode.ts";
import { Engine, type NotRead, type Unknown } from "./engine.ts";
import type { ResolvedTarget, ResolveOptions, ScanProbe, UnscannablePart } from "./resolve.ts";

/** A `file:line` code snippet: the matched line with a little context, quoted as data downstream. */
export interface Snippet {
	/** The file path or inline origin the match came from. */
	origin: string;
	/** 1-based line of the match within that origin. */
	line: number;
	/** The matched line plus a few lines around it (each capped in length). */
	text: string;
}

/** A host named by the scanned code, with where it was found and whether it was hidden by encoding. */
export interface ScanHostFinding {
	host: Destination;
	origin: string;
	line: number;
	/** True when the host was visible only after decoding an obfuscated fragment. */
	obfuscated: boolean;
	/** The decode chain, when obfuscated (e.g. `["base64", "hex"]`). */
	encodings?: string[];
	/** The original encoded fragment, when obfuscated. */
	encoded?: string;
	snippet: Snippet;
}

/** A risky non-host finding (network API, spawn/eval, secret read, out-of-repo write). */
export interface ScanRiskyFinding {
	kind: Exclude<FindingKind, "host">;
	label: string;
	evidence: string;
	origin: string;
	line: number;
	obfuscated: boolean;
	encodings?: string[];
	encoded?: string;
	snippet: Snippet;
}

/** A string the decoder recovered, for the summary's "decoded strings" section. */
export interface DecodedFinding {
	origin: string;
	line: number;
	encodings: string[];
	encoded: string;
	decoded: string;
}

export interface ScriptScan {
	/** True when the command runs code beyond its own text. */
	scanned: boolean;
	/** Hosts named by the command itself, as opposed to the code it runs. */
	commandHosts: Destination[];
	/** Everything that connects, or might, to a place that couldn't be read. Never empty by omission. */
	unknowns: Unknown[];
	/** The files/inline fragments scanned, for the summary and the TOCTOU recheck. */
	files: ScannedOrigin[];
	hosts: ScanHostFinding[];
	risky: ScanRiskyFinding[];
	decoded: DecodedFinding[];
	unscannable: UnscannablePart[];
	/** Something connects to a target built at run time. */
	dynamicTarget: boolean;
	/** Paths the call and its scripts write, as far as they can be told; lower case. */
	written: string[];
	/** Files the call writes and then runs, with the text it gives them. */
	made: ReadonlyMap<string, string>;
	/** Every file the scan looked into. */
	opened: string[];
	/** Files other programs act on, and settings files that run by their name. */
	aside: string[];
	/** Code that will run and was not read, with no sign that it connects anywhere. */
	notRead: NotRead[];
	/** Files that run because of their name and place, not because anything names them. */
	loads: { dir: string; pattern: RegExp }[];
	/** Hosts, by the look of them, given to tools nobody knows. */
	mentioned: { host: string; tool: string }[];
	/** The code that will run, as read. */
	sources: ResolvedTarget[];
	/** A host or network API was visible only after decoding → always ask ("obfuscated"). */
	obfuscated: boolean;
}

/** A scanned origin and (for a file) its content hash, for the TOCTOU recheck. */
export interface ScannedOrigin {
	origin: string;
	path?: string;
	hash?: string;
}

/** Context window defaults for a snippet. */
const SNIPPET_BEFORE = 2;
const SNIPPET_AFTER = 2;
const SNIPPET_MAX_LINE = 200;

/** Read a command and all the code it will run into a structured {@link ScriptScan}. */
export function scanScript(command: string, probe: ScanProbe, opts: ResolveOptions = {}): ScriptScan {
	return scanCall(new Engine(probe, { ...opts, budget: opts.budget ?? new Budget() }), command);
}

/** {@link scanScript} with an engine of the caller's, who may want what else it found. */
export function scanCall(engine: Engine, command: string): ScriptScan {
	const { budget } = engine;
	engine.run(command);
	const scan: ScriptScan = {
		scanned: engine.ranCode,
		commandHosts: engine.hosts.flatMap((h) => (h.origin === undefined ? [h.host] : [])),
		files: engine.ranCode
			? [...engine.targets, ...engine.configs].map((t) => ({ origin: t.origin, path: t.path, hash: t.hash }))
			: [],
		hosts: [],
		risky: [],
		decoded: [],
		unscannable: engine.unscannable,
		unknowns: engine.unknowns,
		dynamicTarget: false,
		written: [...engine.written],
		made: engine.made,
		opened: [...engine.opened],
		aside: [...engine.aside, ...engine.settingsFiles()],
		notRead: engine.notRead,
		mentioned: engine.mentioned,
		loads: engine.loads,
		sources: [...engine.shown, ...engine.targets, ...engine.handed],
		obfuscated: false,
	};

	const linesOf = new Map(engine.targets.map((t) => [t.origin, new LineIndex(t.source)]));
	const seenHosts = new Set<string>();
	for (const h of engine.hosts) {
		if (h.origin === undefined) continue;
		const key = `${h.host.ascii} ${h.origin}`;
		if (seenHosts.has(key)) continue;
		seenHosts.add(key);
		const lines = linesOf.get(h.origin) ?? new LineIndex("");
		scan.hosts.push({
			host: h.host,
			origin: h.origin,
			line: h.line,
			obfuscated: false,
			snippet: contextSnippet(lines, h.line, h.origin),
		});
	}

	const plain = new Set(engine.hosts.map((h) => h.host.ascii));
	for (const target of engine.targets) {
		if (budget.check()) break;
		const source = target.source;
		const lines = linesOf.get(target.origin) ?? new LineIndex(source);
		for (const f of scanSource(source, lines)) {
			if (budget.spent()) break;
			// Hosts come from the reader, which knows a comment from a connection.
			if (f.kind !== "host") addFinding(scan, f, target.origin, lines, false);
		}
		// Decode every obfuscation to a fixed point and scan each decoded string. A finding that
		// only surfaces here was hidden by encoding, so it is marked obfuscated.
		for (const d of decodeToFixedPoint(source, { budget })) {
			if (budget.spent()) break;
			const encLine = lines.lineAt(d.index);
			scan.decoded.push({
				origin: target.origin,
				line: encLine,
				encodings: d.encodings,
				encoded: d.source,
				decoded: d.value,
			});
			for (const f of scanSource(d.value)) {
				// A URL split over lines with `+` isn't hidden when its host is in plain sight too.
				if (f.host && plain.has(f.host.ascii)) continue;
				addFinding(scan, { ...f, line: encLine }, target.origin, lines, true, {
					encodings: d.encodings,
					encoded: d.source,
				});
			}
		}
	}
	if (budget.check() && !engine.unscannable.some((u) => u.origin === "scan")) engine.noteOutOfTime();

	// "Obfuscated network target": a host or network API visible only after decoding.
	scan.obfuscated =
		scan.hosts.some((h) => h.obfuscated) || scan.risky.some((r) => r.obfuscated && r.kind === "network-api");
	scan.dynamicTarget = scan.unknowns.some((u) => !u.unread);
	dedupeDecoded(scan);
	const flagged = new Map<string, Set<number>>();
	for (const { origin, line } of [...scan.risky, ...scan.hosts, ...scan.unknowns, ...scan.decoded])
		if (origin !== undefined) flagged.set(origin, (flagged.get(origin) ?? new Set()).add(line));
	scan.sources = scan.sources.map((s) => ({ ...s, flagged: [...(flagged.get(s.origin) ?? [])] }));
	return scan;
}

/**
 * The TOCTOU recheck: true when any scanned file's bytes differ from the hash recorded
 * at scan time (or the file has vanished). The extension calls this between the site decision and
 * letting the call run; a `true` means the scan is stale and the call must be re-scanned.
 */
export function filesChanged(files: ScannedOrigin[], probe: ScanProbe): boolean {
	for (const f of files) {
		if (!f.path || !f.hash) continue; // inline sources have no file to recheck
		const bytes = probe.readFile(f.path);
		const now = bytes === undefined ? undefined : createHash("sha256").update(bytes).digest("hex");
		if (now !== f.hash) return true;
	}
	return false;
}

function dedupeDecoded(scan: ScriptScan): void {
	const seen = new Set<string>();
	scan.decoded = scan.decoded.filter((d) => {
		const key = `${d.origin}:${d.encoded}:${d.decoded}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Record one code finding into the scan, splitting host vs risky and attaching a snippet. */
function addFinding(
	scan: ScriptScan,
	f: CodeFinding,
	origin: string,
	lines: LineIndex,
	obfuscated: boolean,
	decode?: { encodings: string[]; encoded: string },
): void {
	const snippet = contextSnippet(lines, f.line, origin);
	if (f.kind === "host" && f.host) {
		scan.hosts.push({
			host: f.host,
			origin,
			line: f.line,
			obfuscated,
			encodings: decode?.encodings,
			encoded: decode?.encoded,
			snippet,
		});
	} else if (f.kind !== "host") {
		scan.risky.push({
			kind: f.kind,
			label: f.label,
			evidence: f.evidence,
			origin,
			line: f.line,
			obfuscated,
			encodings: decode?.encodings,
			encoded: decode?.encoded,
			snippet,
		});
	}
}

/** The matched line with `SNIPPET_BEFORE`/`SNIPPET_AFTER` lines of context, each length-capped. */
function contextSnippet(lines: LineIndex, line: number, origin: string): Snippet {
	return { origin, line, text: lines.text(line - SNIPPET_BEFORE, line + SNIPPET_AFTER, SNIPPET_MAX_LINE) };
}
