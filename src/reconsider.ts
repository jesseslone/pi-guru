/**
 * Reconsider: with the session gate level at `off` ("Stop asking"), pi-guru no longer
 * asks the person, but a call the judge rates at or above `reconsiderLevel` goes back to the agent
 * once with the judge's rating and rationale. The agent confirms by writing a reason and
 * re-issuing the identical call within the next two assistant turns; anything else drops it.
 *
 * Pure: the caller supplies the current assistant turn number and the assistant text written
 * since the block, so the whole flow is unit-testable.
 */

import { BLOCKED_HEADLINE } from "./denial.ts";
import { type AppliedFloor, type RiskLevel, type Verdict, verdictBadge } from "./judge.ts";
import { extractTextParts } from "./transcript.ts";

/** Stable JSON: object keys sorted, strings trimmed. */
function stable(v: unknown): unknown {
	if (typeof v === "string") return v.trim();
	if (Array.isArray(v)) return v.map(stable);
	if (v && typeof v === "object") {
		const out: Record<string, unknown> = {};
		for (const k of Object.keys(v).sort()) out[k] = stable((v as Record<string, unknown>)[k]);
		return out;
	}
	return v;
}

/**
 * The identity of a tool call: its tool name plus normalized arguments (keys sorted, string
 * values trimmed at the ends). Inner whitespace stays significant, because it can change what a
 * shell command does. `files` holds the path and content hash of each file the call would run, and the page a browser call is about, so a
 * re-issue after one of them changed is a different call and is judged fresh.
 */
export function callFingerprint(toolName: string, input: unknown, files: readonly string[] = []): string {
	return JSON.stringify([toolName, stable(input), ...(files.length ? [files] : [])]);
}

/** At or above which judge rating a gate-off call goes back to the agent (`off` disables it). */
export type ReconsiderLevel = "high" | "medium" | "off";

export const DEFAULT_RECONSIDER_LEVEL: ReconsiderLevel = "high";

export function isReconsiderLevel(v: unknown): v is ReconsiderLevel {
	return v === "high" || v === "medium" || v === "off";
}

/** The fixed instruction the agent receives with the judge's feedback. */
export const RECONSIDER_INSTRUCTION =
	"To run it anyway, state in one line why it is still needed and re-issue the identical call. To drop it, do not re-issue it.";

/** How many assistant turns after the block an identical re-issue still counts as a yes. */
export const RECONSIDER_WINDOW = 2;

/** A call sent back to the agent, waiting for a re-issue or expiry. */
interface Pending {
	/** The assistant turn (1-based count of assistant messages) the block happened in. */
	turn: number;
	verdict: Verdict;
	/** A reasonless re-issue was already blocked once. */
	nagged: boolean;
}

/** One scrollback record the caller appends as a `pi-guru:decision` entry. */
export interface ReconsiderRecord {
	outcome: string;
	reason: string;
}

/** Pending calls, keyed by fingerprint. One per session, in memory. */
export class ReconsiderStore {
	readonly pending = new Map<string, Pending>();

	/** Drop every entry whose window has passed by `turn`, returning an `expired` record for each. */
	expire(turn: number): ReconsiderRecord[] {
		const out: ReconsiderRecord[] = [];
		for (const [fp, p] of this.pending) {
			if (turn > p.turn + RECONSIDER_WINDOW) {
				this.pending.delete(fp);
				out.push({ outcome: "reconsider: expired (not re-issued)", reason: verdictBadge(p.verdict) });
			}
		}
		return out;
	}
}

export interface ReconsiderInput {
	fingerprint: string;
	/** The current assistant turn: how many assistant messages the session branch holds now. */
	turn: number;
	/** The text before the tool call in the current assistant message (the re-issuing one). */
	currentText: string;
	/** Rate the call; `undefined` when the judge is unavailable. */
	judge: () => Promise<Verdict | undefined>;
	/** The deterministic floor, which stands in for the verdict when the judge is unavailable. */
	floor?: AppliedFloor;
	level: ReconsiderLevel;
}

export interface ReconsiderResult {
	/** `pass`: today's gate-off approval applies. `allow`: confirmed, already recorded. `block`: refused. */
	action: "pass" | "allow" | "block";
	/** The text returned to the agent when blocked. */
	agentText?: string;
	records: ReconsiderRecord[];
	/** On a pass after judging: the rating (or that the judge was unavailable), for the approval entry. */
	passNote?: string;
}

const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

function atOrAbove(risk: RiskLevel, level: Exclude<ReconsiderLevel, "off">): boolean {
	return RISK_RANK[risk] >= RISK_RANK[level];
}

function sentBack(verdict: Verdict): string {
	return `${BLOCKED_HEADLINE}\nReason: with asking off, pi-guru rated this call ${verdictBadge(verdict)}\n${RECONSIDER_INSTRUCTION}`;
}

/** What pi-guru's own checks say about a call the judge could not rate; undefined when nothing. */
function floorVerdict(floor: AppliedFloor | undefined): Verdict | undefined {
	if (!floor) return undefined;
	return { risk: floor.floor, rationale: `judge unavailable; pi-guru's own check: ${floor.reason}` };
}

/** Decide one gate-off change call. Mutates `store`. */
export async function runReconsider(
	input: ReconsiderInput,
	store: ReconsiderStore,
): Promise<ReconsiderResult> {
	if (input.level === "off") return { action: "pass", records: [] };
	const records = store.expire(input.turn);

	let pending = store.pending.get(input.fingerprint);
	if (pending && input.turn < pending.turn) {
		// The person went back in the session tree: this branch never saw it sent back, so start over.
		store.pending.delete(input.fingerprint);
		pending = undefined;
	}
	if (pending) {
		// Same assistant message (a sibling call): not a re-issue; no reason can follow the block yet.
		if (input.turn <= pending.turn) {
			return { action: "block", agentText: sentBack(pending.verdict), records };
		}
		const reason = statedReason(input.currentText);
		if (reason) {
			store.pending.delete(input.fingerprint);
			records.push({
				outcome: "reconsider: confirmed by the agent",
				reason: `${verdictBadge(pending.verdict)} · agent: ${reason}`,
			});
			return { action: "allow", records };
		}
		if (!pending.nagged) {
			pending.nagged = true;
			records.push({
				outcome: "reconsider: re-issued without a reason",
				reason: verdictBadge(pending.verdict),
			});
			return { action: "block", agentText: sentBack(pending.verdict), records };
		}
		store.pending.delete(input.fingerprint);
		records.push({ outcome: "reconsider: dropped (no reason given)", reason: verdictBadge(pending.verdict) });
		return {
			action: "block",
			agentText: `${BLOCKED_HEADLINE}\nReason: pi-guru dropped this call: it was re-issued twice without a stated reason after the judge rated it ${verdictBadge(pending.verdict)}\nThe tool call did not run. Tell the person what was dropped.`,
			records,
		};
	}

	const verdict = (await input.judge().catch(() => undefined)) ?? floorVerdict(input.floor);
	if (!verdict) return { action: "pass", records, passNote: "judge unavailable; not reconsidered" };
	if (!atOrAbove(verdict.risk, input.level))
		return { action: "pass", records, passNote: verdictBadge(verdict) };
	store.pending.set(input.fingerprint, { turn: input.turn, verdict, nagged: false });
	records.push({ outcome: "reconsider: sent back to the agent", reason: verdictBadge(verdict) });
	return { action: "block", agentText: sentBack(verdict), records };
}

/** Longest stated reason kept for scrollback. */
const MAX_REASON = 240;

/**
 * The agent's stated reason, or `undefined` when its text gives none: at least two words, one of
 * them with a letter. Whitespace is collapsed to one line and the result clipped for scrollback.
 */
export function statedReason(text: string): string | undefined {
	const line = text.replace(/\s+/g, " ").trim();
	if (!/[A-Za-z]/.test(line) || line.split(" ").length < 2) return undefined;
	return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line;
}

/** The subset of a session entry read for turns and reasons. */
interface EntryLike {
	type: string;
	message?: { role?: string; content?: unknown };
}

/** The text blocks that come before the first tool call in one message's content. */
function textBeforeToolCall(content: unknown): string {
	if (!Array.isArray(content)) return extractTextParts(content).join("\n").trim();
	const before: unknown[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && (part as { type?: string }).type === "toolCall") break;
		before.push(part);
	}
	return extractTextParts(before).join("\n").trim();
}

/**
 * Where the conversation stands for reconsider: `turn` is the number of assistant messages on the
 * branch (pi has written the current tool-calling message before `tool_call` fires), and
 * `currentText` is the text before the tool call in the latest assistant message — the only text
 * that can count as the agent's reason for a re-issue.
 */
export function assistantProgress(entries: EntryLike[]): { turn: number; currentText: string } {
	let turn = 0;
	let currentText = "";
	for (const e of entries) {
		if (e.type !== "message" || e.message?.role !== "assistant") continue;
		turn++;
		currentText = textBeforeToolCall(e.message.content);
	}
	return { turn, currentText };
}
