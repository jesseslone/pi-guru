/**
 * Stop handoff: the note pi-guru leaves when it blocks a change call with no person
 * present — what was attempted, why it was stopped, and what a person should do next
 * (CONTEXT.md). Written so unattended work never ends silently.
 */

import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { redactSecrets } from "./redact.ts";
import { visible } from "./visible.ts";

export interface HandoffDetails {
	/** The tool that was blocked (e.g. `bash`, `write`). */
	toolName: string;
	/** A one-line description of the attempted change call (command or path + preview). */
	attempted: string;
	/** Why it was stopped. */
	reason: string;
}

export interface WrittenHandoff {
	/** Undefined when `.pi/handoffs` leads out of the project, so nothing was written. */
	path: string | undefined;
	contents: string;
}

/** Filesystem-safe timestamp: ISO 8601 with `:` replaced (colons break some tools/FS). */
export function handoffTimestamp(date = new Date()): string {
	return date.toISOString().replace(/:/g, "-");
}

/**
 * Write a stop handoff to `.pi/handoffs/<ISO timestamp>-pi-guru.md` under `cwd`.
 * Returns the absolute path and the contents written. A repository can plant a link at `.pi` or
 * `.pi/handoffs`; one that leads out of the project is not followed.
 */
export function writeHandoff(cwd: string, details: HandoffDetails, date = new Date()): WrittenHandoff {
	const dir = join(cwd, ".pi", "handoffs");
	if (!staysInside(cwd, dir)) return { path: undefined, contents: renderHandoff(details, date) };
	mkdirSync(dir, { recursive: true });
	const contents = renderHandoff(details, date);
	// `wx`: never write through something already there. Two stops in one millisecond get a number.
	for (let n = 0; ; n++) {
		const path = join(dir, `${handoffTimestamp(date)}${n ? `-${n}` : ""}-pi-guru.md`);
		try {
			writeFileSync(path, contents, { encoding: "utf8", flag: "wx" });
			return { path, contents };
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST" || n > 50) throw err;
		}
	}
}

/** True when the part of `dir` that already exists is really inside `cwd`, links followed. */
function staysInside(cwd: string, dir: string): boolean {
	const root = realpathSync(cwd);
	for (let d = dir; d !== dirname(d); d = dirname(d)) {
		try {
			const real = realpathSync(d);
			return real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);
		} catch (err) {
			// Not there yet: look at the folder above. A dangling link cannot be checked, so refuse it.
			if (isLink(d) || (err as NodeJS.ErrnoException).code !== "ENOENT") return false;
		}
	}
	return false;
}

function isLink(path: string): boolean {
	return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/**
 * Render the handoff markdown. Kept separate so tests can assert on the contents. Every field is
 * redacted and has hidden characters written out: the reason can quote the judge.
 */
export function renderHandoff(details: HandoffDetails, date = new Date()): string {
	return `# pi-guru stop handoff

pi-guru paused a change because no one was here to review it at the gate.

- **When:** ${date.toISOString()}
- **Tool:** ${safe(details.toolName)}
- **What was attempted:** ${safe(details.attempted)}
- **Why it was stopped:** ${safe(details.reason)}

## What to do next

1. Review the attempted change call above and decide whether it should run.
2. If it is safe, run pi interactively (\`pi\`) and let the agent retry, approving it
   at the gate — or approve it for the session.
3. If it is not safe, tell the agent what to do differently, or leave a session allow
   for the commands you trust with \`/gate\`.

_This note was written by pi-guru. It is not sent to the model._
`;
}

function safe(text: string): string {
	return visible(redactSecrets(text));
}
