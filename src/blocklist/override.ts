/**
 * Blocklist overrides: a person may let one blocklisted host through, but only after
 * typing the host name to confirm. Every override added or used is appended to a log file next to
 * the blocklist cache, as one JSON line, so it can be audited later.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface OverrideContext {
	ui: { input: (title: string, placeholder?: string) => Promise<string | undefined> };
}

/** Ask the person to type the host; true only on an exact (case-insensitive) match. */
export async function confirmOverride(ctx: OverrideContext, host: string): Promise<boolean> {
	const typed = await ctx.ui.input(
		`${host} is on a malicious-site blocklist. Type the host name to let it through anyway`,
		host,
	);
	return typed?.trim().toLowerCase() === host.trim().toLowerCase();
}

export interface OverrideEvent {
	event: "added" | "used";
	host: string;
	feed?: string;
	at: number;
}

export function logOverride(path: string, e: OverrideEvent): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(e)}\n`, "utf8");
	} catch {
		// Logging must never break a tool call; the session entry still records it.
	}
}
