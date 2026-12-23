/**
 * Session allow store: remembered approvals that let later change calls running the same command —
 * or write/edit in the same directory — pass the gate for the rest of the session (CONTEXT.md).
 * `shell/approval.ts` decides what "the same command" means. In-memory only; nothing is persisted.
 */

import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { approvalKeys } from "./shell/approval.ts";
import type { ShellContext } from "./shell/walk.ts";

export class SessionAllows {
	/**
	 * Allowed bash commands, as approval keys (`git`, `npm run build`, `bash /p/t.sh`), each with the
	 * files it ran when it was approved, as `path:hash`. An edited script is new code nobody approved.
	 */
	private readonly commands = new Map<string, Set<string>>();
	/** Allowed write/edit directories, symlink-resolved absolute paths. */
	private readonly dirs = new Set<string>();

	/**
	 * Remember an approved bash call, but only when it could be read in full and comes to a *single*
	 * command. A compound (`git status && rm -rf build`) is remembered as nothing, so approving it
	 * never grants a later bare `rm`.
	 */
	allowBash(command: string, ctx: ShellContext, files: readonly string[] = []): void {
		const keys = approvalKeys(command, ctx);
		if (keys?.length !== 1) return;
		const known = this.commands.get(keys[0]) ?? new Set();
		for (const f of files) known.add(f);
		this.commands.set(keys[0], known);
	}

	/** Remember the directory of an approved write/edit call. */
	allowPathDir(filePath: string, cwd: string): void {
		this.dirs.add(resolveDir(filePath, cwd));
	}

	/**
	 * A bash call matches when it can be read in full, every command in it is already allowed, and every
	 * file it runs is as it was when one of those commands was approved.
	 */
	matchesBash(command: string, ctx: ShellContext, files: readonly string[] = []): boolean {
		if (this.commands.size === 0) return false;
		const keys = approvalKeys(command, ctx);
		if (keys === undefined || keys.length === 0) return false;
		const approved = keys.map((k) => this.commands.get(k));
		return (
			approved.every((known) => known !== undefined) &&
			files.every((f) => approved.some((known) => known?.has(f)))
		);
	}

	/** A write/edit call matches when its resolved directory is exactly an allowed one. */
	matchesPath(filePath: string, cwd: string): boolean {
		return this.dirs.has(resolveDir(filePath, cwd));
	}

	/** Human-readable snapshot for the `/gate` command. */
	list(): { commands: string[]; directories: string[] } {
		return {
			commands: [...this.commands.keys()].sort(),
			directories: [...this.dirs].sort(),
		};
	}

	isEmpty(): boolean {
		return this.commands.size === 0 && this.dirs.size === 0;
	}

	clear(): void {
		this.commands.clear();
		this.dirs.clear();
	}
}

/**
 * Resolve a file path to its symlink-followed parent directory. When the file does not
 * yet exist (a fresh write), fall back to realpath of the directory itself, and when
 * that too is missing, to the lexically-resolved directory.
 */
function resolveDir(filePath: string, cwd: string): string {
	const abs = resolve(cwd, filePath);
	try {
		return dirname(realpathSync(abs));
	} catch {
		const dir = dirname(abs);
		try {
			return realpathSync(dir);
		} catch {
			return dir;
		}
	}
}
