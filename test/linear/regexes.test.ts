import { describe, expect, it } from "vitest";
import { superlinear } from "./cost.ts";
import { pumpsOf, textOf } from "./pumps.ts";
import { regexesIn } from "./regexes.ts";

/**
 * Slice 40, B3: one bad regular expression on one line of a built file froze pi for minutes, and no time
 * limit can stop one that has started. So every expression that sees file, tool or command text is given
 * hostile text worked out from it, at growing sizes, in processor time.
 */
const READS_TEXT = [
	..."src/scan src/shell src/sites src/assess src/blocklist src/browser".split(" "),
	...`redact visible fence protect hard-deny run-files run-code preview normalize classify allows judge-view linear
	pipeline picture`
		.split(/\s+/)
		.map((n) => `src/${n}.ts`),
];

const { written, built } = regexesIn(READS_TEXT);

/** The worst growth over every hostile text, for a search through all of it. */
function worst(source: string, flags: string): string | undefined {
	const all = new RegExp(source, flags.includes("g") ? flags : `${flags}g`);
	for (const p of pumpsOf(source, flags)) {
		const grew = superlinear((length) => {
			let n = 0;
			for (const _ of textOf(p, length).matchAll(all)) n++;
			return n;
		});
		if (grew) return `${JSON.stringify(p)}: ${grew}`;
	}
	return undefined;
}

describe("the check itself", () => {
	it.each([
		["(a+)+$", "g"],
		["=+$", ""],
		["\\s+#.*$", ""],
		["^\\s*x", "gm"],
		["(\\w+)\\s*(\\w+)=", ""],
		["\\{[^}]*\\}", "g"],
		["(?:([\"'])(?:\\\\.|(?!\\1)[^\\\\\\n])*\\1\\s{0,40}\\+\\s{0,40}){1,}", "g"],
		["\\[ref=([^\\]]+)\\]", "g"],
	])("finds /%s/%s", (source, flags) => expect(worst(source, flags)).toBeDefined());

	it.each([
		["\\w+", "g"],
		['"[^"\\n]{0,40}"', "g"],
		["^\\w+\\s*=", ""],
		["a|b|c", "g"],
	])("passes /%s/%s", (source, flags) => expect(worst(source, flags)).toBeUndefined());
});

describe("every regular expression is linear in the text", () => {
	const files = new Map<string, Map<string, (typeof written)[number]>>();
	const seen = new Set<string>();
	for (const w of written) {
		const key = `/${w.source}/${w.flags}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const file = w.where.replace(/:\d+$/, "");
		files.set(file, (files.get(file) ?? new Map()).set(key, w));
	}
	it.each([...files.keys()])(
		"%s",
		(file) => {
			const bad = [...(files.get(file) ?? [])].flatMap(([key, w]) => {
				const grew = worst(w.source, w.flags);
				return grew ? [`${w.where} ${key.slice(0, 200)} ${grew}`] : [];
			});
			expect(bad).toEqual([]);
		},
		120_000,
	);

	// These are put together at run time, so they are tried through the functions that use them (readers.test.ts).
	it("knows every place an expression is built", () => {
		const count = Object.fromEntries(
			[...new Set(built)].map((f) => [f, built.filter((b) => b === f).length]),
		);
		expect(count).toEqual({
			"src/assess/touches.ts": 1,
			"src/browser/tools.ts": 2,
			"src/hard-deny.ts": 1,
			"src/protect.ts": 2,
			"src/redact.ts": 10,
			"src/run-files.ts": 1,
			"src/scan/code/network.ts": 1,
			"src/scan/engine.ts": 2,
			"src/scan/make.ts": 2,
			"src/sites/codemode.ts": 1,
		});
	});
});
