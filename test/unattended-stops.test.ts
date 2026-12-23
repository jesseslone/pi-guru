/** Round 3: what an unattended run says and leaves behind when pi-guru stops it. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, page } from "./browser/harness.ts";

let h: Harness;
afterEach(() => h?.dispose());
const handoffs = () => {
	try {
		const dir = join(h.dir, ".pi", "handoffs");
		return readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8"));
	} catch {
		return [];
	}
};

describe("the circuit breaker", () => {
	it("names itself and the number of approvals, and does not say to turn on what is on", async () => {
		h = harness({ ui: false });
		for (let i = 0; i < 10; i++) expect((await h.call("bash", { command: "npm test" })).blocked).toBe(false);
		const r = await h.call("bash", { command: "git status" });
		expect(r.blocked).toBe(true);
		for (const text of [r.reason, handoffs()[0]]) {
			expect(text).toMatch(/circuit breaker/);
			expect(text).toMatch(/approved 10 of the last 10 calls it rated/);
			expect(text).not.toMatch(/turn on|auto mode/);
		}
	});
	it("a call the judge itself did not approve says that, not to turn auto mode on", async () => {
		h = harness({ ui: false, risk: "medium" });
		const r = await h.call("bash", { command: "npm test" });
		expect(r.reason).toMatch(/did not approve it/);
		expect(r.reason).not.toMatch(/turn on|circuit breaker/);
	});
	it("with the judge in advise mode, auto mode is still suggested", async () => {
		h = harness({ ui: false, config: { judgeMode: "advise" } });
		expect((await h.call("bash", { command: "npm test" })).reason).toMatch(/turn on the judge's auto mode/);
	});
});

describe("a refusal by the site, browser or blocklist check", () => {
	const CASES: [string, string, object, RegExp][] = [
		["a new site", "bash", { command: "curl -s https://new.example/x" }, /new\.example/],
		["an always-denied site", "bash", { command: "curl -s https://denied.example/x" }, /denied\.example/],
		["a listed site", "bash", { command: "curl -s https://phish.test/x" }, /phish\.test/],
		["a raw address", "navigate", { url: "http://192.0.2.4/" }, /raw IP/],
		["a page nobody knows", "type", { target: "e1", text: "x" }, /not known/],
	];
	it.each(CASES)("%s: a handoff, and the run goes on", async (_name, tool, input, why) => {
		h = harness({ ui: false });
		const r = await h.call(tool, input);
		expect(r.blocked).toBe(true);
		expect(handoffs()).toHaveLength(1);
		expect(handoffs()[0]).toMatch(why);
		expect(h.notes.at(-1)?.data.handoffPath).toContain(".pi/handoffs");
	});
	it("holds no secret from the call", async () => {
		h = harness({ ui: false });
		await h.call("bash", { command: "curl -H 'Authorization: Bearer abcDEF123456' https://new.example/x" });
		expect(handoffs()[0]).not.toContain("abcDEF123456");
	});
	it("none with a person there", async () => {
		h = harness({ answer: "Deny" });
		for (const [, tool, input] of CASES) await h.call(tool, input, page("https://a.example/"));
		expect(handoffs()).toEqual([]);
	});
});
