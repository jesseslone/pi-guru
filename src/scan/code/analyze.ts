/** Reading code for where it connects: one entry point over the per-language readers. */

import type { Arg } from "../../shell/argv.ts";
import type { Language } from "../../shell/runs.ts";
import { type Budget, LineIndex } from "../budget.ts";
import { parseSource } from "./ast.ts";
import { javascriptFacts } from "./javascript.ts";
import type { ModuleFact } from "./model.ts";
import { readOther } from "./other.ts";
import { pythonFacts } from "./python.ts";
import { CodeReader } from "./reader.ts";

/** Where and with what environment the code runs a command, as far as it says. */
export interface SpawnOptions {
	cwd?: string;
	env: { name: string; value: string }[];
}

/** What a reader reports, with 1-based lines. */
export interface CodeSink {
	budget: Budget;
	/** A URL or host in a network position. */
	target(token: string, tool: string, line: number): void;
	unknown(reason: string, line: number): void;
	/** Shell text or an argument list the code runs. */
	shell(text: string, line: number, how: SpawnOptions): void;
	argv(argv: Arg[], line: number, how: SpawnOptions): void;
	/** Code in the same language that it evaluates. */
	code(text: string, line: number): void;
	/** A file it runs: the paths it may mean, relative to the file. False when none exists. */
	imports(candidates: string[], line: number): boolean;
	/** A module it loads. False when it should be a file here and isn't; the judge is told, whichever it is. */
	module(module: ModuleFact, line: number): boolean;
	/** The same for a language read by its text. `sure`: it can only mean a file of this project. */
	loads(name: string, sure: boolean, line: number): void;
	/** Something of this project's that it loads, and that nobody can follow from here. */
	note(what: string): void;
	/** Code adds a folder to its module search. False when the path can't be told. */
	importRoot(path: string, line: number): boolean;
	/** Values of an environment variable the command sets; undefined when it doesn't. */
	variable(name: string): string[] | undefined;
	/** The script's command-line arguments. */
	args: string[];
	script?: string;
	/** The script is run by zx, which gives it `$`. */
	zx?: boolean;
}

/** Words that must appear in code the grammar can't parse before it counts as possibly connecting. */
const NETWORK_WORD =
	/\b(?:requests|urllib2?|urlopen|httpx|aiohttp|socket|smtplib|ftplib|paramiko|boto3|fetch|axios|https?\.(?:get|request)|WebSocket|XMLHttpRequest|child_process|subprocess|os\.(?:system|popen)|exec|eval|curl|wget)\b/;

/** Longest source handed to a parser, which can't be interrupted. */
const MAX_PARSED = 150_000;

/** Deepest bracket nesting handed to a parser. Real code stays far below; crafted input may not. */
const MAX_NESTING = 400;

export function analyzeCode(lang: Language, source: string, sink: CodeSink): void {
	if (lang !== "python" && lang !== "javascript") {
		readOther(source, sink);
		return;
	}
	if (source.length > MAX_PARSED) {
		sink.unknown("the code is too long to read", 1);
		return;
	}
	if (nesting(source) > MAX_NESTING) {
		sink.unknown("the code is nested too deeply to read", 1);
		return;
	}
	const types = lang === "javascript" && /\.[mc]?ts$/.test(sink.script ?? "");
	const root = parseSource(lang === "python" ? "python" : types ? "TypeScript" : "Tsx", source, sink.budget);
	if (!root) {
		sink.unknown("the code could not be parsed", 1);
		return;
	}
	const facts = lang === "python" ? pythonFacts(root, sink.budget) : javascriptFacts(root, sink.budget);
	if (sink.budget.check()) return;
	const lines = new LineIndex(source);
	new CodeReader(facts, sink, (pos) => lines.lineAt(pos), lang).read();
	if (facts.broken) {
		// Part of it didn't parse, so read that by its text as well.
		const m = NETWORK_WORD.exec(source);
		if (m) sink.unknown("part of the code could not be parsed", lines.lineAt(m.index));
	}
}

function nesting(source: string): number {
	let depth = 0;
	let most = 0;
	for (let i = 0; i < source.length; i++) {
		const c = source.charCodeAt(i);
		if (c === 40 || c === 91 || c === 123) most = Math.max(most, ++depth);
		else if ((c === 41 || c === 93 || c === 125) && depth > 0) depth--;
	}
	return most;
}
