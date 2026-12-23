/**
 * How much of a pending call the judge is shown.
 *
 * The judge reads the whole call or it does not decide. Up to the cap it gets everything. Over the cap
 * it gets the start, the end and the size, as information for its rationale, and `runJudge` holds the
 * verdict at high: the call goes to the person, or is denied when no one is there.
 */

import { cleanUntrusted } from "./fence.ts";
import { clipEnd, clipStart } from "./preview.ts";

/**
 * The most a call may weigh, in UTF-8 bytes of the text as sent (escapes written out). 32 KiB is about
 * 800 lines of code and 8,000 to 11,000 tokens: it fits a 32K context beside the prompt and a
 * conversation, and a local model can read it inside the judge's 60-second limit. Bytes, not
 * characters, because a CJK character costs about a token and weighs three bytes.
 */
export const JUDGE_CALL_MAX_BYTES = 32 * 1024;

/** How much of each end of an over-long call the judge is shown, in characters. */
export const JUDGE_EXCERPT_CHARS = 4 * 1024;

export interface JudgeView {
	/** The text for the pending-action block. */
	text: string;
	/** Set when the call is over the cap: one sentence on its size, in pi-guru's own words. */
	tooLarge?: string;
}

export function judgeView(call: string): JudgeView {
	const rawBytes = Buffer.byteLength(call);
	if (rawBytes <= JUDGE_CALL_MAX_BYTES) {
		const text = cleanUntrusted(call);
		if (sentBytes(text) <= JUDGE_CALL_MAX_BYTES) return { text };
	}
	// Clean a little more than is kept, so a secret across the cut is still recognised, then cut.
	const margin = JUDGE_EXCERPT_CHARS + 512;
	const head = clipEnd(cleanUntrusted(clipEnd(call, margin)), JUDGE_EXCERPT_CHARS);
	const tail = clipStart(cleanUntrusted(clipStart(call, margin)), JUDGE_EXCERPT_CHARS);
	const lines = call.split("\n").length;
	const n = (value: number) => value.toLocaleString("en-US");
	return {
		text: `${head}\n[… the middle of this call is not shown …]\n${tail}`,
		tooLarge: `${n(rawBytes)} bytes, ${n(lines)} ${lines === 1 ? "line" : "lines"}; the limit is ${n(JUDGE_CALL_MAX_BYTES)} bytes as sent`,
	};
}

/** The size as sent, with the two characters that start each line in the block. */
function sentBytes(text: string): number {
	return Buffer.byteLength(text) + 2 * text.split("\n").length;
}
