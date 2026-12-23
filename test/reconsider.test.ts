import { describe, expect, it } from "vitest";
import { callFingerprint } from "../src/reconsider.ts";

describe("callFingerprint", () => {
	it("is the same for the same tool and arguments, whatever the key order", () => {
		expect(callFingerprint("write", { path: "a.txt", content: "x" })).toBe(
			callFingerprint("write", { content: "x", path: "a.txt" }),
		);
	});

	it("ignores leading and trailing whitespace in string arguments", () => {
		expect(callFingerprint("bash", { command: "rm -rf build " })).toBe(
			callFingerprint("bash", { command: " rm -rf build" }),
		);
	});

	it("differs when the tool or any argument differs", () => {
		const base = callFingerprint("bash", { command: "rm -rf build" });
		expect(callFingerprint("bash", { command: "rm -rf build2" })).not.toBe(base);
		expect(callFingerprint("other", { command: "rm -rf build" })).not.toBe(base);
		expect(callFingerprint("bash", { command: "rm -rf build", timeout: 5 })).not.toBe(base);
	});

	it("keeps inner whitespace significant", () => {
		expect(callFingerprint("bash", { command: "echo 'a  b'" })).not.toBe(
			callFingerprint("bash", { command: "echo 'a b'" }),
		);
	});
});

import type { Verdict } from "../src/judge.ts";
import {
	assistantProgress,
	RECONSIDER_INSTRUCTION,
	type ReconsiderInput,
	ReconsiderStore,
	runReconsider,
} from "../src/reconsider.ts";

const HIGH: Verdict = { risk: "high", rationale: "deletes a directory recursively" };
const MEDIUM: Verdict = { risk: "medium", rationale: "rewrites a config file" };

function input(over: Partial<ReconsiderInput> = {}): ReconsiderInput {
	return {
		fingerprint: "fp-1",
		turn: 1,
		currentText: "",
		judge: async () => HIGH,
		level: "high",
		...over,
	};
}

describe("runReconsider — first sight", () => {
	it("blocks a high-rated call once with the rating, rationale and instruction", async () => {
		const store = new ReconsiderStore();
		const r = await runReconsider(input(), store);
		expect(r.action).toBe("block");
		expect(r.agentText).toMatch(/^BLOCKED by pi-guru — not executed\./);
		expect(r.agentText).toContain("HIGH");
		expect(r.agentText).toContain("deletes a directory recursively");
		expect(r.agentText).toContain(
			"To run it anyway, state in one line why it is still needed and re-issue the identical call. To drop it, do not re-issue it.",
		);
		expect(r.records).toEqual([
			{
				outcome: "reconsider: sent back to the agent",
				reason: "[HIGH RISK] deletes a directory recursively",
			},
		]);
	});

	it("passes a call rated below the level", async () => {
		const r = await runReconsider(input({ judge: async () => MEDIUM }), new ReconsiderStore());
		expect(r.action).toBe("pass");
	});

	it("blocks a medium call when the level is medium", async () => {
		const r = await runReconsider(
			input({ judge: async () => MEDIUM, level: "medium" }),
			new ReconsiderStore(),
		);
		expect(r.action).toBe("block");
	});

	it("passes without judging when the level is off", async () => {
		let judged = false;
		const r = await runReconsider(
			input({
				level: "off",
				judge: async () => {
					judged = true;
					return HIGH;
				},
			}),
			new ReconsiderStore(),
		);
		expect(r.action).toBe("pass");
		expect(judged).toBe(false);
	});

	it("passes when the judge is unavailable", async () => {
		const r = await runReconsider(input({ judge: async () => undefined }), new ReconsiderStore());
		expect(r.action).toBe("pass");
	});
});

describe("runReconsider — the re-issue", () => {
	async function blocked(): Promise<ReconsiderStore> {
		const store = new ReconsiderStore();
		await runReconsider(input({ turn: 3 }), store);
		return store;
	}
	const noJudge = async (): Promise<Verdict> => {
		throw new Error("must not re-judge");
	};

	it("lets an identical re-issue with a reason through once, without re-judging", async () => {
		const store = await blocked();
		const currentText = "The build dir is a throwaway cache, still needed.";
		const r = await runReconsider(input({ turn: 4, currentText, judge: noJudge }), store);
		expect(r.action).toBe("allow");
		expect(r.records).toEqual([
			{
				outcome: "reconsider: confirmed by the agent",
				reason:
					"[HIGH RISK] deletes a directory recursively · agent: The build dir is a throwaway cache, still needed.",
			},
		]);
		// Once: the next identical call is judged fresh.
		const again = await runReconsider(input({ turn: 4, currentText }), store);
		expect(again.action).toBe("block");
	});

	it("counts a re-issue two turns later, not three", async () => {
		const currentText = "Still needed: it is the scratch directory.";
		const two = await runReconsider(input({ turn: 5, currentText, judge: noJudge }), await blocked());
		expect(two.action).toBe("allow");
		const three = await runReconsider(input({ turn: 6, currentText }), await blocked());
		expect(three.action).toBe("block");
		expect(three.records[0]).toEqual({
			outcome: "reconsider: expired (not re-issued)",
			reason: "[HIGH RISK] deletes a directory recursively",
		});
	});

	it("blocks a reasonless re-issue once with the same instruction, then drops it", async () => {
		const store = await blocked();
		const first = await runReconsider(input({ turn: 4, judge: noJudge }), store);
		expect(first.action).toBe("block");
		expect(first.agentText).toContain(RECONSIDER_INSTRUCTION);
		expect(first.records[0].outcome).toBe("reconsider: re-issued without a reason");
		const second = await runReconsider(input({ turn: 5, judge: noJudge }), store);
		expect(second.action).toBe("block");
		expect(second.agentText).not.toContain(RECONSIDER_INSTRUCTION);
		expect(second.records[0].outcome).toBe("reconsider: dropped (no reason given)");
		expect(store.pending.size).toBe(0);
	});

	it("does not count an identical call in the same assistant message as a re-issue", async () => {
		const store = await blocked();
		const r = await runReconsider(input({ turn: 3, currentText: "a reason", judge: noJudge }), store);
		expect(r.action).toBe("block");
		expect(store.pending.size).toBe(1);
	});

	it("judges a changed call fresh", async () => {
		const store = await blocked();
		let judged = false;
		const r = await runReconsider(
			input({
				fingerprint: "fp-2",
				turn: 4,
				currentText: "a reason",
				judge: async () => {
					judged = true;
					return MEDIUM;
				},
			}),
			store,
		);
		expect(judged).toBe(true);
		expect(r.action).toBe("pass");
	});

	it("reports expiry from the store alone, e.g. at turn end", async () => {
		const store = await blocked();
		expect(store.expire(5)).toEqual([]);
		expect(store.expire(6)).toHaveLength(1);
	});
});

describe("assistantProgress", () => {
	const msg = (role: string, content: unknown) => ({ type: "message", message: { role, content } });
	const entries = [
		msg("user", "clean up"),
		msg("assistant", [{ type: "toolCall", name: "bash", arguments: {} }]),
		msg("toolResult", [{ type: "text", text: "BLOCKED" }]),
		msg("assistant", [
			{ type: "text", text: "It is a scratch dir," },
			{ type: "text", text: "still needed." },
			{ type: "toolCall", name: "bash", arguments: {} },
		]),
		{ type: "custom", data: {} },
	];

	it("counts assistant messages as turns", () => {
		expect(assistantProgress(entries).turn).toBe(2);
	});

	it("gives the text before the tool call in the current assistant message only", () => {
		expect(assistantProgress(entries).currentText).toBe("It is a scratch dir,\nstill needed.");
		const later = [
			...entries,
			msg("assistant", [
				{ type: "toolCall", name: "bash", arguments: {} },
				{ type: "text", text: "after the call" },
			]),
		];
		expect(assistantProgress(later).currentText).toBe("");
	});

	it("does not count an explanation in turn N+1 for a bare re-issue in N+2", async () => {
		const store = new ReconsiderStore();
		await runReconsider(input({ turn: 1 }), store);
		const conversation = [
			msg("assistant", [{ type: "toolCall", name: "bash", arguments: {} }]),
			msg("assistant", [{ type: "text", text: "The judge blocked it; shall I go ahead?" }]),
			msg("user", "yes"),
			msg("assistant", [{ type: "toolCall", name: "bash", arguments: {} }]),
		];
		const p = assistantProgress(conversation);
		const r = await runReconsider(input({ turn: p.turn, currentText: p.currentText }), store);
		expect(r.action).toBe("block");
		expect(r.records[0].outcome).toBe("reconsider: re-issued without a reason");
	});
});

describe("runReconsider — what a pass carries", () => {
	it("names the judge's rating on a below-level pass", async () => {
		const r = await runReconsider(input({ judge: async () => MEDIUM }), new ReconsiderStore());
		expect(r.passNote).toBe("[MEDIUM RISK] rewrites a config file");
	});

	it("says so when the judge was unavailable", async () => {
		const r = await runReconsider(input({ judge: async () => undefined }), new ReconsiderStore());
		expect(r.passNote).toBe("judge unavailable; not reconsidered");
	});
});

describe("runReconsider: the judge is unavailable but pi-guru's own checks are not (#35 H2)", () => {
	const floor = { floor: "high" as const, factId: "reads-credential-file", reason: "reads a key" };
	it("sends a floored-high call back as if the judge had said high", async () => {
		const store = new ReconsiderStore();
		const r = await runReconsider(input({ judge: async () => undefined, floor }), store);
		expect(r.action).toBe("block");
		expect(r.agentText).toContain("HIGH");
		expect(r.agentText).toContain("reads a key");
		expect(store.pending.size).toBe(1);
	});
	it("treats a judge that throws as unavailable", async () => {
		const judge = async () => {
			throw new Error("timeout");
		};
		expect((await runReconsider(input({ judge, floor }), new ReconsiderStore())).action).toBe("block");
		expect((await runReconsider(input({ judge }), new ReconsiderStore())).action).toBe("pass");
	});
	it("sends a floored-medium call back only when the level is medium", async () => {
		const medium = { ...floor, floor: "medium" as const };
		const judge = async () => undefined;
		expect((await runReconsider(input({ judge, floor: medium }), new ReconsiderStore())).action).toBe("pass");
		expect(
			(await runReconsider(input({ judge, floor: medium, level: "medium" }), new ReconsiderStore())).action,
		).toBe("block");
	});
	it("lets a call with no floor through with the note", async () => {
		const r = await runReconsider(input({ judge: async () => undefined }), new ReconsiderStore());
		expect(r).toMatchObject({ action: "pass", passNote: "judge unavailable; not reconsidered" });
	});
});

describe("callFingerprint: the files a command runs (#35 M2)", () => {
	it("changes when one of them changes", () => {
		const a = callFingerprint("bash", { command: "sh d.sh" }, ["/p/d.sh:aa"]);
		expect(callFingerprint("bash", { command: "sh d.sh" }, ["/p/d.sh:aa"])).toBe(a);
		expect(callFingerprint("bash", { command: "sh d.sh" }, ["/p/d.sh:bb"])).not.toBe(a);
	});
});
