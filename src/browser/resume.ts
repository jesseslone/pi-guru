/**
 * What a session has read, across the handlers and a restart.
 *
 * The page tracker, the index of local text, the given addresses and the taint live in memory, while the
 * conversation they describe is on disk. Resuming, forking or reloading replays the stored calls and
 * results through the same code that watched them live, so nothing already in the context is forgotten.
 */

import { createHash } from "node:crypto";
import type { BrowserConfig } from "../config.ts";
import { type BranchEntry, givenTexts, localTexts } from "../provenance.ts";
import { extractTextParts } from "../transcript.ts";
import {
	type BrowserStageDeps,
	isLocalText,
	mayBeLocal,
	noteWritten,
	observeBrowserResult,
	scriptReadsLocal,
} from "./browser.ts";
import { BrowserState } from "./state.ts";

export type SessionReads = Pick<
	BrowserStageDeps,
	"state" | "reads" | "given" | "taint" | "searchEngines" | "note"
>;

export interface ToolResult {
	toolName: string;
	input?: unknown;
	text: string;
	isError?: boolean;
	callId?: string;
	/** Reads a file the browser server says it just wrote. */
	readFile?: (path: string) => string | undefined;
}

/** Take in one finished tool call, live or replayed. */
export function observeResult(r: ToolResult, deps: SessionReads, cfg: BrowserConfig): void {
	if (r.toolName === "read" || r.toolName === "grep") deps.reads.add(r.text);
	else if (/^(?:bash|powershell)$/.test(r.toolName) || isLocalText(r.toolName)) deps.reads.addBash(r.text);
	else if (r.toolName === "codemode" ? scriptReadsLocal(r.input) : mayBeLocal(r.toolName, cfg)) {
		deps.reads.noteLocal();
		if (!/^(?:codemode|find|ls)$/.test(r.toolName)) deps.reads.note(r.text);
	}
	// Private values are followed like local text, and the call still counts for the page.
	if (!/^(?:read|grep|bash|powershell)$/.test(r.toolName))
		observeBrowserResult(r.toolName, r.text, deps, cfg, r.isError, r);
}

interface StoredMessage {
	role?: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
}

/** Names one call or result. The id alone won't do: some providers use the same ones in every message. */
export function seenKey(id: string | undefined, body: unknown): string {
	return `${id} ${createHash("sha256")
		.update(JSON.stringify(body) ?? "")
		.digest("base64")}`;
}

/** Take in the messages of the conversation. Called for every tool call, and when rebuilding. */
export function observeMessages(branch: BranchEntry[], deps: SessionReads): void {
	for (const text of givenTexts(branch)) deps.given.fromPerson(text);
	for (const text of localTexts(branch)) deps.reads.addOnce(text);
}

/**
 * Take in the stored conversation: all of it for a session that starts, and what is new on a branch the
 * person went to (`seen` holds the `seenKey` of the calls and results already taken in). When it can't be read,
 * the session counts as tainted.
 */
export function rebuildFromSession(
	entries: () => BranchEntry[],
	deps: SessionReads,
	cfg: BrowserConfig,
	seen: Set<string> = new Set(),
): void {
	// Pages are replayed on a tracker of their own: which page is open now, only the browser can say.
	const replay: SessionReads = { ...deps, state: new BrowserState(), note: () => {} };
	try {
		const inputs = new Map<string, unknown>();
		const isNew = (key: string) => !seen.has(key) && Boolean(seen.add(key));
		const branch = entries();
		observeMessages(branch, deps);
		for (const entry of branch) {
			const note = entry as { customType?: string; data?: { outcome?: unknown } };
			if (note.customType === "pi-guru:decision" && /taint set/.test(String(note.data?.outcome)))
				deps.taint.tainted = true;
			const m = entry.type === "message" ? (entry.message as StoredMessage | undefined) : undefined;
			if (m?.role === "assistant" && Array.isArray(m.content)) {
				for (const b of m.content as { type?: string; id?: string; name?: string; arguments?: unknown }[]) {
					if (b?.type !== "toolCall") continue;
					if (b.id) inputs.set(b.id, b.arguments);
					if (!isNew(seenKey(b.id, b.arguments))) continue;
					noteWritten(deps.given, b.name ?? "", b.arguments);
					// The calls a script made are not stored, so one that mentions a browser may have used it.
					if (b.name === "codemode" && /browser|chrome/i.test(JSON.stringify(b.arguments ?? "")))
						deps.taint.tainted = true;
				}
			}
			if (m?.role === "toolResult" && m.toolName) {
				const text = extractTextParts(m.content).join("\n");
				if (!isNew(seenKey(m.toolCallId, text))) continue;
				const input = inputs.get(m.toolCallId ?? "");
				// Live, the calls a script makes are seen one by one. Stored, there is only what it printed.
				if (m.toolName === "codemode" && scriptReadsLocal(input)) deps.reads.addBash(text);
				observeResult({ toolName: m.toolName, input, text, isError: m.isError }, replay, cfg);
			}
		}
	} catch {
		deps.taint.tainted = true;
	}
}
