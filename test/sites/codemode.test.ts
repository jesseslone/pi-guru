import { describe, expect, it } from "vitest";
import { codemodeDestinations } from "../../src/sites/codemode.ts";

const READ = ["mcp__web__fetch_page"];
const scan = (code: string) => {
	const r = codemodeDestinations(code, READ);
	return { hosts: r.hosts.map((h) => h.ascii), unknown: r.unknown };
};
const NOTHING = { hosts: [], unknown: false };

describe("codemodeDestinations (review item 12)", () => {
	it.each([
		'await tools.mcp__playwright.browser_navigate({url: "https://www.google.com/travel"});',
		'await tools.mcp__playwright__browser_navigate({url: "https://a.example/?x=" + encodeURIComponent(q)});',
		"const r = await tools.bash({ command: `curl https://a.example/${id}` }); return r.output;",
		'await Promise.all([tools.x({u:"https://a.example)"}), tools.y({u:"https://b.example"})]);',
		"// see https://docs.example/ first\nreturn await tools.bash({command: 'ls'});",
	])("a host that appears only as a nested call's argument is left to that call: %s", (code) => {
		expect(scan(code)).toEqual(NOTHING);
	});

	it.each([
		['await fetch("https://evil.example/x")', ["evil.example"]],
		['await tools.x({ body: await fetch("https://evil.example/x") })', ["evil.example"]],
		['let u = "https://evil.example"; await tools.x({ u })', ["evil.example"]],
		['await tools["x"]({ u: "https://evil.example" })', ["evil.example"]],
		['const tools = { x: fetch }; await tools.x("https://evil.example")', ["evil.example"]],
		['await other.tools.x("https://evil.example")', ["evil.example"]],
	])("a host reached any other way is still reported: %s", (code, hosts) => {
		expect(scan(code).hosts).toEqual(hosts);
	});

	it("a nested tool configured as read-only is not gated itself, so its host is reported", () => {
		expect(scan('await tools.mcp__web.fetch_page({url: "https://evil.example"})').hosts).toEqual([
			"evil.example",
		]);
	});

	it.each(['const u = "https://" + h; go(u)', "await fetch(target)"])(
		"a built target is unknown: %s",
		(code) => {
			expect(scan(code).unknown).toBe(true);
		},
	);

	it("a script that can't be read reliably keeps every host", () => {
		expect(scan('await tools.x({u: "https://evil.example"').hosts).toEqual(["evil.example"]);
	});
});
