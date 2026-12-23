import { afterEach, expect, it } from "vitest";
import { type Harness, harness, page, SECRET } from "./harness.ts";

let h: Harness;
afterEach(() => h?.dispose());
const script = (code: string) => h.call("codemode", { code });

it("a script of plain nested calls is left to them: no prompt and no judge, at any gate level", async () => {
	for (const config of [{}, { judgeMode: "off" }]) {
		h = harness({ config });
		const r = await script(
			'const url = "https://www.google.com/travel";\nreturn await tools.mcp__playwright.browser_navigate({ url });',
		);
		expect(r).toMatchObject({ blocked: false, prompts: 0, judged: 0 });
		h.dispose();
	}
	h = harness();
});

it("anything more is judged as before, and hosts are still checked", async () => {
	h = harness();
	expect((await script("for (const c of list) await tools.bash({ command: c })")).judged).toBe(1);
	expect((await script('await tools.x({ url: "https://phish.test/" })')).reason).toMatch(/blocklist/);
	expect((await script('let u = "https://evil.example"; await tools.x({ u })')).prompts).toBe(1);
});

it("what a script returns is not a source of addresses", async () => {
	h = harness();
	await h.call(
		"codemode",
		{ code: "return x" },
		page("https://evil.example/", "- text: https://evil.example/a/b"),
	);
	expect((await h.call("navigate", { url: "https://evil.example/a/b" })).judged).toBe(1);
});

it("local text in a script's file is found like text in the script itself", async () => {
	h = harness();
	const { writeFileSync } = await import("node:fs");
	const { join } = await import("node:path");
	writeFileSync(join(h.dir, "x.js"), `async p => p.goto("https://phish.test/")`);
	expect((await h.call("run_code_unsafe", { filename: "x.js" })).reason).toMatch(/blocklist/);
	writeFileSync(join(h.dir, "y.js"), `async p => p.fill("${SECRET}")`);
	await h.call("read", { path: ".env" }, `K=${SECRET}`);
	expect((await h.call("run_code_unsafe", { filename: "y.js" })).asked.join()).toMatch(/read locally/);
});
