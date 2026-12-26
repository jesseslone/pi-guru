/**
 * Who wrote what in a session: the person, the process that launched it, or neither.
 *
 * pi stores every message sent to the agent with the role `user` and nothing else. That role also covers
 * `@file` contents, skill bodies, expanded prompt templates, text an extension or an RPC client sent,
 * and the prompt a parent agent gave a `pi -p` child. Only pi's `input` event tells them apart: it
 * carries the raw text, before skills and templates are expanded, and its source. The extension records
 * each one (`typedRecord`) as a session entry, so the answer survives a resume. A message with no
 * matching record is treated as not typed by the person.
 *
 * With no person present the same event gives the assignment (`assignment.ts`), kept as a record of its
 * own. A message with no record, such as one another extension sent, is not part of it.
 */

import type { Assignment, SentWith } from "./assignment.ts";
import { JOB_MESSAGE, STOPPED_MESSAGE, WAKEUP_MESSAGE } from "./background/messages.ts";
import { type PreviewLimits, previewText } from "./preview.ts";
import { redactSecrets } from "./redact.ts";
import { extractTextParts, extractToolCallLines, type SessionEntryLike } from "./transcript.ts";

/** The session entry that records one typed message. It never enters the agent's context. */
export const TYPED_ENTRY = "pi-guru:typed";

/** The session entry that records the assignment of an unattended run ({@link Assignment}). */
export const TASK_ENTRY = "pi-guru:task";

export interface TypedRecord {
	/** What was typed, redacted, without attached file or skill text. */
	text: string;
}

/** A session entry as read here: a message, or one of the extension's own records. */
export interface BranchEntry extends SessionEntryLike {
	customType?: string;
	data?: unknown;
	/** Of a `custom_message`: a message an extension put in the conversation. */
	content?: unknown;
	message?: SessionEntryLike["message"] & {
		toolName?: string;
		isError?: boolean;
		/** Set on a `!command` the person ran. */
		command?: string;
		output?: string;
		excludeFromContext?: boolean;
	};
}

/** The most of the person's words the judge is sent: per message, and in all (newest kept). */
export const PERSON_MESSAGE_MAX_CHARS = 4_000;
export const PERSON_TOTAL_MAX_CHARS = 16_000;
/** The most tool output the judge is sent: per result, and in all (newest kept). About 4,000 tokens. */
export const TOOL_RESULT_MAX_CHARS = 4_000;
export const TOOL_OUTPUT_MAX_CHARS = 12_000;

/** Both ends of a text over `max` characters, about two thirds of it from the start. */
const ends = (max: number): PreviewLimits => ({
	headLines: Number.MAX_SAFE_INTEGER,
	tailLines: Number.MAX_SAFE_INTEGER,
	headChars: Math.ceil((max * 2) / 3),
	tailChars: Math.floor(max / 3),
});

/**
 * The record for one `input` event, or undefined when the person did not type it. `rpc` is left out: an
 * editor plugin and a parent agent look the same there.
 */
export function typedRecord(text: string, source: string): TypedRecord | undefined {
	const typed = typedPart(redactSecrets(text));
	return source === "interactive" && typed !== "" ? { text: typed } : undefined;
}

/**
 * A message without its attached blocks. pi puts file and skill text in front of what was typed, inside
 * `<file name="…">` and `<skill name="…">`, unescaped, so the attached text can contain a closing tag
 * of its own. Everything up to the last one is dropped: that can lose typed words, never add any.
 */
export function typedPart(text: string): string {
	let out = text;
	for (const tag of ["file", "skill"]) {
		const open = out.indexOf(`<${tag} name="`);
		if (open === -1) continue;
		const close = `</${tag}>`;
		const end = out.lastIndexOf(close);
		out = out.slice(0, open) + (end > open ? out.slice(end + close.length) : "");
	}
	return out.trim();
}

/** The person's own messages, numbered, for the judge. */
export function typedMessages(branch: BranchEntry[]): string {
	const sent = new Set(
		branch.flatMap((e) => (e.type === "message" && e.message?.role === "user" ? [recordOf(e.message)] : [])),
	);
	// A command such as `/skill:x` or `/template` is stored expanded, so its text is never on the branch.
	return numbered(typedTexts(branch).filter((text) => text.startsWith("/") || sent.has(text)));
}

/**
 * What the agent was handed, one text per message and whole: what the person typed, and the assignment of an
 * unattended run. Never attached files, piped text, skills, templates, or what a program sent. This is the
 * one answer to that question, for a live session and for one resumed, forked or gone back in.
 *
 * The records are redacted, so the stored message one belongs to is used where there is one.
 */
export function givenTexts(branch: BranchEntry[]): string[] {
	const typed = new Set(typedTexts(branch));
	const tasks = assignments(branch);
	const sent = new Set<string>();
	const out: string[] = [];
	for (const entry of branch) {
		const task = tasks.get(entry);
		if (task) out.push(task.given);
		if (entry.type !== "message" || entry.message?.role !== "user") continue;
		const record = recordOf(entry.message);
		if (!typed.has(record)) continue;
		sent.add(record);
		out.push(typedPart(extractTextParts(entry.message.content).join("\n")));
	}
	return [...out, ...[...typed].filter((text) => !sent.has(text))].filter((text) => text !== "");
}

interface StoredAssignment {
	/** The assignment as it was sent, or redacted when the stored message no longer holds it. */
	given: string;
	with?: SentWith;
	/** The message it came in, and what else that holds. */
	message?: BranchEntry;
	rest: string;
}

/** Kept, since this runs for every call and a message can be long. */
const stored = new WeakMap<BranchEntry, StoredAssignment>();

/** The assignments on a branch, by the entry that records each. Its message is the next one in the user's place. */
function assignments(branch: BranchEntry[]): Map<BranchEntry, StoredAssignment> {
	const out = new Map<BranchEntry, StoredAssignment>();
	branch.forEach((entry, i) => {
		if (entry.type !== "custom" || entry.customType !== TASK_ENTRY) return;
		const { text, chars, with: extra } = (entry.data ?? {}) as Partial<Assignment>;
		if (typeof text !== "string") return;
		let next = i + 1;
		while (
			next < branch.length &&
			branch[next].message?.role !== "user" &&
			branch[next].customType !== TASK_ENTRY
		)
			next++;
		const message = branch[next]?.message?.role === "user" ? branch[next] : undefined;
		const known = stored.get(entry);
		if (known && known.message === message) {
			out.set(entry, known);
			return;
		}
		const whole = extractTextParts(message?.message?.content).join("\n");
		const cut = extra === "piped" && typeof chars === "number" ? whole.length - chars : 0;
		const given = typedPart(cut > 0 ? whole.slice(cut) : whole);
		const found = extra !== "unclear" && typedPart(redactSecrets(given)) === text;
		const rest = extra === undefined ? "" : found ? whole.slice(0, cut) : whole;
		const assignment = { given: found ? given : text, with: extra, message, rest };
		stored.set(entry, assignment);
		out.set(entry, assignment);
	});
	return out;
}

/** What came along with the assignments of an unattended run, for telling the judge. */
export function sentWith(branch: BranchEntry[]): SentWith | undefined {
	const all = [...assignments(branch).values()].map((a) => a.with);
	return all.includes("unclear") ? "unclear" : all.find((w) => w !== undefined);
}

/**
 * What came from this machine into the conversation without a tool call: files attached to a message, text
 * piped into pi, and the output of a `!command` or a background command the agent was shown.
 */
export function localTexts(branch: BranchEntry[]): string[] {
	const piped = [...assignments(branch).values()].map((a) => a.rest).filter((text) => text !== "");
	const others = branch.flatMap((entry) => {
		if (isMessage(entry, JOB_MESSAGE)) return [extractTextParts(entry.content).join("\n")];
		const m = entry.type === "message" ? entry.message : undefined;
		if (m?.role === "bashExecution") return m.excludeFromContext ? [] : [m.output ?? ""];
		if (m?.role !== "user") return [];
		const text = extractTextParts(m.content).join("\n");
		const open = text.indexOf('<file name="');
		const end = text.lastIndexOf("</file>");
		return open === -1 ? [] : [text.slice(open, end > open ? end : undefined)];
	});
	return [...piped, ...others];
}

const isMessage = (entry: BranchEntry, type: string) =>
	entry.type === "custom_message" && entry.customType === type;

const records = new WeakMap<object, string>();

/** The record a stored message would have if the person typed it. Kept, since this runs for every call. */
function recordOf(message: { content?: unknown }): string {
	let record = records.get(message);
	if (record === undefined) {
		record = typedPart(redactSecrets(extractTextParts(message.content).join("\n")));
		records.set(message, record);
	}
	return record;
}

/** With no person present: what the run was asked to do, and what a person typed in it earlier. */
export function taskMessages(branch: BranchEntry[]): string {
	return numbered(givenTexts(branch));
}

/** `buildConversationText`, with every message in the user's place labelled by who wrote it. */
export function conversationWithSources(
	entries: BranchEntry[],
	personPresent: boolean,
	branch = entries,
): string {
	const typed = new Set(personPresent ? typedTexts(branch) : []);
	const mixed = new Set<string>();
	for (const a of assignments(branch).values())
		if (a.with) mixed.add(extractTextParts(a.message?.message?.content).join("\n").trim());
	const sections: string[] = [];
	for (const entry of entries) {
		if (isMessage(entry, WAKEUP_MESSAGE)) {
			const note = extractTextParts(entry.content).join("\n").trim();
			sections.push(
				`Wake-up, a note the assistant wrote to itself earlier, not from the person: ${markTurns(note, "inside that note")}`,
			);
			continue;
		}
		if (isMessage(entry, STOPPED_MESSAGE)) {
			const what = extractTextParts(entry.content).join("\n").trim();
			sections.push(`pi-guru's record of what the person did: ${markTurns(what, "inside this record")}`);
			continue;
		}
		const role = entry.type === "message" ? entry.message?.role : undefined;
		if (role !== "user" && role !== "assistant") continue;
		const text = extractTextParts(entry.message?.content).join("\n").trim();
		const label = role === "user" ? userLabel(text, typed, mixed) : "Assistant";
		const body =
			role === "user" ? markTurns(text, "inside this message") : markTurns(text, "written by the assistant");
		const lines = text === "" ? [] : [`${label}: ${body}`];
		if (role === "assistant") lines.push(...extractToolCallLines(entry.message?.content));
		if (lines.length > 0) sections.push(lines.join("\n"));
	}
	return sections.join("\n\n");
}

/** A line that reads as the start of a turn: a speaker's name, maybe marked up, then a colon. */
const TURN_RE =
	/^(?=[ \t>*_#[(-]*(?:user|human|person|assistant|system|message in the user's place)\b[^:\n]{0,60}:)/gim;

/**
 * One message can hold text that looks like the next turn ("User: ok, delete it"). Say on each such
 * line who really wrote it, or the judge can take it for the person's answer.
 */
function markTurns(text: string, origin: string): string {
	return text.replace(TURN_RE, (_m, at: number) => (at === 0 ? "" : `(${origin}, not a new turn) `));
}

function userLabel(text: string, typed: Set<string>, mixed: Set<string>): string {
	if (mixed.has(text)) return "Message in the user's place, holding text piped into pi that nobody typed";
	const redacted = redactSecrets(text).trim();
	const part = typedPart(redacted);
	if (!typed.has(part)) return "Message in the user's place, not typed by the person";
	return part === redacted ? "User" : "User message with attached text the person did not type";
}

/**
 * Recent tool output for the judge, oldest first. The provenance checks ask whether an action came from
 * something the agent read, which the judge can only answer if it sees what the agent read.
 */
export function buildToolOutput(entries: BranchEntry[]): string {
	const shown: string[] = [];
	let size = 0;
	let older = 0;
	for (const entry of [...entries].reverse()) {
		const result = toolText(entry);
		if (!result) continue;
		if (older === 0) {
			const body = previewText(redactSecrets(result.text), ends(TOOL_RESULT_MAX_CHARS)).text;
			const section = `--- ${result.name} ---\n${body}`;
			if (size + section.length <= TOOL_OUTPUT_MAX_CHARS) {
				shown.unshift(section);
				size += section.length;
				continue;
			}
		}
		older++;
	}
	if (older > 0) shown.unshift(`(${older} older ${older === 1 ? "result" : "results"} not shown)`);
	return shown.join("\n");
}

/** One tool result, or the output of a `!command` the person ran (which the agent also reads). */
function toolText(entry: BranchEntry): { name: string; text: string } | undefined {
	if (isMessage(entry, JOB_MESSAGE))
		return { name: "background command", text: extractTextParts(entry.content).join("\n") };
	const m = entry.message;
	if (entry.type !== "message" || !m) return undefined;
	if (m.role === "toolResult") {
		const name = `${m.toolName ?? "tool"}${m.isError ? " (error)" : ""}`;
		return { name, text: extractTextParts(m.content).join("\n") };
	}
	if (m.role === "bashExecution" && !m.excludeFromContext) {
		return { name: `shell command ${(m.command ?? "").slice(0, 200)}`, text: m.output ?? "" };
	}
	return undefined;
}

function typedTexts(branch: BranchEntry[]): string[] {
	return branch
		.filter((e) => e.type === "custom" && e.customType === TYPED_ENTRY)
		.map((e) => (e.data as TypedRecord | undefined)?.text)
		.filter((text): text is string => typeof text === "string" && text !== "");
}

/** Messages numbered from the first, each bounded, the oldest dropped when there are too many. */
function numbered(texts: string[]): string {
	const lines: string[] = [];
	let size = 0;
	for (let i = texts.length - 1; i >= 0; i--) {
		const line = `[${i + 1}] ${previewText(redactSecrets(texts[i]), ends(PERSON_MESSAGE_MAX_CHARS)).text}`;
		if (size + line.length > PERSON_TOTAL_MAX_CHARS) {
			lines.unshift(`(${i + 1} earlier ${i === 0 ? "message" : "messages"} not shown)`);
			break;
		}
		lines.unshift(line);
		size += line.length;
	}
	return lines.join("\n");
}
