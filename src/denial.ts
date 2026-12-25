/**
 * The text an agent sees when pi-guru blocks a tool call. pi turns a
 * `tool_call` block into an error tool result; this text makes the block unmistakable even to a
 * model that skims it as output: a fixed headline, the cause, then what the agent can do.
 */

export const BLOCKED_HEADLINE = "BLOCKED by pi-guru — not executed.";

/** What the agent is told when the person denies without saying why. */
export const DEFAULT_DENY_REASON = "pi-guru: denied at the gate";

/** What the agent should do next: ask the person present, or stop (no one is present). */
export type BlockedNext = "ask" | "stop";

const NEXT_STEP: Record<BlockedNext, string> = {
	ask: "The tool call did not run and produced no output. Do not report it as having run. Tell the person what was blocked and ask the person how to proceed; do not try to work around the block.",
	stop: "The tool call did not run and produced no output. Do not report it as having run. Stop and leave this change for the person to review.",
};

export function blockedReason(cause: string, next: BlockedNext): string {
	return `${BLOCKED_HEADLINE}\nReason: ${cause}\n${NEXT_STEP[next]}`;
}

/** The fail-safe block when pi-guru itself throws while judging a call. */
export function internalErrorBlock(err: unknown): { block: true; reason: string } {
	const message = err instanceof Error ? err.message : String(err);
	return {
		block: true,
		reason: blockedReason(`pi-guru: blocked for safety after an internal error (${message})`, "ask"),
	};
}
