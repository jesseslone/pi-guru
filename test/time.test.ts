/**
 * Round 2, H5: text from a page or a tool must be handled in linear time, or one line of it freezes pi.
 * Each function that reads tool output is given hostile text of 100,000 characters, in processor time so a
 * busy machine does not fail the test. The quadratic versions took from 8 seconds to 2 minutes at this size.
 */
import { describe, expect, it } from "vitest";
import { agentText, dialogText } from "../src/agent-text.ts";
import { observeBrowserResult, scriptHosts } from "../src/browser/browser.ts";
import { GivenAddresses } from "../src/browser/given.ts";
import { ReadIndex } from "../src/browser/reads.ts";
import { BrowserState, reportedPage, snapshotElements, snapshotOf } from "../src/browser/state.ts";
import { browserFiles } from "../src/browser/tools.ts";
import { Written } from "../src/browser/written.ts";
import { defaultBrowserConfig } from "../src/config.ts";
import { cleanUntrusted, quoteValue } from "../src/fence.ts";
import { judgeView } from "../src/judge-view.ts";
import { buildToolOutput, conversationWithSources, typedPart } from "../src/provenance.ts";
import { redactSecrets } from "../src/redact.ts";
import { parseTarget } from "../src/sites/url.ts";
import { visible } from "../src/visible.ts";

const N = 100_000;
const BROWSER = defaultBrowserConfig();
const LIMIT_MS = 1000;
const rep = (s: string) => s.repeat(Math.ceil(N / s.length));
const A = "https://a.example/";

const HOSTILE: Record<string, string> = {
	"closing brackets after an address": A + rep(")"),
	"brackets both ways": A + rep("()") + rep(")"),
	"dots, then a letter": `${A}${rep(".")}x`,
	"punctuation, then a bracket": A + rep(".)"),
	"addresses with nothing between": rep(A),
	"different addresses": Array.from({ length: N / 25 }, (_, i) => `${A}${i}/x`).join("\n"),
	"control characters in an address": `${A}${rep("\u0001")}x`,
	"redirects in redirects": `${A}?u=${rep("https%3A%2F%2Fb.example%2F%3Fu%3D")}`,
	parameters: `${A}?${rep("a=b.example/&")}`,
	"dotted name": rep("a."),
	"dotted name with a slash": `${rep("a.")}example/`,
	hyphens: rep("a-"),
	letters: rep("a"),
	capitals: rep("A"),
	digits: rep("1"),
	"mixed letters and digits": rep("a1B2"),
	"different tokens": Array.from({ length: N / 25 }, (_, i) => `tok${i * 7919}abcdefghijkl`).join("\n"),
	spaces: rep(" "),
	"spaces after a word": `x${rep(" ")}x`,
	newlines: rep("\n"),
	"percent signs": rep("%25"),
	"broken percent signs": rep("%f"),
	entities: rep("&#38;"),
	backslashes: rep("\\"),
	"backslash escapes": rep("\\u005c"),
	quotes: rep('"'),
	"single quotes": rep("'"),
	"quote and word": rep("'a."),
	"open tags": rep('<file name="'),
	"tags in pairs": rep('<file name="a">x</file>'),
	colons: rep("://"),
	credentials: rep("https://a:"),
	"secret names": rep("token"),
	"secret names, assigned": rep("password="),
	"secret names, spaced": rep("PASSWORD = "),
	"secret name, long gap": `password${rep(" ")}= x`,
	"secret in quotes, unclosed": `password="${rep("a b ")}`,
	cookies: `Cookie: ${rep("a=b; ")}`,
	"cookie names": rep("Cookie: "),
	"curl options": rep("curl -u "),
	"curl, unclosed quotes": rep("curl '"),
	mysql: rep("mysql "),
	"statements, unclosed": `$${rep('psql -c "')}`,
	"here-documents": `$${rep("psql <<a\n")}`,
	"code that runs text": rep("eval("),
	"names passed on in code": `eval(a)${rep("a=b\n")}`,
	variables: rep("$A "),
	"variables passed on": Array.from({ length: N / 20 }, (_, i) => `A${i + 1}=$A${i}`).join(" "),
	"key blocks": rep("-----BEGIN PRIVATE KEY-----"),
	"key block ends": rep("-----END PRIVATE KEY-----"),
	headers: rep("the person's own "),
	"header, long gap": `the${rep(" ")}person`,
	"brackets for headers": rep("[ "),
	markers: rep("<<"),
	turns: rep("User: x\n"),
	"turn marks": rep("> * "),
	"zero-width characters": rep("\u200d"),
	accents: rep("e\u0301"),
	"page headers": rep("### Page\n- Page URL: x\n"),
	"section marks": rep("### "),
	"deep snapshot": Array.from({ length: 800 }, (_, i) => `${" ".repeat(i)}- generic [ref=e${i}]:`).join("\n"),
	"snapshot attributes": `- link "x"${rep(" [a]")}`,
	"snapshot quotes": `- '${rep("''")}`,
	"snapshot links": rep('- link "a" [ref=e1]:\n  - /url: /a/b\n'),
	"path options": rep("path: "),
	"path option, long gap": `path:${rep(" ")}x`,
	"file inputs": rep("setInputFiles("),
	"file input, long gap": `setInputFiles(${rep(" ")}x`,
	"file input, commas": `setInputFiles(${rep(",")}`,
};

const page = "https://news.example/";
const report = (body: string) =>
	`### Page\n- Page URL: ${page}\n- Page Title: t\n### Snapshot\n\`\`\`yaml\n- text: ${body}\n\`\`\``;
const deps = () => ({
	state: new BrowserState(),
	given: new GivenAddresses(),
	reads: new ReadIndex(),
	taint: { tainted: false },
	searchEngines: new Set<string>(),
	note: () => {},
});
const result = (text: string) => ({
	type: "message",
	message: { role: "toolResult", toolName: "read", content: [{ type: "text", text }] },
});
const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });

const FUNCTIONS: Record<string, (text: string) => unknown> = {
	"a snapshot result": (t) => observeBrowserResult("browser_snapshot", report(t), deps(), BROWSER),
	"a result with no header": (t) => observeBrowserResult("browser_snapshot", t, deps(), BROWSER),
	"a search tool's result": (t) => observeBrowserResult("web_search", t, deps(), BROWSER),
	"addresses the person typed": (t) => new GivenAddresses().fromPerson(t),
	"addresses in text, then looked up": (t) => {
		const g = new GivenAddresses();
		g.wrote({ content: t });
		g.fromText(t, page);
		g.wrote({ content: t });
		return g.has(t);
	},
	"what the agent wrote": (t) => new Written().add(t),
	"local text read": (t) => new ReadIndex().add(t),
	"local text from Bash": (t) => new ReadIndex().addBash(t),
	"local text looked for": (t) => {
		const r = new ReadIndex();
		r.add(HOSTILE["different tokens"]);
		return r.findIn(t);
	},
	"the page a result reports": (t) => reportedPage("browser_tabs", `### Result\n${t}`),
	"the snapshot in a result": (t) => snapshotOf(t),
	"snapshot elements": (t) => snapshotElements(t, page),
	"one address": (t) => parseTarget(t),
	"hosts in a script": (t) => scriptHosts(t),
	"files in a script": (t) => browserFiles("browser_evaluate", { function: t }, BROWSER),
	"local phrases looked for": (t) => {
		const r = new ReadIndex();
		r.add(t);
		return r.isFree(t);
	},
	"a plain dialog": (t) => dialogText([agentText(t)]),
	redaction: redactSecrets,
	"hidden characters": visible,
	"text for the judge": cleanUntrusted,
	"a quoted value": quoteValue,
	"the judge's view of a call": judgeView,
	"typed and attached text": typedPart,
	"recent tool output": (t) => buildToolOutput([result(t)]),
	"the conversation": (t) => conversationWithSources([user(t)], true),
};

it("300,000 different tokens, and many that start alike, are taken in and looked for in linear time", () => {
	const before = process.cpuUsage();
	const many = new ReadIndex();
	many.add(Array.from({ length: 300_000 }, (_, i) => `tok${i}abcdefghijkl`).join("\n"));
	expect(many.size).toBe(20_000);
	expect(many.findIn("x tok299999abcdefghijkl")).toBe("tok299999abcdefghijkl");
	const alike = new ReadIndex();
	alike.add(
		Array.from({ length: 20_000 }, (_, i) => `aaaaaaaaaaaaaaaa1${"b".repeat(i % 50)}${i}`).join("\n"),
	);
	alike.findIn("aaaaaaaaaaaaaaaa1".repeat(20_000));
	const used = process.cpuUsage(before);
	expect((used.user + used.system) / 1000).toBeLessThan(6000);
});

describe("text from a page or a tool is handled in linear time (H5)", () => {
	it.each(Object.keys(FUNCTIONS))("%s", (name) => {
		const slow: string[] = [];
		for (const [label, text] of Object.entries(HOSTILE)) {
			const before = process.cpuUsage();
			FUNCTIONS[name](text);
			const used = process.cpuUsage(before);
			const ms = Math.round((used.user + used.system) / 1000);
			if (process.env.SHOW_TIMES && ms > 150) console.log(`${ms} ms: ${name}, ${label}`);
			if (ms > LIMIT_MS) slow.push(`${label}: ${ms} ms`);
		}
		expect(slow).toEqual([]);
	});
});
