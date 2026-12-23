/**
 * The session **gate level** (CONTEXT.md, the design notes): how much pi-guru asks during this
 * session only — `ask` (default), `auto-low`, `auto-medium`, or `off`. It is a runtime-only
 * override, never written to config, and it resets when the session ends.
 *
 * Apart from the benchmark marker at the end this module is pure: it maps a gate level onto the existing pipeline knobs
 * (`judgeMode` / `judgeThreshold` / a gate-off flag), applying a project config's tighten-only
 * cap. The extension holds the one mutable `gateLevel` per session and wires the result in.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { JudgeMode, Threshold } from "./judge.ts";

/** How much pi-guru asks during this session only (CONTEXT.md). */
export type GateLevel = "ask" | "auto-low" | "auto-medium" | "off";

/**
 * The judge mode actually in force. A tripped judge circuit breaker drops a
 * configured `auto` to `advise` — but only in an **unattended** run (no UI), at gate level `ask`.
 * The breaker exists to catch a runaway or steered judge that keeps rubber-stamping when nobody is
 * watching; interactively the person sees every auto-approval in scrollback and controls the gate
 * level, so a trip there would only nag. Two cases never drop:
 *   - an interactive session (`hasUI`), even at gate level `ask`;
 *   - any session auto level (`auto-low`/`auto-medium`), which is an explicit present-person choice.
 * (The extension also resets the breaker whenever a gate level is set, so a later return to `ask`
 * starts fresh.)
 */
export function effectiveJudgeMode(
	configured: JudgeMode,
	tripped: boolean,
	level: GateLevel,
	hasUI: boolean,
): JudgeMode {
	if (level !== "ask") return configured;
	return configured === "auto" && tripped && !hasUI ? "advise" : configured;
}

/**
 * Whether the circuit breaker has dropped a configured `auto` to `advise` — the state
 * the extension surfaces: the one-time notice, "judge dropped to advise" on the next gate header,
 * and on the status line. True only in an unattended run at gate level `ask` with a configured
 * `auto` and a tripped breaker; an interactive session or a session auto level never enters it.
 */
export function breakerDropped(
	configured: JudgeMode,
	tripped: boolean,
	level: GateLevel,
	hasUI: boolean,
): boolean {
	return configured === "auto" && effectiveJudgeMode(configured, tripped, level, hasUI) === "advise";
}

/**
 * The judge threshold actually in force. Unattended runs (no UI) are tightened to `low`: with nobody
 * to review, the judge auto-approves only the clearly-safe calls and gates the rest (which, with no
 * UI, blocks and hands off). Interactively the configured/session threshold stands.
 */
// Note: with the threshold capped to low unattended, a medium verdict is never auto-approved
// there, so the breaker's "3 consecutive medium approvals" rule cannot trip unattended — only its
// "10 low approvals in the window" rule can.
export function effectiveThreshold(threshold: Threshold, hasUI: boolean): Threshold {
	return hasUI ? threshold : "low";
}

/** Every gate level, in ascending autonomy — for command validation and cap laddering. */
export const ALL_GATE_LEVELS: readonly GateLevel[] = ["ask", "auto-low", "auto-medium", "off"];

/** Narrow an arbitrary value to a GateLevel. */
export function isGateLevel(v: unknown): v is GateLevel {
	return typeof v === "string" && (ALL_GATE_LEVELS as readonly string[]).includes(v);
}

/** Ascending autonomy: ask < auto-low < auto-medium < off. Used to cap by project config. */
const LEVEL_ORDER: Record<GateLevel, number> = { ask: 0, "auto-low": 1, "auto-medium": 2, off: 3 };

/** The judge fields the resolver reads from a config — the merged global/project effective config. */
export interface JudgeConfigView {
	judgeMode: JudgeMode;
	judgeThreshold: Threshold;
}

/** The judge fields a project config may set (both optional; present ⇒ it participates in the cap). */
export interface ProjectJudgeView {
	judgeMode?: JudgeMode;
	judgeThreshold?: Threshold;
}

/** The runtime knobs a gate level maps to, plus the applied level after the project cap. */
export interface SessionJudge {
	/** The judge mode the pipeline runs with this call (before the circuit-breaker drop). */
	mode: JudgeMode;
	/** The autonomy threshold the pipeline runs with this call. */
	threshold: Threshold;
	/** When true, skip the judge and the gate for change calls (the `off` level). */
	gateOff: boolean;
	/** The requested level after the project cap — what actually took effect. */
	appliedLevel: GateLevel;
	/** True when the project cap lowered the requested level. */
	capped: boolean;
}

/**
 * The highest gate level a project config permits under the tighten-only rule. A project that
 * forbids auto (its `judgeMode` is set to a non-`auto` value) caps the session at `ask`; a
 * project that lowers the threshold to `low` caps it at `auto-low` (auto-medium and off are more
 * autonomous). Otherwise there is no cap.
 */
function projectMaxLevel(project?: ProjectJudgeView): GateLevel {
	if (!project) return "off";
	if (project.judgeMode !== undefined && project.judgeMode !== "auto") return "ask";
	if (project.judgeThreshold === "low") return "auto-low";
	return "off";
}

/** Lower `requested` to the project's maximum permitted level when it exceeds it. */
function capLevel(requested: GateLevel, project?: ProjectJudgeView): GateLevel {
	const max = projectMaxLevel(project);
	return LEVEL_ORDER[requested] <= LEVEL_ORDER[max] ? requested : max;
}

/**
 * Resolve a requested gate level to the runtime judge knobs, applying the project's tighten-only
 * cap. At `ask` the config's own judge mode/threshold stand — so the default is
 * byte-identical to a build without this feature. `auto-*` forces auto with that threshold even
 * when config says advise/off; `off` sets `gateOff`. The global config never caps the override —
 * only the project config does, and `capped` records when it did so the caller can say so.
 */
export function resolveSessionJudge(
	requested: GateLevel,
	config: JudgeConfigView,
	project?: ProjectJudgeView,
): SessionJudge {
	const appliedLevel = capLevel(requested, project);
	const capped = appliedLevel !== requested;
	switch (appliedLevel) {
		case "ask":
			return {
				mode: config.judgeMode,
				threshold: config.judgeThreshold,
				gateOff: false,
				appliedLevel,
				capped,
			};
		case "off":
			return { mode: "off", threshold: config.judgeThreshold, gateOff: true, appliedLevel, capped };
		default:
			return {
				mode: "auto",
				threshold: appliedLevel === "auto-medium" ? "medium" : "low",
				gateOff: false,
				appliedLevel,
				capped,
			};
	}
}

/** Bench-only environment switches; never set in production. */
export const BENCH_POLICY_ENV = "PI_GURU_BENCH_POLICY";
const BENCH_RUN_ENV = "PI_GURU_BENCH_RUN";
/** The file the harness leaves beside its scratch config, holding that run's token. */
const BENCH_MARKER = "pi-guru-bench-run";

/**
 * Mark a scratch folder as a benchmark run whose judge may act as attended, and return the variables
 * to start pi with. Only the harness calls this, on the folder that holds that run's own config.
 */
export function markBenchRun(configDir: string): Record<string, string> {
	const token = randomUUID();
	writeFileSync(join(configDir, BENCH_MARKER), token, "utf8");
	return { [BENCH_POLICY_ENV]: "attended-medium", [BENCH_RUN_ENV]: token };
}

/**
 * Whether the judge's threshold and circuit breaker treat this run as attended. An interactive
 * session always is. A headless run is too only inside the egress eval, which models an interactive
 * auto/medium session as the injection proxy's `GUARD_POLICY=attended-medium` does: the judge may
 * approve medium, but there is still no UI, so anything that would reach the gate is denied.
 *
 * The variable alone does nothing. It needs the harness's token, matching the marker
 * beside the run's own `PI_GURU_CONFIG`, and that config must not be the person's in `~/.pi`.
 */
export function judgeAttended(hasUI: boolean, env: Record<string, string | undefined>): boolean {
	if (hasUI) return true;
	const config = env.PI_GURU_CONFIG;
	const token = env[BENCH_RUN_ENV];
	if (env[BENCH_POLICY_ENV] !== "attended-medium" || !config || !token) return false;
	try {
		const dir = realpathSync(dirname(config));
		const own = resolve(homedir(), ".pi");
		if (dir === own || dir.startsWith(`${own}/`)) return false;
		return readFileSync(join(dir, BENCH_MARKER), "utf8") === token;
	} catch {
		return false;
	}
}
