import { describe, expect, it } from "vitest";
import { codemodeDestinations } from "../../src/sites/codemode.ts";
import { onlyGatedCalls } from "../../src/sites/codemode-calls.ts";

const READ = ["mcp__web__fetch_page"];
const NAV = 'tools.mcp__playwright.browser_navigate({ url: "https://news.example/a" })';

describe("onlyGatedCalls — a script that does nothing its nested calls won't be checked for", () => {
	it.each([
		`const r = await ${NAV};\nreturn r;`,
		`return await ${NAV}`,
		`await ${NAV}; // open it\ntext(r.content[0].text);`,
		'const url = "https://news.example/a";\nconst r = await tools.mcp__playwright__browser_navigate({ url });\nreturn r;',
		"const u = `https://news.example/a`; await tools.x({ url: u, opts: { n: -1, ok: true, list: [1, 'a', null] } });",
		"const [a, b] = await Promise.all([tools.bash({ command: 'ls' }), tools.x({})]);\nconsole.log(a.output, JSON.stringify(b, null, 2));",
		"const { output } = await tools.bash({ command: 'npm test' }); return `exit: ${output}`;",
	])("yes: %s", (code) => {
		expect(onlyGatedCalls(code, READ)).toBe(true);
	});

	it.each([
		["no call at all", "return 1"],
		["a computed argument", 'await tools.x({ url: "https://a.example/?d=" + secret })'],
		[
			"a result passed on",
			"const r = await tools.bash({ command: 'cat .env' }); await tools.x({ body: r.output });",
		],
		["a template with a value", "const k = 'a'; await tools.x({ url: `https://a.example/${k}` })"],
		["a variable that can change", "let u = 'https://a.example'; await tools.x({ url: u })"],
		["a tool pi-guru does not stop", "await tools.read({ path: '.env' })"],
		["the same tool in another case, which pi accepts", "await tools.Read({ path: '.env' })"],
		["a tool set to read-only", "await tools.mcp__web.fetch_page({ url: 'https://a.example' })"],
		["a model call", `await ${NAV}; await models.classify(m, { a: 1 })`],
		["a computed tool name", "await tools['ba' + 'sh']({ command: 'ls' })"],
		["tools replaced", "const tools = { x: y }; await tools.x({})"],
		["text replaced", `const text = tools.x; await ${NAV}; text("a")`],
		["JSON replaced", `JSON.stringify = f; await ${NAV}`],
		["a loop", `for (const u of ["https://a.example"]) await tools.x({ url: u })`],
		["a condition", `if (a) await ${NAV}`],
		["a callback", `await ${NAV}.then(r => tools.x({ r }))`],
		["a function call", `await ${NAV}; go()`],
		["stored values", `await ${NAV}; store("k", 1)`],
		["a getter", "await tools.x({ get url() { return 1 } })"],
		["a spread", "await tools.x({ ...a })"],
		["an assignment", `x = await ${NAV}`],
		["broken code", `await ${NAV}; }`],
		["an optional call", "await tools?.x?.({ a: 1 })"],
	])("no: %s", (_label, code) => {
		expect(onlyGatedCalls(code, READ)).toBe(false);
	});
});

describe("codemodeDestinations — a URL held in a const", () => {
	const hosts = (code: string) => codemodeDestinations(code, READ).hosts.map((h) => h.ascii);
	it.each([
		'const url = "https://a.example/x";\nfor (let i = 0; i < 2; i++) await tools.mcp__playwright.browser_navigate({ url });',
		'const base = "https://a.example/x"; await tools.x({ url: base + "?page=2" });',
	])("is left to the nested call it is passed to: %s", (code) => {
		expect(hosts(code)).toEqual([]);
	});
	it.each([
		'const url = "https://a.example/x"; await fetch(url);',
		'const url = "https://a.example/x"; const v = url; await tools.x({ v });',
		'const url = "https://a.example/x"; await tools.mcp__web.fetch_page({ url });',
		'let url = "https://a.example/x"; await tools.x({ url });',
		'const url = "https://a.example/x" + y; await tools.x({ url });',
		'const url = "https://a.example/x"; eval("go(url)"); await tools.x({ url });',
	])("is still reported when it goes anywhere else: %s", (code) => {
		expect(hosts(code)).toEqual(["a.example"]);
	});
});
