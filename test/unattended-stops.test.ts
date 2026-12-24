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
	const risk = (action: string) => (action.includes("rm -rf") ? "medium" : "low");
	const run = async (command: string) => (await h.call("bash", { command })).blocked;

	it("a long run of low-risk changes is never stopped", async () => {
		h = harness({ ui: false });
		for (let i = 0; i < 60; i++) expect(await run("npm test")).toBe(false);
		expect(handoffs()).toEqual([]);
	});
	it("after three risky calls every change is held, and it says why", async () => {
		h = harness({ ui: false, risk });
		for (let i = 0; i < 3; i++) {
			expect(await run("rm -rf build")).toBe(true);
			if (i < 2) expect(await run("npm test")).toBe(false);
		}
		const r = await h.call("bash", { command: "npm test" });
		expect(r.blocked).toBe(true);
		expect(r.judged).toBe(0);
		expect(r.reason).toMatch(/circuit breaker/);
		expect(r.reason).toMatch(/rated 3 of the last 5 calls medium or high risk/);
		expect(r.reason).not.toMatch(/turn on|auto mode/);
		expect(handoffs().some((t) => /circuit breaker/.test(t))).toBe(true);
	});
	it("unattendedRiskyLimit in the config changes the number", async () => {
		h = harness({ ui: false, risk, config: { unattendedRiskyLimit: 1 } });
		await run("rm -rf build");
		expect(await run("npm test")).toBe(true);
	});
	it("does not hold anything when a person is there", async () => {
		h = harness({ risk, answer: "Deny" });
		for (let i = 0; i < 5; i++) await run("rm -rf build");
		expect(await run("npm test")).toBe(false);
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
		expect(h.notes.at(-1)?.data.handoffPath).toMatch(/\.pi[\\/]handoffs/);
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
