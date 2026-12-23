/**
 * What an unattended run was asked to do: pi's own message argument, and nothing else in the
 * message it starts with.
 *
 * `pi -p` builds its first message as piped text + `@file` blocks + the first message argument, joined with
 * nothing in between and nothing to mark the seams (pi's `cli/initial-message.js`). So the argument is
 * looked up in pi's own command line and cut off the end. With no argument, the piped text is the
 * assignment. Every further argument is a message of its own.
 */

import { parseArgs } from "@earendil-works/pi-coding-agent";
import { typedPart } from "./provenance.ts";
import { redactSecrets } from "./redact.ts";

/** Text that arrived in the assignment's message and is not part of it. */
export type SentWith =
	/** Piped into pi. */
	| "piped"
	/** Piped in or not, there is no telling which part is the assignment, so none of it counts. */
	| "unclear";

export interface Assignment {
	/** The assignment, redacted. Empty when it can't be told apart. */
	text: string;
	/** How many characters it had before that, at the end of the message pi stored. */
	chars: number;
	with?: SentWith;
}

/** How pi was started. */
export interface Launch {
	/** The message arguments, as pi reads them. */
	messages: string[];
	/** Whether anything came in on stdin. */
	stdin: "empty" | "data" | "unknown";
	/** How many `@file` arguments there were. */
	files: number;
}

export function launchedWith(): Launch {
	const { messages, fileArgs } = parseArgs(process.argv.slice(2));
	return { messages, stdin: stdinState(), files: fileArgs.length };
}

/** pi reads stdin to its end before the first message, so the bytes counted by then are all there were. */
function stdinState(): Launch["stdin"] {
	const { isTTY, bytesRead } = process.stdin as { isTTY?: boolean; bytesRead?: number };
	if (isTTY) return "empty";
	// Bun, which pi can be compiled with, may not count.
	if (typeof bytesRead !== "number" || (bytesRead === 0 && process.versions.bun)) return "unknown";
	return bytesRead > 0 ? "data" : "empty";
}

/** The assignment in a message pi was sent with no person present; undefined when it holds none. */
export function readAssignment(text: string, source: string, launch: Launch): Assignment | undefined {
	if (source === "rpc") return record(typedPart(text)); // over RPC, stdin carries the protocol, not text
	if (source !== "interactive") return undefined;
	const { stdin, files } = launch;
	const messages = launch.messages.map((m) => (m.trim() === "" ? "" : m));
	if (messages.some((m) => m !== "" && m === text)) return record(text);
	const first = messages[0] ?? "";
	if (first !== "" && text.endsWith(first)) {
		const before = text.slice(0, -first.length);
		const attached = files > 0 && before.startsWith('<file name="');
		const piped = stdin === "data" || (stdin === "unknown" && !attached);
		return record(first, piped ? "piped" : undefined);
	}
	// The first argument is empty and another is not: the piped text is a message, and not the assignment.
	if (first === "" && stdin !== "empty" && messages.some((m) => m !== "")) return record("", "piped");
	if (first === "") return record(typedPart(text));
	// Nothing was piped, so whatever differs is what another extension made of the message.
	if (stdin === "empty") return record(text.includes(first) ? first : typedPart(text));
	return { text: "", chars: 0, with: "unclear" };
}

function record(text: string, extra?: SentWith): Assignment {
	return { text: typedPart(redactSecrets(text)), chars: text.length, ...(extra ? { with: extra } : {}) };
}
