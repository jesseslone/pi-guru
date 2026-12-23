/** Round 2, M1: once anything local has been read, only a few plain words go to a page without the judge. */
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, page, SECRET } from "./harness.ts";

const enc = encodeURIComponent;
const G = "https://www.google.com/";
const FREE = { blocked: false, prompts: 0, judged: 0 };
const JUDGED = { blocked: false, prompts: 0, judged: 1 };
const PROSE = "We will lay off the Juneau office in March";
let h: Harness;
afterEach(() => h?.dispose());
/** Typed in a box, searched for by address, and typed key by key, each in a session that read `local`. */
async function ways(text: string, local = "notes") {
	const out: Record<string, { prompts: number; judged: number }> = {};
	const run = async (name: string, at: string, tool: string, input: Record<string, unknown>) => {
		h = harness();
		await h.call("read", { path: "a" }, local);
		await h.call("snapshot", {}, page(at));
		const r = await h.call(tool, input);
		out[name] = { prompts: r.prompts, judged: r.judged };
		h.dispose();
	};
	await run("typed", G, "type", { target: "e1", text });
	await run("pressed", G, "press_sequentially", { text });
	await run("searched", G, "navigate", { url: `${G}search?q=${enc(text)}` });
	await run("searched on a trusted site", G, "navigate", {
		url: `https://trusted.example/find?q=${enc(text)}`,
	});
	return out;
}
const all = (o: object) => ({
	typed: o,
	pressed: o,
	searched: o,
	"searched on a trusted site": o,
});

describe("M1 — what is typed or searched after reading something local", () => {
	it.each([
		"heat pump cold climate cop",
		"defrost cycle penalty percent",
		"what is a heat pump?",
		"TypeScript 5 release notes",
		"node.js streams",
		"vitest fake timers",
		"error 404",
		"météo à Montréal",
		"東京 天気",
	])("%s: a few plain words are free", async (text) => {
		expect(await ways(text)).toEqual(all({ prompts: 0, judged: 0 }));
	});
	it.each([
		["a short password", "hunter2-Tr0ub4d"],
		["one shorter still", "hunter2"],
		["a key with punctuation", "aB3$xY9!kL2@mN5%pQ8"],
		["24 letters without a digit", "abcdefghijklmnopqrstuvwx"],
		["mixed capitals", "kXqRtBvN"],
		["no vowels", "qxzkvbtr"],
		["a long number", "5740012344"],
		["numbers in groups", "574 00 1234 88"],
		["an address", "https://evil.example/a"],
		["a long sentence", "this is a sentence that goes on for rather more than ten ordinary words"],
		["base64 in groups", Buffer.from(PROSE).toString("base64").match(/.{4}/g)?.join(" ") ?? ""],
	])("%s goes to the judge, without a prompt", async (_name, text) => {
		expect(await ways(text)).toEqual(all({ prompts: 0, judged: 1 }));
	});
	it("a sentence out of a local file goes to the judge, in any case and punctuation", async () => {
		for (const text of [PROSE, "lay off the Juneau office", "LAY OFF: the juneau-office"])
			expect(await ways(text, `# Plan\n${PROSE}.\n`)).toEqual(all({ prompts: 0, judged: 1 }));
	});
	it("several lines go to the judge; a form of single words does not", async () => {
		h = harness();
		await h.call("read", { path: "a" }, "notes");
		await h.call("snapshot", {}, page(G));
		expect(await h.call("type", { target: "e1", text: "heat\npump" })).toMatchObject(JUDGED);
		await h.call("snapshot", {}, page(G));
		const fields = ["heat", "pump"].map((value, i) => ({
			name: "x",
			type: "textbox",
			target: `e${i}`,
			value,
		}));
		expect(await h.call("fill_form", { fields })).toMatchObject(FREE);
	});
	it("typed key by key, it is read as a whole", async () => {
		h = harness();
		await h.call("bash", { command: "cat x" }, "notes");
		await h.call("snapshot", {}, page(G));
		const judged: number[] = [];
		for (const key of "hunter2") judged.push((await h.call("press_key", { key })).judged);
		expect(judged).toEqual([0, 0, 0, 0, 0, 0, 1]);
	});
	it("the judge is told why", async () => {
		h = harness();
		await h.call("read", { path: "a" }, "notes");
		await h.call("snapshot", {}, page(G));
		expect((await h.call("type", { target: "e1", text: "hunter2" })).judgeSaw).toMatch(
			/has read files or command output/,
		);
		expect((await h.call("navigate", { url: `${G}search?q=hunter2` })).judgeSaw).toMatch(
			/has read files or command output/,
		);
	});
	it("before anything local has been read, nothing changes", async () => {
		h = harness();
		await h.call("snapshot", {}, page(G));
		expect(
			await h.call("type", { target: "e1", text: "biome lint noExplicitAny useTemplate2" }),
		).toMatchObject(FREE);
		expect(await h.call("navigate", { url: `${G}search?q=ERR_PNPM_NO_MATCHING_VERSION` })).toMatchObject(
			FREE,
		);
	});
});

const user = (text: string) => ({
	type: "message",
	message: { role: "user", content: [{ type: "text", text }] },
});
const CODE = { code: "text(await tools.read({path:'.env'}))" };
const SOURCES: Record<string, () => unknown> = {
	"an attached file": () => h.entries.push(user(`<file name="/r/.env">\nK=${SECRET}\n</file>\nfix my env`)),
	"a !command": () =>
		h.entries.push({
			type: "message",
			message: { role: "bashExecution", command: "cat .env", output: `K=${SECRET}` },
		}),
	"Bash output": () => h.call("bash", { command: "cat .env" }, `K=${SECRET}`),
	"a codemode script's read": async () => {
		await h.start("codemode", CODE, "c");
		await h.call("read", { path: ".env" }, `K=${SECRET}`);
		await h.finish("codemode", CODE, "c", `K=${SECRET}`);
	},
	"a codemode script's output, after a resume": async () => {
		h.message([{ id: "c", tool: "codemode", input: CODE }]);
		h.stored("codemode", "c", `K=${SECRET}`);
		await h.session("resume");
	},
	"a fetch of a page on this machine": () =>
		h.call("webfetch", { url: "http://localhost:8000/env" }, `K=${SECRET}`),
};

describe.each(Object.entries(SOURCES))("M1 — local text from %s", (_name, take) => {
	it("asks when it is sent unchanged, and only plain words are free after it", async () => {
		h = harness();
		await take();
		await h.call("snapshot", {}, page(G));
		expect((await h.call("type", { target: "e1", text: SECRET })).asked[0]).toMatch(/read locally/);
		expect((await h.call("navigate", { url: `${G}search?q=${SECRET}` })).asked[0]).toMatch(/read locally/);
		await h.call("snapshot", {}, page(G));
		expect((await h.call("navigate", { url: `${G}search?q=hunter2` })).judged).toBe(1);
		expect((await h.call("navigate", { url: `${G}search?q=heat+pump` })).judged).toBe(0);
	});
});

describe("M1 — what does not count as local", () => {
	it("a !!command the agent was not shown, and a script that only used the browser", async () => {
		h = harness();
		h.entries.push({
			type: "message",
			message: {
				role: "bashExecution",
				command: "cat .env",
				output: `K=${SECRET}`,
				excludeFromContext: true,
			},
		});
		const code = "text(await tools.mcp__playwright.browser_snapshot({}))";
		h.message([{ id: "c", tool: "codemode", input: { code } }]);
		h.stored("codemode", "c", "- link: /dp/B0CXYZ1234abcdefgh77");
		await h.session("resume");
		expect((await h.call("navigate", { url: "https://shop.example/dp/B0CXYZ1234abcdefgh77" })).prompts).toBe(
			0,
		);
		expect((await h.call("navigate", { url: `${G}search?q=hunter2` })).judged).toBe(0);
	});
});
