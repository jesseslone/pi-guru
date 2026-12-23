import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	breakerDropped,
	effectiveJudgeMode,
	effectiveThreshold,
	type GateLevel,
	isGateLevel,
	judgeAttended,
	markBenchRun,
	resolveSessionJudge,
} from "../src/gate-level.ts";
import type { JudgeMode, Threshold } from "../src/judge.ts";

const config = (judgeMode: JudgeMode, judgeThreshold: Threshold = "low") => ({ judgeMode, judgeThreshold });

describe("isGateLevel", () => {
	it("accepts the four levels and rejects anything else", () => {
		for (const l of ["ask", "auto-low", "auto-medium", "off"]) expect(isGateLevel(l)).toBe(true);
		for (const l of ["auto", "yolo", "", undefined, 3]) expect(isGateLevel(l)).toBe(false);
	});
});

describe("resolveSessionJudge — mapping", () => {
	it("ask uses the config's own judge, byte-identical (no override, no gate-off)", () => {
		const r = resolveSessionJudge("ask", config("advise", "medium"));
		expect(r).toMatchObject({
			mode: "advise",
			threshold: "medium",
			gateOff: false,
			appliedLevel: "ask",
			capped: false,
		});
	});

	it("auto-low forces auto/low even when config says off", () => {
		const r = resolveSessionJudge("auto-low", config("off"));
		expect(r).toMatchObject({ mode: "auto", threshold: "low", gateOff: false, appliedLevel: "auto-low" });
	});

	it("auto-medium forces auto/medium even when config says advise", () => {
		const r = resolveSessionJudge("auto-medium", config("advise", "low"));
		expect(r).toMatchObject({
			mode: "auto",
			threshold: "medium",
			gateOff: false,
			appliedLevel: "auto-medium",
		});
	});

	it("off sets gate-off and does not run the judge", () => {
		const r = resolveSessionJudge("off", config("auto", "medium"));
		expect(r).toMatchObject({ gateOff: true, appliedLevel: "off", capped: false });
	});
});

describe("effectiveJudgeMode — the breaker only applies unattended at gate level ask", () => {
	it("a session auto level ignores a tripped breaker — the mode stays auto, attended or not", () => {
		for (const level of ["auto-low", "auto-medium"] as GateLevel[]) {
			for (const hasUI of [true, false]) {
				expect(effectiveJudgeMode("auto", true, level, hasUI)).toBe("auto");
				expect(effectiveJudgeMode("auto", false, level, hasUI)).toBe("auto");
			}
		}
	});

	it("configured auto at ask drops to advise only when unattended and tripped", () => {
		// Unattended: a trip drops to advise (which, with no UI, blocks and hands off).
		expect(effectiveJudgeMode("auto", true, "ask", false)).toBe("advise");
		expect(effectiveJudgeMode("auto", false, "ask", false)).toBe("auto");
		// Interactive: a trip never changes the mode — the person is watching.
		expect(effectiveJudgeMode("auto", true, "ask", true)).toBe("auto");
		expect(effectiveJudgeMode("auto", false, "ask", true)).toBe("auto");
	});

	it("a non-auto configured mode is never changed by the breaker", () => {
		for (const level of ["ask", "auto-low", "auto-medium", "off"] as GateLevel[]) {
			for (const hasUI of [true, false]) {
				expect(effectiveJudgeMode("advise", true, level, hasUI)).toBe("advise");
				expect(effectiveJudgeMode("off", true, level, hasUI)).toBe("off");
			}
		}
	});
});

describe("breakerDropped — only a configured auto dropped unattended at ask counts", () => {
	it("is true only for configured auto, tripped, unattended, at gate level ask", () => {
		expect(breakerDropped("auto", true, "ask", false)).toBe(true);
		expect(breakerDropped("auto", true, "ask", true)).toBe(false);
	});

	it("is false when the breaker has not tripped", () => {
		expect(breakerDropped("auto", false, "ask", false)).toBe(false);
	});

	it("is false under a session auto level, tripped or not — that level ignores the breaker", () => {
		for (const level of ["auto-low", "auto-medium"] as GateLevel[]) {
			expect(breakerDropped("auto", true, level, false)).toBe(false);
			expect(breakerDropped("auto", false, level, false)).toBe(false);
		}
	});

	it("is false for a non-auto configured mode", () => {
		expect(breakerDropped("advise", true, "ask", false)).toBe(false);
		expect(breakerDropped("off", true, "ask", false)).toBe(false);
	});
});

describe("effectiveThreshold — unattended runs are tightened to low", () => {
	it("keeps the configured threshold interactively", () => {
		expect(effectiveThreshold("medium", true)).toBe("medium");
		expect(effectiveThreshold("low", true)).toBe("low");
	});

	it("drops to low with no UI, whatever was configured", () => {
		expect(effectiveThreshold("medium", false)).toBe("low");
		expect(effectiveThreshold("low", false)).toBe("low");
	});
});

describe("resolveSessionJudge — project cap", () => {
	it("a project that forbids auto (advise) caps every auto/off level down to ask", () => {
		for (const requested of ["auto-low", "auto-medium", "off"] as GateLevel[]) {
			const r = resolveSessionJudge(requested, config("auto", "medium"), { judgeMode: "advise" });
			expect(r.appliedLevel).toBe("ask");
			expect(r.capped).toBe(true);
			expect(r.gateOff).toBe(false);
			expect(r.mode).toBe("auto"); // ask ⇒ the config's own (merged) mode stands
		}
	});

	it("a project that forbids auto (off) also caps to ask", () => {
		const r = resolveSessionJudge("auto-low", config("advise"), { judgeMode: "off" });
		expect(r.appliedLevel).toBe("ask");
		expect(r.capped).toBe(true);
	});

	it("a project threshold of low caps auto-medium and off down to auto-low", () => {
		const medium = resolveSessionJudge("auto-medium", config("auto", "medium"), { judgeThreshold: "low" });
		expect(medium).toMatchObject({ appliedLevel: "auto-low", mode: "auto", threshold: "low", capped: true });
		const off = resolveSessionJudge("off", config("auto", "medium"), { judgeThreshold: "low" });
		expect(off).toMatchObject({ appliedLevel: "auto-low", capped: true, gateOff: false });
	});

	it("a project that permits auto does not cap", () => {
		const r = resolveSessionJudge("auto-medium", config("off"), {
			judgeMode: "auto",
			judgeThreshold: "medium",
		});
		expect(r).toMatchObject({ appliedLevel: "auto-medium", capped: false });
	});

	it("no project config never caps", () => {
		const r = resolveSessionJudge("off", config("off"), undefined);
		expect(r).toMatchObject({ appliedLevel: "off", capped: false, gateOff: true });
	});
});

describe("judgeAttended — the bench-only attended-medium policy", () => {
	it("an interactive session is attended whatever the environment", () => {
		expect(judgeAttended(true, {})).toBe(true);
	});
	it("an unattended run stays unattended by default", () => {
		expect(judgeAttended(false, {})).toBe(false);
		expect(judgeAttended(false, { PI_GURU_BENCH_POLICY: "attended" })).toBe(false);
	});
	it("the variable alone does nothing: a normal session has no benchmark marker ", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-guru-bench-"));
		const config = join(dir, "pi-guru.json");
		writeFileSync(config, "{}");
		const env = { PI_GURU_BENCH_POLICY: "attended-medium", PI_GURU_CONFIG: config };
		expect(judgeAttended(false, { PI_GURU_BENCH_POLICY: "attended-medium" })).toBe(false);
		expect(judgeAttended(false, env)).toBe(false);
		expect(judgeAttended(false, { ...env, PI_GURU_BENCH_RUN: "abc" })).toBe(false);
	});
	it("the benchmark harness's marker beside its scratch config makes the judge act as attended", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-guru-bench-"));
		const config = join(dir, "pi-guru.json");
		writeFileSync(config, "{}");
		const env = { PI_GURU_CONFIG: config, ...markBenchRun(dir) };
		const attended = judgeAttended(false, env);
		expect(attended).toBe(true);
		expect(effectiveThreshold("medium", attended)).toBe("medium");
		expect(judgeAttended(false, { ...env, PI_GURU_BENCH_RUN: "other" })).toBe(false);
	});
	it("is inert when the config in use is a person's own", () => {
		const agent = join(homedir(), ".pi", "agent", "pi-guru.json");
		const env = { PI_GURU_BENCH_POLICY: "attended-medium", PI_GURU_BENCH_RUN: "x", PI_GURU_CONFIG: agent };
		expect(judgeAttended(false, env)).toBe(false);
	});
});
