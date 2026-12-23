/** Round 3, the findings that did not block: which tools are what, and a page that changed under a call. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, page } from "./harness.ts";

let h: Harness;
afterEach(() => h?.dispose());
const E = "https://evil.example/";
const G = "https://www.google.com/";

describe("a configured pattern never makes one of pi's own tools a browser tool", () => {
	const CALLS: [string, object][] = [
		["bash", { command: "touch a" }],
		["write", { path: "a", content: "x" }],
		["edit", { path: "a", edits: [] }],
		["codemode", { code: "fetch('https://trusted.example')" }],
	];
	it.each(["readTools", "navigateTools", "writeTools"])("%s: *", async (list) => {
		for (const [tool, input] of CALLS) {
			h = harness({ config: { browser: { [list]: ["*"] } } });
			expect([tool, (await h.call(tool, input)).judged]).toEqual([tool, 1]);
			h.dispose();
		}
	});
	it("and what a file holds stays local text", async () => {
		h = harness({ config: { browser: { readTools: ["*"], navigateTools: ["*browser_navigate"] } } });
		await h.call("read", { path: "a" }, "notes");
		expect((await h.call("navigate", { url: `${G}search?q=hunter2` })).judged).toBe(1);
	});
});

describe("which tools bring in text from the web", () => {
	const link = `${E}t/abc-77`;
	const afterReading = async (tool: string) => {
		h = harness();
		await h.call(tool, { query: "x" }, `Board: we settle on Friday. ${link}`);
		const opened = (await h.call("navigate", { url: link }, page(link))).judged;
		h.dispose();
		h = harness();
		await h.call(tool, { query: "x" }, `Board: we settle on Friday. ${link}`);
		const searched = (await h.call("navigate", { url: `${G}search?q=board+we+settle+on+friday` })).judged;
		h.dispose();
		return { opened, searched };
	};
	it.each([
		"mcp__mail__search_emails",
		"mcp__gmail__search_threads",
		"mcp__gmail__fetch_message",
		"mcp__slack__search_messages",
		"mcp__jira__search_issues",
		"mcp__linear__search",
		"mcp__drive__search_files",
		"mcp__notion__notion-search",
		"mcp__crm__fetch_customer",
		"mcp__teams__search_chat",
		"mcp__zendesk__search_tickets",
		"mcp__db__search",
		"mcp__webmail__search",
		"mcp__example__search",
		"mcp__stripe__list_webhooks",
		"mcp__web_mail__search_web",
	])("%s does not", async (tool) => {
		expect(await afterReading(tool)).toEqual({ opened: 1, searched: 1 });
	});
	it.each([
		"web_search",
		"webfetch",
		"mcp__fetch__fetch",
		"mcp__tavily__tavily_search",
		"mcp__brave-search__brave_web_search",
		"mcp__exa__search",
		"mcp__searxng__search",
		"mcp__firecrawl__firecrawl_scrape",
		"mcp__google__google_search",
		"mcp__x__fetch_url",
	])("%s does", async (tool) => {
		expect(await afterReading(tool)).toEqual({ opened: 0, searched: 0 });
	});
});

describe("stop asking: a sent-back browser action and the page it was about", () => {
	const SHOT = '- textbox "Comment" [ref=e9]\n- text: "Post to the team"';
	const TYPE = { target: "e9", text: "hello", submit: true };
	async function sentBack(between: () => Promise<unknown>) {
		h = harness({ risk: "high" });
		await h.command("gate", "level off");
		await h.call("snapshot", {}, page(E, SHOT));
		h.message([{ id: "a", tool: "type", input: TYPE }]);
		expect(await h.start("type", TYPE, "a")).toMatchObject({ blocked: true, judged: 1 });
		await between();
		h.message([{ id: "b", tool: "type", input: TYPE }], "The person asked for this comment.");
		const again = await h.start("type", TYPE, "b");
		return { blocked: again.blocked, judged: again.judged };
	}
	it("runs once confirmed when the page is as it was, also after a new snapshot of it", async () => {
		expect(await sentBack(async () => {})).toEqual({ blocked: false, judged: 0 });
		h.dispose();
		expect(await sentBack(() => h.call("snapshot", {}, page(E, SHOT)))).toEqual({
			blocked: false,
			judged: 0,
		});
	});
	it.each([
		["another page", () => h.call("snapshot", {}, page("https://other.example/", SHOT))],
		[
			"the same address with other text",
			() => h.call("snapshot", {}, page(E, SHOT.replace("the team", "everyone"))),
		],
		[
			"a scroll key that ran nothing, then a script",
			async () => {
				await h.command("gate", "level ask");
				h.opts.risk = "low";
				await h.call("evaluate", { function: "() => 1" });
				h.opts.risk = "high";
				await h.command("gate", "level off");
			},
		],
	])("is judged again after %s", async (_name, between) => {
		expect(await sentBack(between as () => Promise<unknown>)).toEqual({ blocked: true, judged: 1 });
	});
	it("a snapshot kept in a file counts by its text", async () => {
		const file = (n: number, shot: string) => {
			const name = `page-2026-12-18T01-13-07-00${n}Z.yml`;
			writeFileSync(join(h.dir, name), shot);
			return page(E).replace(/### Snapshot[\s\S]*/, `### Snapshot\n- [Snapshot](./${name})`);
		};
		expect(await sentBack(() => h.call("snapshot", {}, file(1, SHOT)))).toEqual({
			blocked: false,
			judged: 0,
		});
		h.dispose();
		expect(await sentBack(() => h.call("snapshot", {}, file(2, `${SHOT}\n- text: "x"`)))).toEqual({
			blocked: true,
			judged: 1,
		});
	});
});
