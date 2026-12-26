/**
 * The decision pipeline for a change call, in order:
 *   1. hard deny   — deterministic block, overrides everything
 *   2. session allow — a remembered approval passes silently
 *   3. judge       — rate the call (only when judge mode is advise or auto, the design notes);
 *                    auto-approve within the threshold, otherwise carry a verdict to the gate
 *   4. gate        — ask a person (Approve / Deny / …), verdict shown in the header
 *   5. no UI       — block and write a stop handoff when no person is present (with the
 *                    verdict/failure text when the judge ran in auto mode)
 *
 * Kept independent of the pi runtime: the extension entry adapts `tool_call` events
 * into a `NormalizedCall` and injects the side effects (judge, gate, handoff, session entry)
 * so the whole flow is unit-testable with fakes.
 */

import type { SessionAllows } from "./allows.ts";
import type { BrowserStageResult } from "./browser/browser.ts";
import type { CommandWords } from "./classify.ts";
import { type BlockedNext, blockedReason, DEFAULT_DENY_REASON } from "./denial.ts";
import type { GateLevel } from "./gate-level.ts";
import type { GateRequest, GateResult } from "./gate-ui.ts";
import type { HandoffDetails } from "./handoff.ts";
import type { CompiledRule, HardDenyRule } from "./hard-deny.ts";
import { hardDenials, hardDenyPath } from "./hard-deny.ts";
import { defaultProtect, type ProtectContext } from "./protect.ts";
import type { ReconsiderResult } from "./reconsider.ts";
import { redactSecrets } from "./redact.ts";
import { nextMessageText } from "./run-files.ts";
import type { ShellReading } from "./shell/walk.ts";

/** The reason returned to the agent when a change call is blocked with no person present. */
export const NO_UI_REASON =
	"pi-guru: no one is here to review this change. Run pi interactively to decide at the gate, or turn on the judge's auto mode to let it approve low-risk changes for you.";

/** The same when the judge's auto mode is on, and the judge left the change to a person. */
export const NOT_APPROVED_REASON =
	"pi-guru: no one is here to review this change, and the judge did not approve it. Run pi interactively to decide at the gate.";

/** A change call normalized for the pipeline. `other` covers unknown/custom change tools. */
export interface NormalizedCall {
	toolName: string;
	kind: "bash" | "write" | "edit" | "other";
	/** Raw command, for bash — also the hard-deny subject. */
	command?: string;
	/** Extracted command words, for bash session-allow matching. */
	words?: CommandWords;
	/** Target path, for write/edit — the hard-deny subject and allow key. */
	filePath?: string;
	/** Files a browser tool names, as written and resolved — hard-deny subjects. */
	filePaths?: string[];
	/**
	 * The full text being written, for write/edit — the write body, or an edit's joined new text.
	 * Consumed by the deterministic assessor for content and secret facts; unlike
	 * `detail` it is never clipped, so a secret past the preview limit is still scanned.
	 */
	content?: string;
	/** For an edit: what is replaced by what. */
	edits?: readonly { oldText: string; newText: string }[];
	/** The raw tool input, for an `other` call — read by the browser stage. */
	input?: unknown;
	/** The files a browser tool would run as a script, with their text, or without it when unreadable. */
	scriptFiles?: { path: string; code?: string }[];
	/** One-line title for the gate, e.g. "Run this command?" */
	title: string;
	/** A short record of the call for session entries and handoffs: redacted, saying what it leaves out. */
	detail: string;
	/** The whole call, raw, for the judge, Explain and the gate. See `wholeCall`. */
	full?: string;
	/** The code a command runs, as text for the person at the gate. */
	runs?: string;
}

/** A session entry recorded so decisions sit in scrollback (nothing enters model context). */
export type EntryKind = "hard-deny" | "decision" | "handoff" | "auto-approve" | "standdown";

/**
 * A declared or detected sandbox. When `active`, a launcher has confined this run at
 * the OS level, so pi-guru stands aside — skips the gate and judge, writes no stop handoff — but
 * keeps its deterministic hard denies. `signal` names what fired (`PI_GURU_SANDBOXED=1` or a
 * Linux-container heuristic) for the standdown entry and `/gate`.
 */
export interface SandboxSignal {
	active: boolean;
	signal: string;
}

/**
 * The judge stage, injected by the extension. Runs only when judge mode is advise
 * or auto; it owns the model call, the threshold decision, the session counters and the
 * circuit breaker, and returns either an auto-approval (with the verdict line to record) or a
 * gate instruction carrying the header the gate/handoff should show (a verdict badge or a
 * "judge unavailable" note). The judge never allows on failure, so a failure yields a gate.
 */
export type JudgeStage = (call: NormalizedCall) => Promise<JudgeStageResult>;

export type JudgeStageResult =
	| { kind: "auto-approve"; verdictLine: string }
	| { kind: "gate"; header: string };

/**
 * The trusted-site stage: decides whether a change call may reach the network hosts it
 * names. It runs before the judge and does not replace it — allowing a host clears only *where* the
 * call reaches; the call still flows on to the judge and gate for *what* it sends. Injected by the
 * extension (which owns extraction, the trust store, the prompt, and config persistence).
 */
export type SiteStage = (call: NormalizedCall) => Promise<SiteStageResult>;
export type SiteStageResult = { kind: "proceed" } | { kind: "block"; reason: string };

/**
 * The malicious-site blocklist check. It runs right after the hard denies — before the
 * browser stage, the trusted-site stage, gate-off and reconsider — and also while sandboxed, so a
 * listed destination is refused before anyone is asked to trust it.
 */
export type BlocklistCheck = (call: NormalizedCall) => Promise<SiteStageResult>;

export interface EntryData {
	toolName: string;
	detail: string;
	outcome: string;
	reason?: string;
	handoffPath?: string;
	timestamp: number;
}

/** The block result pi expects from a `tool_call` handler; `undefined` means allow. */
export interface BlockResult {
	block: true;
	/** The text pi returns to the agent: the blocked headline, the cause, and the next step. */
	reason: string;
	/** The bare cause, as recorded in scrollback. */
	cause: string;
	terminate?: boolean;
}

function block(cause: string, next: BlockedNext = "ask"): BlockResult {
	return { block: true, reason: blockedReason(cause, next), cause };
}

export interface PipelineDeps {
	rules: CompiledRule[];
	/** Compiled from config; kept for reference (rules above are already compiled). */
	extraRuleSources?: HardDenyRule[];
	allows: SessionAllows;
	cwd: string;
	/** The folders and files pi-guru protects; worked out from the process when absent. */
	protect?: ProtectContext;
	/** The call as read once for every check, with the scripts it runs. */
	reading?: ShellReading;
	/** pi-guru's own checks put this call at high, so no session allow covers it. */
	flooredHigh?: boolean;
	/**
	 * Why only the person can approve this call: it would start a pi without pi-guru, or change what
	 * pi-guru does. With asking off it is blocked, because the agent must not confirm that itself .
	 */
	needsPerson?: string;
	/** More reasons for a hard deny: what a running command would do with what this call writes. */
	denials?: readonly string[];
	/** Why this call must wait for a background command, and the text the agent gets. */
	waitsFor?: { cause: string; text: string };
	/** Why this call must wait for the next message, when a sibling call writes a file it runs. */
	sameMessage?: string;
	hasUI: boolean;
	/** What to say when a change is stopped because no one is there; {@link NO_UI_REASON} when absent. */
	noPersonReason?: string;
	/** A declared/detected sandbox; when active, pi-guru stands aside. */
	sandbox?: SandboxSignal;
	/** The malicious-site blocklist: a hit is a hard deny, ahead of every later stage. */
	blocklist?: BlocklistCheck;
	/**
	 * The browser stage. For a browser tool it replaces the trusted-site stage: `allow`
	 * ends the pipeline (free navigation, page reads, writes on trusted hosts), `continue` goes on to
	 * the judge and gate, `block` refuses. `not-browser` falls through to the site stage.
	 */
	browser?: (call: NormalizedCall) => Promise<BrowserStageResult>;
	/**
	 * Skip the session-allow shortcut for this call: set when the session is tainted by
	 * browsing and the call names a network host, so a remembered command still reaches the judge.
	 */
	skipSessionAllow?: boolean;
	/** The files a bash call runs, as `path:hash`: an approval covers them only as they were. */
	runsFiles?: readonly string[];
	/**
	 * The trusted-site stage. When present it runs after hard-deny and the blocklist seam
	 * and before the gate-off shortcut — so an always-deny site holds even when the session gate level
	 * is `off`, and the judge still runs on an allowed host. Absent in tests that don't exercise it.
	 */
	siteStage?: SiteStage;
	/**
	 * The call only makes other tool calls with fixed arguments, each of which comes through this
	 * pipeline itself: once the host checks pass there is nothing left to judge here.
	 */
	checkedInside?: boolean;
	/** The judge stage; absent when judge mode is off (or advise with no UI — see the entry). */
	judge?: JudgeStage;
	/**
	 * The session gate level is `off`: skip the judge and the gate for change calls and
	 * approve them, recording a `pi-guru:decision` entry with outcome `auto-approved (gate off)`.
	 * Hard denies still run (they precede this). Absent/false at every other level.
	 */
	gateOff?: boolean;
	/**
	 * Reconsider: under `gateOff`, rate the call and send one at or above
	 * `reconsiderLevel` back to the agent with the judge's feedback until it re-issues it with a
	 * reason. Runs after hard deny, the blocklist and the site stage. Absent at every other level.
	 */
	reconsider?: (call: NormalizedCall) => Promise<ReconsiderResult>;
	gate: (req: GateRequest) => Promise<GateResult>;
	/**
	 * Show the person a hard deny with every reason for it. "approve" only when they typed the code it
	 * shows. Without it, or with no person there, a hard deny is final.
	 */
	insist?: (req: GateRequest, reasons: readonly string[]) => Promise<GateResult>;
	/**
	 * Apply a new session gate level chosen at the gate's second menu and return the
	 * deps to re-evaluate the pending call under it — so the re-evaluation runs through the same
	 * pipeline. Returns `null` when the change did not take effect (e.g. an auto level with no
	 * model), so the call re-runs with the current deps and the gate is presented again. Injected
	 * by the extension, which owns the session level; absent in unit tests that never change it.
	 */
	applyGateLevel?: (level: GateLevel) => PipelineDeps | null;
	/** The change to pi, its settings or its extensions this call makes, when it makes one. */
	changesPi?: string;
	/** Returns where the note was written, or undefined when it could not safely be. */
	writeHandoff: (details: HandoffDetails) => string | undefined;
	appendEntry: (kind: EntryKind, data: EntryData) => void;
}

/** Run the pipeline for one change call. Returns a block result, or undefined to allow. */
export async function runPipeline(
	call: NormalizedCall,
	deps: PipelineDeps,
): Promise<BlockResult | undefined> {
	const now = Date.now();
	/** Refuse this one call. With no person present the note of it is left on disk as well. */
	const refuse = (outcome: string, reason: string): BlockResult => {
		const attempted = redactSecrets(call.detail);
		const handoffPath = deps.hasUI
			? undefined
			: deps.writeHandoff({ toolName: call.toolName, attempted, reason });
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: deps.hasUI ? call.detail : attempted,
			outcome,
			reason,
			handoffPath,
			timestamp: now,
		});
		return block(reason);
	};

	// Hard deny — deterministic tripwire on the parsed commands and resolved paths.
	// Computed up front so the sandbox and normal branches share it.
	const protect = deps.protect ?? defaultProtect(deps.cwd);
	const denials = [
		...(call.kind === "bash"
			? hardDenials(call.command ?? "", deps.rules, protect, deps.reading)
			: [
					call.filePath
						? hardDenyPath(call.filePath, deps.rules, protect, call.content, { edits: call.edits })
						: undefined,
					...(call.filePaths ?? []).map((p) => hardDenyPath(p, deps.rules, protect, "", { unseen: true })),
				].filter((reason) => reason !== undefined)),
		...(deps.denials ?? []),
	];
	const [denied] = denials;

	// 0. Sandbox declared. A launcher confined this run at the OS level, so pi-guru
	//    stands aside: skip the gate and the judge, write no stop handoff. Hard denies still
	//    apply — the OS sandbox is not a licence for the few deterministic tripwires — but they
	//    block only the single call (no terminate). One standdown entry names the signal; the
	//    extension records it once per session.
	if (deps.sandbox?.active) {
		if (denied) {
			const reason = `pi-guru hard deny: ${denied}`;
			deps.appendEntry("hard-deny", {
				toolName: call.toolName,
				detail: redactSecrets(call.detail),
				outcome: "hard-denied",
				reason,
				timestamp: now,
			});
			return block(reason);
		}
		// The blocklist is a hard deny too, so it holds while sandboxed.
		if (deps.blocklist) {
			const b = await deps.blocklist(call);
			if (b.kind === "block") {
				deps.appendEntry("hard-deny", {
					toolName: call.toolName,
					detail: redactSecrets(call.detail),
					outcome: "denied (blocklist)",
					reason: b.reason,
					timestamp: now,
				});
				return block(b.reason);
			}
		}
		// A sandbox is no person, and these need one.
		if (deps.changesPi) {
			const reason = `pi-guru: only a person can approve this: it ${deps.changesPi}`;
			deps.appendEntry("hard-deny", {
				toolName: call.toolName,
				detail: redactSecrets(call.detail),
				outcome: "denied (needs the person)",
				reason,
				timestamp: now,
			});
			return block(reason);
		}
		deps.appendEntry("standdown", {
			toolName: call.toolName,
			detail: `pi-guru is standing aside: a sandbox launcher declared OS confinement. The gate and judge are off for this run; hard denies still apply.`,
			outcome: "sandboxed",
			reason: `sandbox declared (${deps.sandbox.signal})`,
			timestamp: now,
		});
		return undefined;
	}

	// 1. Hard deny — overrides session allows, judge, everything. It blocks this single call but
	//    does NOT terminate the turn: a false-positive-prone rule must let the
	//    agent explain and try something else. With no person present (and no sandbox declared)
	//    it still leaves a secret-redacted stop handoff so the stop is never silent.
	let insisted = false;
	let personSaid = "";
	if (denied && deps.hasUI && deps.insist) {
		const answer = await deps.insist(gateRequest(call), denials);
		insisted = answer.decision === "approve";
		if (insisted)
			deps.appendEntry("decision", {
				toolName: call.toolName,
				detail: call.detail,
				outcome: "run anyway (the person typed the code)",
				reason: `pi-guru hard deny, overridden: ${denials.join("; ")}`,
				timestamp: now,
			});
		else if (answer.decision === "deny" && answer.reason !== DEFAULT_DENY_REASON)
			personSaid = ` (the person said: ${answer.reason.replace(/^pi-guru: /, "")})`;
	}
	if (denied && !insisted) {
		const reason = `pi-guru hard deny: ${denied}${personSaid}`;
		const attempted = redactSecrets(call.detail);
		const handoffPath = deps.hasUI
			? undefined
			: deps.writeHandoff({ toolName: call.toolName, attempted, reason });
		deps.appendEntry("hard-deny", {
			toolName: call.toolName,
			detail: deps.hasUI ? call.detail : attempted,
			outcome: "hard-denied",
			reason,
			handoffPath,
			timestamp: now,
		});
		return block(reason);
	}

	// 1.1. A file this call runs is written by another call in the same message: nothing has
	//      been able to read it yet, so the agent sends the call again in its next message.
	if (deps.sameMessage) {
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: call.detail,
			outcome: "sent back (written and run in one message)",
			reason: deps.sameMessage,
			timestamp: now,
		});
		return { block: true, reason: nextMessageText(deps.sameMessage), cause: deps.sameMessage };
	}

	if (deps.waitsFor) {
		const { cause, text } = deps.waitsFor;
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: call.detail,
			outcome: "sent back (a background command may change what it runs)",
			reason: cause,
			timestamp: now,
		});
		return { block: true, reason: text, cause };
	}

	// 1.2. Blocklist — a hit is a hard deny. Runs before the browser and trusted-site
	//      stages, gate-off and reconsider, so stop asking, trusted entries and `off` never loosen it.
	if (deps.blocklist) {
		const b = await deps.blocklist(call);
		if (b.kind === "block") {
			return refuse("denied (blocklist)", b.reason);
		}
	}

	// 1.25. Browser stage — for a browser tool it takes the place of the site stage.
	let siteSettled = false;
	if (deps.browser) {
		const b = await deps.browser(call);
		if (b.kind === "block") {
			return refuse("denied (browser)", b.reason);
		}
		if (b.kind === "allow") return undefined;
		if (b.kind === "continue") siteSettled = true;
	}

	// 1.3. Trusted-site check — before gate-off, the judge, and the gate. It decides only
	//      *where* the call may reach; an allowed host still flows on through the judge and gate for
	//      *what* is sent. Placed before gate-off so an always-deny site blocks even at gate level
	//      `off`, and before session-allow so a remembered command word never bypasses the where-check.
	if (deps.siteStage && !siteSettled) {
		const site = await deps.siteStage(call);
		if (site.kind === "block") {
			return refuse("denied (untrusted site)", site.reason);
		}
	}

	// The person has just decided this very call, knowing what it does. Only where it connects was still open.
	if (insisted) return undefined;

	// 1.4. A codemode script that is only calls checked on their own.
	if (deps.checkedInside) return undefined;

	// 1.5. Gate off — the session gate level is `off`: skip the judge and the gate and
	//      approve this change call. Hard denies above still ran; only they remain at this level. A
	//      `pi-guru:decision` entry with outcome `auto-approved (gate off)` keeps scrollback honest
	//      about what ran.
	if (deps.gateOff && deps.needsPerson) {
		const reason = `pi-guru: only the person can approve this, and asking is off: it ${deps.needsPerson}. They can run it themselves, or turn asking back on with /gate level ask`;
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: call.detail,
			outcome: "denied (needs the person)",
			reason,
			timestamp: now,
		});
		return block(reason);
	}
	if (deps.gateOff) {
		let passNote: string | undefined;
		if (deps.reconsider) {
			const r = await deps.reconsider(call);
			for (const rec of r.records) {
				deps.appendEntry("decision", {
					toolName: call.toolName,
					detail: call.detail,
					outcome: rec.outcome,
					reason: rec.reason,
					timestamp: now,
				});
			}
			if (r.action === "block") {
				const reason = r.agentText ?? blockedReason("pi-guru: sent back to the agent", "ask");
				return { block: true, reason, cause: r.records.at(-1)?.reason ?? reason };
			}
			if (r.action === "allow") return undefined;
			passNote = r.passNote;
		}
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: call.detail,
			outcome: "auto-approved (gate off)",
			...(passNote ? { reason: passNote } : {}),
			timestamp: now,
		});
		return undefined;
	}

	// 2. Session allow — a remembered approval passes without asking, and says so in scrollback. It never
	//    outranks a high floor.
	if (
		!deps.flooredHigh &&
		!deps.skipSessionAllow &&
		matchesAllow(call, deps.allows, protect, deps.runsFiles)
	) {
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: call.detail,
			outcome: "passed (approved for this session)",
			timestamp: now,
		});
		return undefined;
	}

	// 3. Judge — rate the call before the gate. Auto-approval passes silently (recorded in
	//    scrollback); anything else carries a verdict/failure header into the gate or handoff.
	let header: string | undefined;
	if (deps.judge) {
		const verdict = await deps.judge(call);
		if (verdict.kind === "auto-approve") {
			deps.appendEntry("auto-approve", {
				toolName: call.toolName,
				detail: call.detail,
				outcome: "auto-approved",
				reason: verdict.verdictLine,
				timestamp: now,
			});
			return undefined;
		}
		header = verdict.header;
	}

	// 4. No UI, no sandbox declared — an unattended supervised run that cannot proceed: there is
	//    no person to decide at the gate and no launcher-declared confinement to lean on. This is
	//    the one place `terminate: true` survives. Leave a secret-redacted stop handoff
	//    so the stop is never silent; when the judge ran (auto mode) its verdict/failure rides
	//    along so the note says why.
	if (!deps.hasUI) {
		const cause = deps.noPersonReason ?? NO_UI_REASON;
		const reason = header ? `${cause}\n\n${header}` : cause;
		const attempted = redactSecrets(call.detail);
		const handoffPath = deps.writeHandoff({
			toolName: call.toolName,
			attempted,
			reason,
		});
		deps.appendEntry("handoff", {
			toolName: call.toolName,
			detail: attempted,
			outcome: "handoff",
			reason,
			handoffPath,
			timestamp: now,
		});
		return { ...block(reason, "stop"), terminate: true };
	}

	// 5. Gate — ask a person, showing the judge's verdict in the header when present.
	const result = await deps.gate({ ...gateRequest(call), header });
	// The person changed the session gate level from the second menu: apply it and
	// re-evaluate this same call under the new level through the pipeline — an auto level judges it,
	// off approves it. A `null` from `applyGateLevel` (the change did not take effect) re-runs under
	// the current deps, presenting the gate again.
	if (result.decision === "change-level") {
		const nextDeps = deps.applyGateLevel?.(result.level) ?? null;
		// The browser questions were answered a moment ago, about this very call, so they are not asked again.
		const settled = siteSettled ? { browser: async () => ({ kind: "continue" }) as const } : {};
		return runPipeline(call, { ...(nextDeps ?? deps), ...settled });
	}
	if (result.decision === "deny") {
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: call.detail,
			outcome: "denied",
			reason: result.reason,
			timestamp: now,
		});
		return block(result.reason);
	}
	if (result.decision === "approve-session") {
		remember(call, deps.allows, protect, deps.runsFiles);
		deps.appendEntry("decision", {
			toolName: call.toolName,
			detail: call.detail,
			outcome: "approved-session",
			timestamp: now,
		});
		return undefined;
	}
	deps.appendEntry("decision", {
		toolName: call.toolName,
		detail: call.detail,
		outcome: "approved",
		timestamp: now,
	});
	return undefined;
}

const gateRequest = (call: NormalizedCall): GateRequest => ({
	title: call.title,
	detail: (call.full ?? call.detail) + (call.runs ? `\n\n${call.runs}` : ""),
});

function matchesAllow(
	call: NormalizedCall,
	allows: SessionAllows,
	ctx: ProtectContext,
	files?: readonly string[],
): boolean {
	if (call.kind === "bash" && call.command) return allows.matchesBash(call.command, ctx, files);
	if ((call.kind === "write" || call.kind === "edit") && call.filePath)
		return allows.matchesPath(call.filePath, ctx.cwd);
	return false;
}

function remember(
	call: NormalizedCall,
	allows: SessionAllows,
	ctx: ProtectContext,
	files?: readonly string[],
): void {
	if (call.kind === "bash" && call.command) allows.allowBash(call.command, ctx, files);
	else if ((call.kind === "write" || call.kind === "edit") && call.filePath)
		allows.allowPathDir(call.filePath, ctx.cwd);
}
