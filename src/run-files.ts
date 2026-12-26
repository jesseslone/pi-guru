/**
 * The files a command would execute: scripts named directly or through an interpreter, a
 * Makefile or package.json script, and the local files those import. Three checks use the list:
 *   - a file another call in the same message writes must not run in that message (C2), because pi
 *     checks every call before any of them runs, so only the old contents could be read;
 *   - a call sent back to the agent is judged afresh when a file it runs has changed (M2);
 *   - a script that would change pi, pi-guru or a startup file raises the call to high.
 */

import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Fact } from "./assess/types.ts";
import { classifyTool } from "./classify.ts";
import { BLOCKED_HEADLINE } from "./denial.ts";
import { quoteValue } from "./fence.ts";
import { commandOf } from "./normalize.ts";
import { type CallPicture, readCall, readCommand } from "./picture.ts";
import {
	buildsProtected,
	CODE_WRITES,
	codeTouches,
	fold,
	type ProtectContext,
	quotedStrings,
	realPath,
	resolveWritePath,
	within,
} from "./protect.ts";
import type { ScanProbe } from "./scan/resolve.ts";
import type { ScriptScan } from "./scan/scan.ts";
import { joinPath } from "./shell/argv.ts";
import { inlineCode, mayChange, runs, targets } from "./shell/effects.ts";
import { hasMarker, resolveIn } from "./shell/values.ts";
import type { ShellContext } from "./shell/walk.ts";

const { basename, relative } = posix;

type ReadFile = ScanProbe["readFile"];

/** One file a command runs; `bytes` is undefined when it does not exist or cannot be read. */
export interface RunFile {
	path: string;
	bytes: Buffer | undefined;
	/** Not code pi-guru reads: what another program acts on, or a settings file that runs by its name. */
	aside?: boolean;
}

const MAX_FILES = 400;

/** Every file `command` would execute, with its current contents. */
export function runFiles(
	command: string,
	ctx: ShellContext,
	readFile: ReadFile,
	picture: CallPicture = readCall(command, ctx, { cwd: ctx.cwd, readFile }),
): RunFile[] {
	const found = new Map<string, RunFile>();
	const { made } = picture.scan;
	const add = (path: string, aside?: true): void => {
		const full = joinPath(ctx.cwd, path);
		if (!hasMarker(full) && !found.has(full) && found.size < MAX_FILES)
			found.set(full, { path: full, bytes: readFile(full), ...(aside ? { aside } : {}) });
	};
	for (const c of picture.reading.commands)
		if (c.at.place === "here") for (const p of runs(c, ctx.home)) add(p);
	for (const p of picture.scan.opened) add(p);
	for (const u of picture.scan.unscannable)
		if (!u.origin.startsWith("<") && u.origin !== "scan") add(u.origin);
	for (const p of picture.scan.aside) add(p, true);
	// A file the command writes itself runs with that text, or as it is now if the write does not happen.
	const texts = [...made].map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
	return [...found.values(), ...texts];
}

/** Files a call names outright as what it runs. */
export function namedFiles(paths: string[], cwd: string, readFile: ReadFile): RunFile[] {
	return paths.map((p) => {
		const path = joinPath(cwd, p);
		return { path, bytes: readFile(path) };
	});
}

/** Path and content hash of each file, for a call's identity. */
export function fileHashes(files: RunFile[]): string[] {
	return files
		.map((f) => `${f.path}:${f.bytes ? createHash("sha256").update(f.bytes).digest("hex") : "absent"}`)
		.sort();
}

// --- written and run in one message ---------------------------------------

/** The tool-call blocks of an assistant message, as pi stores them. */
export interface ToolCallBlock {
	id?: string;
	name: string;
	arguments: unknown;
}

/** The tool calls of the latest assistant message on a session branch. */
export function latestToolCalls(
	entries: { type: string; message?: { role?: string; content?: unknown } }[],
): ToolCallBlock[] {
	for (let i = entries.length - 1; i >= 0; i--) {
		const m = entries[i].type === "message" ? entries[i].message : undefined;
		if (m?.role !== "assistant") continue;
		return Array.isArray(m.content)
			? m.content.filter(
					(p): p is ToolCallBlock & { type: string } => p?.type === "toolCall" && typeof p.name === "string",
				)
			: [];
	}
	return [];
}

/** git commands that put other contents in the working tree. */
const GIT_REWRITES =
	/^(?:checkout|switch|pull|merge|rebase|reset|stash|restore|apply|am|cherry-pick|revert|clone|mv)$/;

const BROWSER = /browser|chrome|playwright/i;

interface Written {
	/** Folded real path. */
	path: string;
	/** The whole folder may have changed. */
	tree: boolean;
	content?: string;
}

function writtenBy(call: ToolCallBlock, ctx: ProtectContext, sure = false): Written[] {
	const args = (call.arguments ?? {}) as Record<string, unknown>;
	if (/^(?:bash|powershell|monitor)$/.test(call.name)) {
		const command = commandOf(call.name, args);
		if (command === undefined) return [];
		return readCommand(command, ctx).commands.flatMap((c) => {
			if (c.at.place !== "here") return [];
			if (/^(?:npm|pnpm|yarn|bun)$/.test(c.name)) return [];
			if (c.name === "git" && !c.args.some((a) => a.some((v) => GIT_REWRITES.test(v)))) return [];
			const known = targets(c, ctx.home).filter((t) => t.touch !== "mode" && t.touch !== "link");
			// A tool nobody knows, and code that writes something, may have written any file they name.
			const code = (inlineCode(c) ?? []).filter((t) => CODE_WRITES.test(t)).flatMap(quotedStrings);
			const maybe = [
				...mayChange(c, ctx.home).map((m) => m.path),
				...code.filter((s) => /[./]/.test(s)).flatMap((s) => resolveIn(s, c.cwd, ctx.home)),
			];
			return [
				...known.map((t) => ({ path: fold(realPath(t.path)), tree: t.touch === "tree" })),
				...(sure ? [] : maybe).map((path) => ({ path: fold(realPath(path)), tree: false })),
			];
		});
	}
	if (call.name === "codemode") {
		// Its calls are checked one by one when it runs, but by then this message's other calls have passed.
		const named = [...String(args.code ?? "").matchAll(/\btools\b(?:\??\.(\w+))?/g)].map((m) => m[1]);
		const writes = (n?: string) => n === undefined || (classifyTool(n) !== "read" && !BROWSER.test(n));
		return named.some(writes) ? [{ path: "/", tree: true }] : [];
	}
	if (BROWSER.test(call.name)) {
		// A browser tool saves to the name it is given, against the project folder.
		if (/run_code/i.test(call.name) || typeof args.filename !== "string") return [];
		return [{ path: fold(realPath(joinPath(ctx.cwd, args.filename))), tree: false }];
	}
	if (classifyTool(call.name) === "read") return [];
	const path = [args.path, args.file_path, args.filePath, args.file].find((p) => typeof p === "string");
	if (typeof path !== "string" || path === "") return [];
	const full = resolveWritePath(path, ctx);
	return [
		{
			path: fold(realPath(full)),
			tree: false,
			...(typeof args.content === "string" ? { content: args.content } : {}),
		},
	];
}

/**
 * Why a call must wait for the next message, or undefined: it runs a file that a sibling call in the same
 * message writes, whichever of the two comes first. `run` is a command, or the files a browser tool runs.
 */
export function sameMessageBlock(
	run: string | string[],
	callId: string | undefined,
	calls: ToolCallBlock[],
	ctx: ProtectContext,
	readFile: ReadFile,
	o: {
		who?: string /** Only files a call surely writes, not those an unknown tool may write. */;
		sure?: boolean;
	} = {},
): string | undefined {
	const siblings = calls.filter((c) =>
		callId !== undefined && c.id !== undefined ? c.id !== callId : commandOf(c.name, c.arguments) !== run,
	);
	const written = siblings.flatMap((c) => writtenBy(c, ctx, o.sure));
	if (written.length === 0) return undefined;
	// Read a new file as the sibling will write it, so what it imports or runs is followed too.
	const pending = new Map(
		written.flatMap((w) => (w.content === undefined ? [] : [[w.path, w.content] as const])),
	);
	const read: ReadFile = (path) => {
		const text = pending.get(fold(realPath(path)));
		return text === undefined ? readFile(path) : Buffer.from(text);
	};
	const text = (path: string) => (relative(ctx.cwd, path).startsWith("..") ? path : relative(ctx.cwd, path));
	const reason = (path: string) =>
		`this command runs ${quoteValue(text(path))}, which ${o.who ?? "another call in the same message changes"}, so pi-guru could not read what would run`;
	const picture = typeof run === "string" ? readCall(run, ctx, { cwd: ctx.cwd, readFile: read }) : undefined;
	for (const { dir, pattern } of picture?.scan.loads ?? []) {
		const root = fold(realPath(dir));
		const hit = written.find(
			(w) => within(w.path, root) && new RegExp(pattern.source, "i").test(w.path.slice(root.length + 1)),
		);
		if (hit) return reason(joinPath(dir, hit.path.slice(root.length + 1)));
	}
	const files = typeof run === "string" ? runFiles(run, ctx, read, picture) : namedFiles(run, ctx.cwd, read);
	for (const f of files) {
		const p = fold(realPath(f.path));
		if (written.some((w) => p === w.path || (w.tree && within(p, w.path)))) return reason(f.path);
	}
	return undefined;
}

/** The text the agent gets for {@link sameMessageBlock}. */
export function nextMessageText(cause: string): string {
	return `${BLOCKED_HEADLINE}\nReason: pi-guru: ${cause}.\nThe tool call did not run and produced no output. Send the same call again in your next message, once the file is in place; pi-guru will read it then.`;
}

/** Whether a command, or the code it runs, connects anywhere or holds something that may and can't be read. */
export function reachesNetwork(scan: ScriptScan): boolean {
	const calls = scan.risky.filter((r) => r.kind === "network-api");
	const found = [scan.commandHosts, scan.hosts, scan.unknowns, scan.unscannable, scan.notRead, calls];
	return found.some((l) => l.length > 0) || scan.dynamicTarget || scan.obfuscated;
}

// --- what a script would do -----------------------------------------------

/** A fact for each program (not a shell script) that would change pi, pi-guru, or a file every shell reads. */
export function scriptFacts(files: RunFile[], ctx: ProtectContext): Fact[] {
	const facts: Fact[] = [];
	for (const f of files) {
		const name = basename(f.path);
		// Tests and build files quote such paths without touching them.
		if (
			!f.bytes ||
			f.aside ||
			f.bytes.length > 512 * 1024 ||
			f.bytes.includes(0) ||
			/\.(?:test|spec)\.|\.json$/.test(name)
		)
			continue;
		const text = f.bytes.toString("utf8");
		// A shell script's own commands are in the picture already.
		if (/\.(?:sh|bash|zsh)$/.test(name) || /^#!.{0,40}\b(?:ba|z|da)?sh\b/.test(text) || !name.includes("."))
			continue;
		const reason = codeTouches([text], [ctx.cwd], ctx) ?? buildsProtected([text], ctx);
		if (reason)
			facts.push({
				id: "changes-pi-guru",
				text: `runs a script that would make a change pi-guru refuses (${reason})`,
				severity: "high",
				evidence: f.path,
			});
	}
	return facts;
}
