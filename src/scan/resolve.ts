/** What the script scanner needs from the file system, and what it hands back. */

import type { Budget } from "./budget.ts";

/** The filesystem surface the scanner needs, injected so tests can supply an in-memory table. */
export interface ScanProbe {
	/** The working directory a relative script path resolves against. */
	cwd: string;
	/** The home directory, for `~` and `$HOME`. Defaults to the user's own. */
	home?: string;
	/** Read a file's bytes, or undefined when it is missing or unreadable. */
	readFile(path: string): Buffer | undefined;
	/** The names in a folder, for a command that runs whatever is in one. */
	list?(dir: string): string[] | undefined;
}

/** One piece of code to scan: a file (with a content hash) or an inline fragment. */
export interface ResolvedTarget {
	/** A label for `file:line` reporting: the resolved path, `<inline …>`, or a package.json script. */
	origin: string;
	/** The source code to scan. */
	source: string;
	/** sha256 of the exact bytes read, for the TOCTOU recheck. Absent for inline sources. */
	hash?: string;
	/** It comes out of a file even so: a package script, a recipe. */
	file?: boolean;
	/** Lines the scan found something on. */
	flagged?: number[];
	/** The resolved absolute path, when this target came from a file (for the hash recheck). */
	path?: string;
}

/** A part of the command that runs code but could not be read: over a cap, binary, or missing. */
export interface UnscannablePart {
	origin: string;
	reason: string;
}

export interface ResolveOptions {
	/** Max bytes read from a single file (default 256 KiB). */
	maxFileBytes?: number;
	/** Max bytes across all files (default 1 MiB). */
	maxTotalBytes?: number;
	/** Time limit for the whole scan (default {@link SCAN_BUDGET_MS}). */
	budget?: Budget;
}
