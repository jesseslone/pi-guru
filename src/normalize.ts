/**
 * Turn a change-call tool input into the `NormalizedCall` the pipeline consumes:
 * the hard-deny subject, the session-allow key, and the text people and the judge read. Kept separate
 * from the pi event wiring so the mapping is unit-testable.
 *
 * Two texts leave here. `full` is the whole call, for the judge, Explain and the gate,
 * each of which bounds it in its own stated way. `detail` is a short record of it for session entries,
 * handoffs and the site prompt: redacted, with hidden characters written out, saying what it leaves out.
 */

import { extractCommandWords } from "./classify.ts";
import type { NormalizedCall } from "./pipeline.ts";
import { type PreviewLimits, previewText } from "./preview.ts";
import { redactSecrets } from "./redact.ts";
import { quoted } from "./shell/powershell.ts";
import { visible, visibleLine } from "./visible.ts";

/** How much of a write, an edit or another tool's input a record keeps. A command is kept whole. */
const RECORD_LIMITS: PreviewLimits = { headLines: 14, tailLines: 6, headChars: 260, tailChars: 120 };
/** Another tool's record keeps a longer start: the site check looks for URLs in it. */
const OTHER_LIMITS: PreviewLimits = { ...RECORD_LIMITS, headChars: 400 };

/** How a command would run, when not in front of the agent (`background/tools.ts`). */
const HOW = {
	background: "Run this command in the background?",
	watch: "Run this command in the background and watch what it prints?",
};

export function normalizeBash(command: string, how?: keyof typeof HOW): NormalizedCall {
	return {
		toolName: how === "watch" ? "monitor" : "bash",
		kind: "bash",
		command,
		words: extractCommandWords(command),
		title: how ? HOW[how] : "Run this command?",
		detail: safe(command),
		full: command,
	};
}

/**
 * pi's own `powershell` tool (Windows, off unless asked for): checked as the command that would run it, so
 * every rule for a command holds, and shown as it was typed.
 */
export function normalizePowerShell(code: string): NormalizedCall {
	return {
		...normalizeBash(powerShellCommand(code)),
		toolName: "powershell",
		detail: safe(code),
		full: code,
	};
}

export const powerShellCommand = (code: string): string => `pwsh -Command ${quoted(code)}`;

/** The command a tool call runs, for the tools that run one. */
export function commandOf(tool: string, input: unknown): string | undefined {
	const command = (input as { command?: unknown } | undefined)?.command;
	if (typeof command !== "string") return undefined;
	return tool === "bash" || tool === "monitor"
		? command
		: tool === "powershell"
			? powerShellCommand(command)
			: undefined;
}

export function normalizeWrite(path: string, content: string): NormalizedCall {
	return {
		toolName: "write",
		kind: "write",
		filePath: path,
		// Full, unclipped content for the assessor's content/secret scan.
		content,
		title: "Write this file?",
		...texts(`${visibleLine(path)}\n\n`, content),
	};
}

export function normalizeEdit(path: string, edits: { oldText: string; newText: string }[]): NormalizedCall {
	const shown = edits.map((e, i) => {
		const heading = edits.length > 1 ? `Edit ${i + 1} of ${edits.length}\n` : "";
		return `${heading}${marked("- ", e.oldText)}\n${marked("+ ", e.newText)}`;
	});
	return {
		toolName: "edit",
		kind: "edit",
		filePath: path,
		// The assessor scans the text being introduced — the new side of every edit.
		content: edits.map((e) => e.newText).join("\n"),
		edits,
		title: "Edit this file?",
		...texts(`${visibleLine(path)}\n\n`, shown.join("\n\n")),
	};
}

/** Any tool not known to be read-only and not bash/write/edit — always gated, never allow-matched. */
export function normalizeOther(toolName: string, input: unknown): NormalizedCall {
	return {
		toolName,
		kind: "other",
		input,
		title: "Allow this tool to run?",
		...texts(`${visibleLine(toolName)}: `, safeJson(input), OTHER_LIMITS),
	};
}

/** The call with more of what it does: a script it names, in the whole text and in the record alike. */
export function withMore(call: NormalizedCall, heading: string, body: string): NormalizedCall {
	const more = texts(`\n\n${heading}\n`, body);
	return { ...call, full: wholeCall(call) + more.full, detail: call.detail + more.detail };
}

/** The whole call as text. A call built without `full` (a test, a bench record) has only its detail. */
export function wholeCall(call: NormalizedCall): string {
	return call.full ?? call.detail;
}

/** The whole text, and the record of it. Redaction comes before the cut, so no half secret is kept. */
function texts(heading: string, body: string, limits = RECORD_LIMITS): { full: string; detail: string } {
	return {
		full: heading + body,
		detail: safe(heading) + previewText(safe(body), limits).text,
	};
}

function safe(text: string): string {
	return visible(redactSecrets(text));
}

/** Every line of one side of an edit, marked, so a line of the text cannot pass for the other side. */
function marked(mark: string, text: string): string {
	return visible(text)
		.split("\n")
		.map((line) => mark + line)
		.join("\n");
}

function safeJson(input: unknown): string {
	try {
		return JSON.stringify(input) ?? String(input);
	} catch {
		return String(input);
	}
}
