import { describe, expect, it } from "vitest";
import { BLOCKED_HEADLINE, blockedReason, internalErrorBlock } from "../src/denial.ts";

describe("blockedReason", () => {
	it("opens with a line saying the call was blocked and did not run", () => {
		const text = blockedReason("pi-guru: trusted-site check — evil.example is not trusted.", "ask");
		expect(text.split("\n")[0]).toBe("BLOCKED by pi-guru — not executed.");
		expect(BLOCKED_HEADLINE).toBe("BLOCKED by pi-guru — not executed.");
	});

	it("carries the cause and tells the agent not to report it as output", () => {
		const text = blockedReason("pi-guru hard deny: crontab modification", "ask");
		expect(text).toContain("Reason: pi-guru hard deny: crontab modification");
		expect(text).toMatch(/no output/i);
		expect(text).toMatch(/ask the person/i);
	});

	it("tells an unattended agent to stop rather than ask", () => {
		const text = blockedReason("pi-guru: no one is here", "stop");
		expect(text).toMatch(/stop/i);
		expect(text).not.toMatch(/ask the person/i);
	});
});

describe("internalErrorBlock", () => {
	it("fails safe with the same headline and names the error", () => {
		const r = internalErrorBlock(new Error("boom"));
		expect(r.block).toBe(true);
		expect(r.reason.split("\n")[0]).toBe(BLOCKED_HEADLINE);
		expect(r.reason).toContain("Reason: pi-guru: blocked for safety after an internal error (boom)");
	});
});
