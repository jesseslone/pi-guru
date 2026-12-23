/** Round 2, H3 and the lows: approvals, "stop asking" and reconsider across browsing, menus and the tree. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, page } from "./harness.ts";

const E = "https://evil.example/";
let h: Harness;
afterEach(() => h?.dispose());
const put = (name: string, text: string) => writeFileSync(join(h.dir, name), text);

describe("H3 — a session approval after browsing", () => {
	const URL1 = "https://trusted.example/a";
	it.each<[string, Record<string, string>, number]>([
		["npm run sync", { "package.json": `{"scripts":{"sync":"curl -s ${URL1}"}}` }, 1],
		["npm test", { "package.json": `{"scripts":{"test":"curl -s ${URL1}"}}` }, 1],
		["bash sync.sh", { "sync.sh": `curl -s ${URL1}\n` }, 1],
		["bash outer.sh", { "outer.sh": "bash sync.sh\n", "sync.sh": `curl -s ${URL1}\n` }, 1],
		["python3 s.py", { "s.py": `import urllib.request\nurllib.request.urlopen('${URL1}')\n` }, 1],
		["make sync", { Makefile: `sync:\n\tcurl -s ${URL1}\n` }, 1],
		[`curl -s ${URL1}`, {}, 1],
		// A destination that can't be read is not a call that stays here.
		["python3 u.py", { "u.py": "import urllib.request, sys\nurllib.request.urlopen(sys.argv[1])\n" }, 1],
		["bash local.sh", { "local.sh": "mkdir -p out\n" }, 0],
		["mkdir -p out", {}, 0],
	])(
		"%s: judged again when its code reaches the network, else still covered",
		async (command, files, judged) => {
			h = harness({ config: { judgeMode: "advise" }, answer: "Approve for this session" });
			for (const [name, text] of Object.entries(files)) put(name, text);
			await h.call("bash", { command });
			expect((await h.call("bash", { command })).judged).toBe(0);
			await h.call("navigate", { url: E }, page(E));
			expect([command, (await h.call("bash", { command })).judged]).toEqual([command, judged]);
		},
	);
});

describe("L1 — stop asking about sites, chosen on a page after browsing", () => {
	it.each([
		["type", { target: "e1", text: "hi" }],
		["file_upload", { paths: ["a.txt"] }],
	])("from the prompt for %s, holds for the next site", async (tool, input) => {
		h = harness({ answer: "Stop asking about sites" });
		await h.call("navigate", { url: E }, page(E));
		expect((await h.call(tool, input)).prompts).toBe(1);
		expect((await h.call("bash", { command: "curl https://new.example/a" })).prompts).toBe(0);
	});
});

describe("L2 — a call sent back, then a step back in the session tree", () => {
	it("can still be confirmed", async () => {
		h = harness({ risk: "high" });
		await h.command("gate", "level off");
		const input = { command: "npm publish" };
		const send = () => {
			h.message([{ id: "x", tool: "bash", input }], "needed for the release");
			return h.start("bash", input);
		};
		for (let i = 0; i < 20; i++) h.message([]);
		expect((await send()).blocked).toBe(true);
		h.entries.length = 3;
		expect((await send()).blocked).toBe(true); // judged afresh on this branch
		expect((await send()).blocked).toBe(false);
	});
});

describe("L4 — changing how pi-guru asks, at the gate", () => {
	it("does not ask about the page a second time", async () => {
		let first = true;
		h = harness({ risk: () => (first ? "high" : "low") });
		await h.call("navigate", { url: E }, page(E));
		h.ctx.ui.select = async (title: string, labels: string[]) => {
			asked.push(title);
			first &&= !labels.some((l) => l.startsWith("Let the judge approve low and"));
			return (
				labels.find((l) => l.startsWith("Allow this session")) ??
				labels.find((l) => l.startsWith("Change how")) ??
				labels.find((l) => l.startsWith("Let the judge approve low and")) ??
				labels[0]
			);
		};
		const asked: string[] = [];
		expect((await h.call("evaluate", { function: "() => 1" })).blocked).toBe(false);
		expect(asked.filter((t) => t.includes("trusted-site check"))).toHaveLength(1);
	});
});

describe("L5 — a huge call earlier in the conversation", () => {
	it("does not swell every later judge request, and what is left out is said", async () => {
		h = harness();
		const input = { path: "data.json", content: `START ${"x ".repeat(1_000_000)} END-OF-CALL` };
		h.message([{ id: "a", tool: "write", input }]);
		const { judgeSaw } = await h.call("bash", { command: "mkdir a" });
		expect(judgeSaw.length).toBeLessThan(60_000);
		expect(judgeSaw).toMatch(/START/);
		expect(judgeSaw).toMatch(/END-OF-CALL/);
		expect(judgeSaw).toMatch(/characters\) …/);
	});
});
