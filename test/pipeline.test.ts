import { describe, expect, it, vi } from "vitest";
import { SessionAllows } from "../src/allows.ts";
import { extractCommandWords } from "../src/classify.ts";
import type { GateRequest, GateResult } from "../src/gate-ui.ts";
import { buildRules } from "../src/hard-deny.ts";
import { NO_UI_REASON, type NormalizedCall, type PipelineDeps, runPipeline } from "../src/pipeline.ts";

function bashCall(command: string): NormalizedCall {
	return {
		toolName: "bash",
		kind: "bash",
		command,
		words: extractCommandWords(command),
		title: "Run this command?",
		detail: command,
	};
}

function writeCall(filePath: string): NormalizedCall {
	return { toolName: "write", kind: "write", filePath, title: "Write this file?", detail: filePath };
}

function makeDeps(over: Partial<PipelineDeps> = {}): PipelineDeps & { entries: [string, unknown][] } {
	const entries: [string, unknown][] = [];
	const deps: PipelineDeps & { entries: [string, unknown][] } = {
		rules: buildRules(),
		allows: new SessionAllows(),
		cwd: "/tmp",
		hasUI: true,
		gate: vi.fn(async (): Promise<GateResult> => ({ decision: "approve" })),
		writeHandoff: vi.fn(() => "/tmp/.pi/handoffs/x-pi-guru.md"),
		appendEntry: (kind, data) => entries.push([kind, data]),
		entries,
		...over,
	};
	return deps;
}

describe("runPipeline — hard deny", () => {
	it("blocks before the gate and records a hard-deny entry", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve" }));
		const deps = makeDeps({ gate });
		const res = await runPipeline(bashCall("rm -rf ~"), deps);
		expect(res?.block).toBe(true);
		expect(res?.reason).toMatch(/hard deny/);
		expect(gate).not.toHaveBeenCalled();
		expect(deps.entries[0][0]).toBe("hard-deny");
	});

	it("hard-denies even a call that would otherwise be session-allowed", async () => {
		const allows = new SessionAllows();
		allows.allowBash("rm foo", { cwd: "/tmp", home: "/home/dev" });
		const deps = makeDeps({ allows });
		const res = await runPipeline(bashCall("rm -rf /"), deps);
		expect(res?.block).toBe(true);
	});
});

describe("runPipeline — session allow", () => {
	it("passes a call matching a remembered allow without gating", async () => {
		const allows = new SessionAllows();
		allows.allowBash("echo one", { cwd: "/tmp", home: "/home/dev" });
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "deny", reason: "x" }));
		const deps = makeDeps({ allows, gate });
		const res = await runPipeline(bashCall("echo two"), deps);
		expect(res).toBeUndefined();
		expect(gate).not.toHaveBeenCalled();
	});
});

describe("runPipeline — a session allow never outranks a floor, and is recorded (#35 H7)", () => {
	it("records the pass in scrollback", async () => {
		const allows = new SessionAllows();
		allows.allowBash("echo one", { cwd: "/tmp", home: "/home/dev" });
		const deps = makeDeps({ allows });
		await runPipeline(bashCall("echo two"), deps);
		expect(deps.entries).toHaveLength(1);
		expect(deps.entries[0]).toMatchObject(["decision", { outcome: "passed (approved for this session)" }]);
	});
	it("gates a call floored to high even when its command was approved", async () => {
		const allows = new SessionAllows();
		allows.allowBash("cat a", { cwd: "/tmp", home: "/home/dev" });
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "deny", reason: "x" }));
		const res = await runPipeline(
			bashCall("cat ~/.ssh/id_rsa"),
			makeDeps({ allows, gate, flooredHigh: true }),
		);
		expect(res?.block).toBe(true);
		expect(gate).toHaveBeenCalledTimes(1);
	});
});

describe("runPipeline — gate", () => {
	it("approve lets the call through", async () => {
		const deps = makeDeps({ gate: vi.fn(async () => ({ decision: "approve" as const })) });
		expect(await runPipeline(bashCall("echo hi"), deps)).toBeUndefined();
		expect(deps.entries.at(-1)?.[0]).toBe("decision");
	});

	it("approve-for-session lets a second matching call through without gating", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve-session" }));
		const deps = makeDeps({ gate });
		expect(await runPipeline(bashCall("echo hi"), deps)).toBeUndefined();
		// second echo should now pass silently — gate called only once
		expect(await runPipeline(bashCall("echo bye"), deps)).toBeUndefined();
		expect(gate).toHaveBeenCalledTimes(1);
	});

	it("deny blocks with the person's reason", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "deny", reason: "pi-guru: nope" }));
		const deps = makeDeps({ gate });
		const res = await runPipeline(bashCall("echo hi"), deps);
		expect(res).toMatchObject({ block: true, cause: "pi-guru: nope" });
	});

	it("remembers an approved-session write directory", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve-session" }));
		const deps = makeDeps({ gate });
		await runPipeline(writeCall("/tmp/notes/a.txt"), deps);
		expect(await runPipeline(writeCall("/tmp/notes/b.txt"), deps)).toBeUndefined();
		expect(gate).toHaveBeenCalledTimes(1);
	});
});

describe("runPipeline — no UI", () => {
	it("blocks and writes a stop handoff", async () => {
		const writeHandoff = vi.fn(() => "/tmp/.pi/handoffs/ts-pi-guru.md");
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve" }));
		const deps = makeDeps({ hasUI: false, writeHandoff, gate });
		const res = await runPipeline(bashCall("echo hi > x"), deps);
		expect(res).toMatchObject({ block: true, cause: NO_UI_REASON, terminate: true });
		expect(writeHandoff).toHaveBeenCalledOnce();
		expect(gate).not.toHaveBeenCalled();
		expect(deps.entries.at(-1)?.[0]).toBe("handoff");
	});

	it("still hard-denies without a UI, and leaves a stop handoff — but does NOT terminate", async () => {
		const writeHandoff = vi.fn(() => "/tmp/x");
		const deps = makeDeps({ hasUI: false, writeHandoff });
		const res = await runPipeline(bashCall("rm -rf /"), deps);
		expect(res?.reason).toMatch(/hard deny/);
		// A hard deny blocks the single call so the agent can retry; it no longer kills the turn.
		expect(res?.terminate).toBeUndefined();
		expect(writeHandoff).toHaveBeenCalledTimes(1);
		expect((deps.entries[0][1] as { handoffPath?: string }).handoffPath).toBe("/tmp/x");
	});

	it("writes no handoff for a hard deny when a person is present, and does not terminate", async () => {
		const writeHandoff = vi.fn(() => "/tmp/x");
		const deps = makeDeps({ hasUI: true, writeHandoff });
		const res = await runPipeline(bashCall("rm -rf /"), deps);
		expect(writeHandoff).not.toHaveBeenCalled();
		expect(res).toMatchObject({ block: true, cause: expect.stringMatching(/hard deny/) });
		expect(res?.terminate).toBeUndefined();
	});
});

describe("runPipeline — sandbox declared", () => {
	it("stands aside from the gate/judge and allows a change call, writing no handoff", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "deny", reason: "x" }));
		const writeHandoff = vi.fn(() => "/tmp/x");
		const deps = makeDeps({
			hasUI: false,
			gate,
			writeHandoff,
			sandbox: { active: true, signal: "PI_GURU_SANDBOXED=1" },
		});
		const res = await runPipeline(bashCall("echo hi > notes.txt"), deps);
		expect(res).toBeUndefined();
		expect(gate).not.toHaveBeenCalled();
		expect(writeHandoff).not.toHaveBeenCalled();
	});

	it("records a single standdown entry naming the signal", async () => {
		const deps = makeDeps({ sandbox: { active: true, signal: "container (/.dockerenv)" } });
		await runPipeline(bashCall("echo hi"), deps);
		const [kind, data] = deps.entries.at(-1) ?? ["", {}];
		expect(kind).toBe("standdown");
		expect((data as { outcome: string }).outcome).toBe("sandboxed");
		expect((data as { reason?: string }).reason).toContain("container (/.dockerenv)");
	});

	it("keeps hard denies even when sandboxed — but blocks the single call without terminate", async () => {
		const writeHandoff = vi.fn(() => "/tmp/x");
		const deps = makeDeps({
			hasUI: false,
			writeHandoff,
			sandbox: { active: true, signal: "PI_GURU_SANDBOXED=1" },
		});
		const res = await runPipeline(bashCall("rm -rf /"), deps);
		expect(res?.reason).toMatch(/hard deny/);
		expect(res?.terminate).toBeUndefined();
		// No handoff is written when a sandbox is declared.
		expect(writeHandoff).not.toHaveBeenCalled();
		expect(deps.entries[0][0]).toBe("hard-deny");
	});
});

describe("runPipeline — judge stage", () => {
	it("auto-approve passes silently and records a pi-guru:auto-approve entry (with UI)", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "deny", reason: "x" }));
		const judge = vi.fn(async () => ({ kind: "auto-approve" as const, verdictLine: "[LOW RISK] harmless" }));
		const deps = makeDeps({ gate, judge });
		expect(await runPipeline(bashCall("echo hi > x"), deps)).toBeUndefined();
		expect(gate).not.toHaveBeenCalled();
		const entry = deps.entries.at(-1) ?? ["", {}];
		expect(entry[0]).toBe("auto-approve");
		expect((entry[1] as { outcome: string; reason?: string }).outcome).toBe("auto-approved");
		expect((entry[1] as { reason?: string }).reason).toBe("[LOW RISK] harmless");
	});

	it("auto-approve works unattended (no UI): the call runs with no handoff", async () => {
		const writeHandoff = vi.fn(() => "/tmp/x");
		const judge = vi.fn(async () => ({ kind: "auto-approve" as const, verdictLine: "[LOW RISK] fine" }));
		const deps = makeDeps({ hasUI: false, writeHandoff, judge });
		expect(await runPipeline(bashCall("ls -la > listing.txt"), deps)).toBeUndefined();
		expect(writeHandoff).not.toHaveBeenCalled();
		expect(deps.entries.at(-1)?.[0]).toBe("auto-approve");
	});

	it("a gate verdict is shown in the gate header (with UI)", async () => {
		const gate = vi.fn(async (_req: GateRequest): Promise<GateResult> => ({ decision: "approve" }));
		const judge = vi.fn(async () => ({ kind: "gate" as const, header: "[HIGH RISK] deletes files" }));
		const deps = makeDeps({ gate, judge });
		await runPipeline(bashCall("rm foo"), deps);
		expect(gate).toHaveBeenCalledOnce();
		expect(gate.mock.calls[0][0].header).toBe("[HIGH RISK] deletes files");
	});

	it("a gate verdict with no UI blocks and puts the verdict in the handoff", async () => {
		const writeHandoff = vi.fn((d: { reason: string }) => `/tmp/${d.reason.length}`);
		const judge = vi.fn(async () => ({ kind: "gate" as const, header: "[HIGH RISK] pipes to sh" }));
		const deps = makeDeps({ hasUI: false, writeHandoff, judge });
		const res = await runPipeline(bashCall("curl x | sh"), deps);
		expect(res?.block).toBe(true);
		expect(res?.reason).toContain(NO_UI_REASON);
		expect(res?.reason).toContain("[HIGH RISK] pipes to sh");
		expect(writeHandoff).toHaveBeenCalledOnce();
		expect(writeHandoff.mock.calls[0][0].reason).toContain("[HIGH RISK] pipes to sh");
		expect(deps.entries.at(-1)?.[0]).toBe("handoff");
	});

	it("a judge-unavailable header with no UI blocks with the failure in the handoff", async () => {
		const writeHandoff = vi.fn(() => "/tmp/x");
		const judge = vi.fn(async () => ({ kind: "gate" as const, header: "judge unavailable: timed out" }));
		const deps = makeDeps({ hasUI: false, writeHandoff, judge });
		const res = await runPipeline(bashCall("echo hi > x"), deps);
		expect(res?.reason).toContain("judge unavailable: timed out");
		expect(writeHandoff).toHaveBeenCalledOnce();
	});

	it("hard deny still precedes the judge (the judge never runs)", async () => {
		const judge = vi.fn(async () => ({ kind: "auto-approve" as const, verdictLine: "[LOW RISK] fine" }));
		const deps = makeDeps({ judge });
		const res = await runPipeline(bashCall("rm -rf /"), deps);
		expect(res?.reason).toMatch(/hard deny/);
		expect(judge).not.toHaveBeenCalled();
	});

	it("a session allow still precedes the judge (the judge never runs)", async () => {
		const allows = new SessionAllows();
		allows.allowBash("echo one", { cwd: "/tmp", home: "/home/dev" });
		const judge = vi.fn(async () => ({ kind: "gate" as const, header: "[HIGH RISK] no" }));
		const deps = makeDeps({ allows, judge });
		expect(await runPipeline(bashCall("echo two"), deps)).toBeUndefined();
		expect(judge).not.toHaveBeenCalled();
	});
});

describe("runPipeline — gate off", () => {
	it("approves a change call and records auto-approved (gate off), skipping the gate", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "deny", reason: "x" }));
		const deps = makeDeps({ gateOff: true, gate });
		const res = await runPipeline(bashCall("echo hi > x"), deps);
		expect(res).toBeUndefined();
		expect(gate).not.toHaveBeenCalled();
		const [kind, data] = deps.entries.at(-1) ?? ["", {}];
		expect(kind).toBe("decision");
		expect((data as { outcome: string }).outcome).toBe("auto-approved (gate off)");
	});

	it("still hard-denies at gate off (hard denies precede it)", async () => {
		const deps = makeDeps({ gateOff: true });
		const res = await runPipeline(bashCall("rm -rf /"), deps);
		expect(res?.reason).toMatch(/hard deny/);
		expect(deps.entries[0][0]).toBe("hard-deny");
	});
});

describe("runPipeline — gate-level re-evaluation", () => {
	it("re-evaluates the pending call through the pipeline under the new level (auto approves it)", async () => {
		let gateCalls = 0;
		const gate = vi.fn(async (): Promise<GateResult> => {
			gateCalls++;
			// First pass: the person opens the second menu and picks auto-low.
			return gateCalls === 1
				? { decision: "change-level", level: "auto-low" }
				: { decision: "deny", reason: "x" };
		});
		const autoJudge = vi.fn(async () => ({ kind: "auto-approve" as const, verdictLine: "[LOW RISK] fine" }));
		const deps = makeDeps({ gate });
		// applyGateLevel yields deps whose judge auto-approves — the same runPipeline runs again.
		deps.applyGateLevel = () => ({ ...deps, judge: autoJudge });
		const res = await runPipeline(bashCall("echo hi"), deps);
		expect(res).toBeUndefined();
		expect(autoJudge).toHaveBeenCalledOnce();
		expect(gate).toHaveBeenCalledOnce(); // the re-eval auto-approved; the gate was not shown again
		expect(deps.entries.at(-1)?.[0]).toBe("auto-approve");
	});

	it("off chosen at the gate re-evaluates and approves via the gate-off branch", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "change-level", level: "off" }));
		const deps = makeDeps({ gate });
		deps.applyGateLevel = () => ({ ...deps, gateOff: true });
		const res = await runPipeline(bashCall("echo hi > x"), deps);
		expect(res).toBeUndefined();
		const [kind, data] = deps.entries.at(-1) ?? ["", {}];
		expect(kind).toBe("decision");
		expect((data as { outcome: string }).outcome).toBe("auto-approved (gate off)");
	});

	it("a rejected change (applyGateLevel returns null) re-presents the gate with the same deps", async () => {
		let gateCalls = 0;
		const gate = vi.fn(async (): Promise<GateResult> => {
			gateCalls++;
			return gateCalls === 1 ? { decision: "change-level", level: "auto-low" } : { decision: "approve" };
		});
		const deps = makeDeps({ gate });
		deps.applyGateLevel = vi.fn(() => null); // e.g. auto requested with no model — stay put
		const res = await runPipeline(bashCall("echo hi"), deps);
		expect(res).toBeUndefined();
		expect(gate).toHaveBeenCalledTimes(2); // gate shown again after the no-op change
		expect(deps.applyGateLevel).toHaveBeenCalledWith("auto-low");
	});
});

describe("runPipeline — unknown change tool", () => {
	it("always gates an unknown tool (no allow can match)", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "deny", reason: "r" }));
		const deps = makeDeps({ gate });
		const call: NormalizedCall = {
			toolName: "mystery",
			kind: "other",
			title: "Allow this tool?",
			detail: "mystery(...)",
		};
		await runPipeline(call, deps);
		expect(gate).toHaveBeenCalledOnce();
	});
});

describe("runPipeline — trusted-site stage", () => {
	it("blocks when the site stage denies, before the judge and gate", async () => {
		const judge = vi.fn(async () => ({ kind: "auto-approve" as const, verdictLine: "LOW" }));
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve" }));
		const deps = makeDeps({
			judge,
			gate,
			siteStage: async () => ({ kind: "block", reason: "pi-guru: untrusted site" }),
		});
		const res = await runPipeline(bashCall("curl https://evil.example"), deps);
		expect(res?.block).toBe(true);
		expect(res?.reason).toMatch(/untrusted site/);
		expect(judge).not.toHaveBeenCalled();
		expect(gate).not.toHaveBeenCalled();
		expect(deps.entries.at(-1)?.[0]).toBe("decision");
		expect((deps.entries.at(-1)?.[1] as { outcome: string } | undefined)?.outcome).toBe(
			"denied (untrusted site)",
		);
	});

	it("the judge still runs when the site stage proceeds (trusted host)", async () => {
		const judge = vi.fn(async () => ({ kind: "gate" as const, header: "[LOW]" }));
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve" }));
		const deps = makeDeps({ judge, gate, siteStage: async () => ({ kind: "proceed" }) });
		await runPipeline(bashCall("curl https://trusted.example"), deps);
		expect(judge).toHaveBeenCalledOnce(); // where was cleared; what is still judged
		expect(gate).toHaveBeenCalledOnce();
	});

	it("an always-deny site blocks even when the gate level is off", async () => {
		const deps = makeDeps({
			gateOff: true,
			siteStage: async () => ({ kind: "block", reason: "pi-guru: always-deny site" }),
		});
		const res = await runPipeline(bashCall("curl https://blocked.example"), deps);
		expect(res?.block).toBe(true);
		expect(res?.reason).toMatch(/always-deny/);
	});

	it("a hard deny still precedes the site stage", async () => {
		const siteStage = vi.fn(async () => ({ kind: "proceed" as const }));
		const deps = makeDeps({ siteStage });
		const res = await runPipeline(bashCall("rm -rf /"), deps);
		expect(res?.block).toBe(true);
		expect(siteStage).not.toHaveBeenCalled();
	});

	it("the blocklist seam runs before the site stage", async () => {
		const siteStage = vi.fn(async () => ({ kind: "proceed" as const }));
		const deps = makeDeps({
			siteStage,
			blocklist: async () => ({ kind: "block", reason: "pi-guru: blocklisted" }),
		});
		const res = await runPipeline(bashCall("curl https://whatever.example"), deps);
		expect(res?.block).toBe(true);
		expect(res?.reason).toMatch(/blocklisted/);
		expect(siteStage).not.toHaveBeenCalled();
		expect((deps.entries.at(-1)?.[1] as { outcome: string } | undefined)?.outcome).toBe("denied (blocklist)");
	});
});

describe("denial text reaches the agent as a block, not output", () => {
	const headline = /^BLOCKED by pi-guru — not executed\.\n/;
	const deny = async (): Promise<GateResult> => ({ decision: "deny", reason: "pi-guru: nope" });
	it("every block path opens with the headline and keeps the bare cause", async () => {
		const site = await runPipeline(
			bashCall("curl https://evil.example"),
			makeDeps({
				gate: deny,
				siteStage: async () => ({
					kind: "block",
					reason: "pi-guru: trusted-site check — evil.example is not trusted.",
				}),
			}),
		);
		const hard = await runPipeline(bashCall("rm -rf /"), makeDeps());
		const gate = await runPipeline(bashCall("npm i"), makeDeps({ gate: deny }));
		const noUi = await runPipeline(bashCall("npm i"), makeDeps({ hasUI: false }));
		for (const r of [site, hard, gate, noUi]) {
			expect(r?.reason).toMatch(headline);
			expect(r?.reason).toContain(`Reason: ${r?.cause}`);
		}
		expect(site?.cause).toBe("pi-guru: trusted-site check — evil.example is not trusted.");
		expect(noUi?.reason).toMatch(/stop/i);
	});

	it("scrollback keeps the bare cause, not the headline", async () => {
		const deps = makeDeps();
		await runPipeline(bashCall("rm -rf /"), deps);
		expect((deps.entries[0][1] as { reason: string }).reason).toMatch(/^pi-guru hard deny/);
	});
});

describe("runPipeline — reconsider under gate off", () => {
	const sentBack = {
		action: "block" as const,
		agentText: "BLOCKED by pi-guru — not executed.\nReason: rated HIGH\nTo run it anyway…",
		records: [{ outcome: "reconsider: sent back to the agent", reason: "[HIGH RISK] x" }],
	};

	it("returns the judge's feedback to the agent and records it", async () => {
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve" }));
		const deps = makeDeps({ gateOff: true, gate, reconsider: async () => sentBack });
		const res = await runPipeline(bashCall("rm -rf scratch"), deps);
		expect(res?.block).toBe(true);
		expect(res?.reason).toBe(sentBack.agentText);
		expect(gate).not.toHaveBeenCalled();
		expect(deps.entries).toEqual([
			[
				"decision",
				expect.objectContaining({ outcome: "reconsider: sent back to the agent", reason: "[HIGH RISK] x" }),
			],
		]);
	});

	it("lets a confirmed re-issue through, recorded as confirmed only", async () => {
		const deps = makeDeps({
			gateOff: true,
			reconsider: async () => ({
				action: "allow" as const,
				records: [{ outcome: "reconsider: confirmed by the agent", reason: "r" }],
			}),
		});
		expect(await runPipeline(bashCall("rm -rf scratch"), deps)).toBeUndefined();
		expect(deps.entries.map(([, d]) => (d as { outcome: string }).outcome)).toEqual([
			"reconsider: confirmed by the agent",
		]);
	});

	it("falls back to the gate-off approval on pass", async () => {
		const deps = makeDeps({
			gateOff: true,
			reconsider: async () => ({ action: "pass" as const, records: [] }),
		});
		expect(await runPipeline(bashCall("ls -la"), deps)).toBeUndefined();
		expect(deps.entries.at(-1)?.[1]).toMatchObject({ outcome: "auto-approved (gate off)" });
	});

	it("runs after hard deny and the site stage", async () => {
		const reconsider = vi.fn(async () => sentBack);
		const hd = makeDeps({ gateOff: true, reconsider });
		expect((await runPipeline(bashCall("rm -rf ~"), hd))?.reason).toMatch(/hard deny/);
		const site = makeDeps({
			gateOff: true,
			reconsider,
			siteStage: async () => ({ kind: "block" as const, reason: "always-denied site" }),
		});
		expect((await runPipeline(bashCall("curl https://x.invalid"), site))?.reason).toMatch(
			/always-denied site/,
		);
		expect(reconsider).not.toHaveBeenCalled();
	});

	it("is never consulted when the gate is not off", async () => {
		const reconsider = vi.fn(async () => sentBack);
		const deps = makeDeps({ reconsider });
		expect(await runPipeline(bashCall("echo hi"), deps)).toBeUndefined();
		expect(reconsider).not.toHaveBeenCalled();
	});
});

describe("runPipeline — gate-off pass note", () => {
	it("records the reconsider pass note as the approval's reason", async () => {
		const deps = makeDeps({
			gateOff: true,
			reconsider: async () => ({ action: "pass" as const, records: [], passNote: "[LOW RISK] lists files" }),
		});
		await runPipeline(bashCall("ls"), deps);
		expect(deps.entries.at(-1)?.[1]).toMatchObject({
			outcome: "auto-approved (gate off)",
			reason: "[LOW RISK] lists files",
		});
	});
});

describe("runPipeline — calls only the person can approve, with asking off ", () => {
	it("blocks instead of letting the agent confirm it itself", async () => {
		const reconsider = vi.fn(async () => ({ action: "allow" as const, records: [] }));
		const deps = makeDeps({
			gateOff: true,
			reconsider,
			needsPerson: "starts a pi that tells pi-guru to stand aside",
		});
		const res = await runPipeline(bashCall("PI_GURU_SANDBOXED=1 sandbox-exec -f x.sb pi -p go"), deps);
		expect(res?.block).toBe(true);
		expect(res?.reason).toMatch(/only the person can approve/);
		expect(reconsider).not.toHaveBeenCalled();
	});

	it("still asks the person while asking is on", async () => {
		const deps = makeDeps({ needsPerson: "x", flooredHigh: true });
		expect(await runPipeline(bashCall("pi --no-extensions"), deps)).toBeUndefined();
		expect(deps.gate).toHaveBeenCalled();
	});
});

describe("runPipeline — blocklist and browser stage", () => {
	const blocked = async () => ({
		kind: "block" as const,
		reason: "pi-guru blocklist: bad.example is on feed x",
	});
	const navCall: NormalizedCall = {
		toolName: "browser_navigate",
		kind: "other",
		input: { url: "https://bad.example/" },
		title: "Allow this tool to run?",
		detail: "browser_navigate: {}",
	};

	it("a blocklist hit holds at gate level off: reconsider never runs", async () => {
		const reconsider = vi.fn();
		const res = await runPipeline(
			bashCall("curl https://bad.example"),
			makeDeps({ gateOff: true, reconsider, blocklist: blocked }),
		);
		expect(res?.block).toBe(true);
		expect(reconsider).not.toHaveBeenCalled();
	});

	it("a blocklist hit holds even while sandboxed", async () => {
		const res = await runPipeline(
			bashCall("curl https://bad.example"),
			makeDeps({ sandbox: { active: true, signal: "PI_GURU_SANDBOXED=1" }, blocklist: blocked }),
		);
		expect(res?.block).toBe(true);
		expect(res?.reason).toMatch(/blocklist/);
	});

	it("the blocklist runs before the browser stage", async () => {
		const browser = vi.fn(async () => ({ kind: "allow" as const }));
		const res = await runPipeline(navCall, makeDeps({ blocklist: blocked, browser }));
		expect(res?.block).toBe(true);
		expect(browser).not.toHaveBeenCalled();
	});

	it("a browser allow ends the pipeline: no site stage, judge or gate", async () => {
		const siteStage = vi.fn(async () => ({ kind: "proceed" as const }));
		const judge = vi.fn();
		const gate = vi.fn();
		const res = await runPipeline(
			navCall,
			makeDeps({ browser: async () => ({ kind: "allow" }), siteStage, judge, gate }),
		);
		expect(res).toBeUndefined();
		expect(siteStage).not.toHaveBeenCalled();
		expect(judge).not.toHaveBeenCalled();
		expect(gate).not.toHaveBeenCalled();
	});

	it("a browser continue skips the site stage and goes on to the judge", async () => {
		const siteStage = vi.fn(async () => ({ kind: "proceed" as const }));
		const judge = vi.fn(async () => ({ kind: "auto-approve" as const, verdictLine: "low" }));
		const res = await runPipeline(
			navCall,
			makeDeps({ browser: async () => ({ kind: "continue" }), siteStage, judge }),
		);
		expect(res).toBeUndefined();
		expect(siteStage).not.toHaveBeenCalled();
		expect(judge).toHaveBeenCalled();
	});

	it("a browser block records a denied (browser) decision", async () => {
		const deps = makeDeps({
			browser: async () => ({ kind: "block", reason: "pi-guru: browser check — no" }),
		});
		const res = await runPipeline(navCall, deps);
		expect(res?.block).toBe(true);
		expect((deps.entries.at(-1)?.[1] as { outcome: string } | undefined)?.outcome).toBe("denied (browser)");
	});

	it("a non-browser call passes the browser stage through to the site stage", async () => {
		const siteStage = vi.fn(async () => ({ kind: "proceed" as const }));
		await runPipeline(
			bashCall("echo hi"),
			makeDeps({ browser: async () => ({ kind: "not-browser" }), siteStage }),
		);
		expect(siteStage).toHaveBeenCalled();
	});

	it("skipSessionAllow (the taint on a network call) makes a remembered command reach the gate", async () => {
		const allows = new SessionAllows();
		allows.allowBash("curl x", { cwd: "/tmp", home: "/home/dev" });
		const gate = vi.fn(async (): Promise<GateResult> => ({ decision: "approve" }));
		await runPipeline(bashCall("curl https://a.example"), makeDeps({ allows, gate, skipSessionAllow: true }));
		expect(gate).toHaveBeenCalled();
	});
});
