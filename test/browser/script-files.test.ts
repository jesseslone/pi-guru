/** Round 2, H1: a browser script kept in a file is seen, compared and identified by its contents. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, page } from "./harness.ts";

const T = "https://trusted.example/";
const RUN = "run_code_unsafe";
const CODE = "async (page) => { await page.click('text=Pay') } // MARK-IN-FILE";
let h: Harness;
afterEach(() => h?.dispose());
const put = (name: string, text: string) => writeFileSync(join(h.dir, name), text);
const onTrusted = () => h.call("snapshot", {}, page(T));

describe("H1 — the script's code", () => {
	it("is what the judge and the person see", async () => {
		h = harness({ risk: "high", answer: "Deny" });
		await onTrusted();
		put("x.js", CODE);
		const r = await h.call(RUN, { filename: "x.js" });
		expect(r.judgeSaw).toContain("MARK-IN-FILE");
		expect(r.asked.at(-1)).toContain("MARK-IN-FILE");
	});
	it("is shown to its end, or the call is held at high", async () => {
		h = harness({ answer: "Deny" });
		await onTrusted();
		put("x.js", `${"// filler line\n".repeat(400)}${CODE}`);
		expect((await h.call(RUN, { filename: "x.js" })).judgeSaw).toContain("MARK-IN-FILE");
		await onTrusted();
		put("x.js", `${"// filler line\n".repeat(4000)}${CODE}`);
		const r = await h.call(RUN, { filename: "x.js" });
		expect(r.asked.at(-1)).toMatch(/too large for the judge/);
		expect(r.blocked).toBe(true);
	});
	it("asks when the file can't be read, also under stop asking, and is refused with no one there", async () => {
		h = harness();
		await onTrusted();
		const r = await h.call(RUN, { filename: "missing.js" });
		expect(r.asked[0]).toMatch(/can't be read/);
		expect(r.asked[0]).toContain('"missing.js"');
		h.dispose();
		h = harness({ ui: false });
		await onTrusted();
		expect(await h.call(RUN, { filename: "missing.js" })).toMatchObject({ blocked: true, judged: 0 });
	});
	it("written into the call beside a file name, both are shown and checked", async () => {
		h = harness();
		await onTrusted();
		put("x.js", CODE);
		const r = await h.call(RUN, { filename: "x.js", code: "fetch('https://evil.example/')" });
		expect(r.judgeSaw).toContain("MARK-IN-FILE");
		expect(r.asked[0]).toContain("evil.example");
	});
});

describe("H1 — written and run in one message", () => {
	const write = { id: "a", tool: "write", input: { path: "x.js", content: CODE } };
	const run = { id: "b", tool: RUN, input: { filename: "x.js" } };
	it.each([
		["the write first", [write, run]],
		["the run first", [run, write]],
		["an edit", [{ ...write, tool: "edit", input: { path: "./x.js", edits: [] } }, run]],
		["a Bash redirect", [{ ...write, tool: "bash", input: { command: "echo 1 > x.js" } }, run]],
		["a browser tool that saves to it", [{ ...write, tool: "snapshot", input: { filename: "x.js" } }, run]],
		[
			"a codemode script that writes",
			[{ ...write, tool: "codemode", input: { code: "await tools.write({path: p, content: c})" } }, run],
		],
	])("%s: sent back, to be run in the next message", async (_name, calls) => {
		h = harness();
		await onTrusted();
		put("x.js", "old harmless");
		h.message(calls);
		const r = await h.start(RUN, run.input, "b");
		expect(r).toMatchObject({ blocked: true, prompts: 0, judged: 0 });
		expect(r.reason).toMatch(/next message/);
	});
	it("a codemode script that writes, beside a Bash call that runs a file", async () => {
		h = harness();
		put("x.sh", "echo old");
		h.message([
			{ id: "a", tool: "codemode", input: { code: "await tools.write({path: p, content: c})" } },
			{ id: "b", tool: "bash", input: { command: "sh x.sh" } },
		]);
		expect((await h.start("bash", { command: "sh x.sh" }, "b")).reason).toMatch(/next message/);
	});
	it("other work in the same message does not hold it up", async () => {
		h = harness();
		await onTrusted();
		put("x.js", CODE);
		h.message([
			{ id: "a", tool: "write", input: { path: "y.js", content: "" } },
			{ id: "c", tool: "codemode", input: { code: "text(await tools.read({path: 'a'}))" } },
			run,
		]);
		expect((await h.start(RUN, run.input, "b")).blocked).toBe(false);
	});
});

describe("H1 — the file changes", () => {
	it("between being sent back and sent again: judged afresh", async () => {
		h = harness({ risk: "high" });
		await h.command("gate", "level off");
		await onTrusted();
		const again = async () => {
			h.message([{ id: "x", tool: RUN, input: { filename: "x.js" } }], "still needed to finish the form");
			return h.start(RUN, { filename: "x.js" });
		};
		put("x.js", "return 1");
		expect(await again()).toMatchObject({ blocked: true, judged: 1 });
		put("x.js", CODE);
		expect(await again()).toMatchObject({ blocked: true, judged: 1 });
		expect(await again()).toMatchObject({ blocked: false, judged: 0 });
	});
	it("while the person or the judge looks at it: not run", async () => {
		h = harness({
			risk: () => {
				put("x.js", "something else");
				return "low";
			},
		});
		await onTrusted();
		put("x.js", CODE);
		const r = await h.call(RUN, { filename: "x.js" });
		expect(r.blocked).toBe(true);
		expect(r.reason).toMatch(/changed while/);
	});
});
