/**
 * Files a running background command shares with a new call. A command is checked when it starts; these
 * are the two ways its files, or the new call's, can change after they were read.
 */

import { factFloor } from "../assess/floors.ts";
import { assess } from "../assess/index.ts";
import type { Fact } from "../assess/types.ts";
import { BLOCKED_HEADLINE } from "../denial.ts";
import { type CompiledRule, hardDenials } from "../hard-deny.ts";
import { normalizeBash } from "../normalize.ts";
import { readCall } from "../picture.ts";
import type { NormalizedCall } from "../pipeline.ts";
import { fold, type ProtectContext, realPath, resolveWritePath } from "../protect.ts";
import { runFiles, sameMessageBlock, scriptFacts } from "../run-files.ts";
import type { ScanProbe } from "../scan/resolve.ts";
import type { ScriptScan } from "../scan/scan.ts";
import { brief, type Job } from "./jobs.ts";

type ReadFile = NonNullable<ScanProbe["readFile"]>;

/** A command still running that writes a file `run` runs: what pi-guru reads now may not be what runs. */
export function jobToWaitFor(
	run: string | string[],
	jobs: readonly Job[],
	ctx: ProtectContext,
	readFile: ReadFile,
): { cause: string; text: string } | undefined {
	for (const job of jobs) {
		const call = { id: job.id, name: "bash", arguments: { command: job.command } };
		const who = `the background command ${job.id}, still running, may change`;
		const cause = sameMessageBlock(run, "", [call], ctx, readFile, { who, sure: true });
		if (cause)
			return {
				cause,
				text: `${BLOCKED_HEADLINE}\nReason: pi-guru: ${cause}.\nThe tool call did not run and produced no output. Send it again once ${job.id} has ended (you will be told), or stop it first with task_stop.`,
			};
	}
	return undefined;
}

/** What a new call means for the commands still running. */
export interface Fed {
	/** With what the call writes, one of them would do something that is hard-denied. */
	denials: string[];
	/** For the judge: that one uses the file, and what it would newly do that is risky. */
	facts: Fact[];
	/** The commands that would newly connect somewhere, read with what the call writes. */
	reaches: { command: string; scan: ScriptScan }[];
	/** Not covered by an earlier approval of the folder or the command. */
	decideAgain: boolean;
}

/**
 * What running commands would do with the files a call changes. A write or an edit says what the file will
 * hold, so the command is read again with that. After a shell command it can't be known: the judge is told.
 */
export function fedJobs(
	call: NormalizedCall,
	jobs: readonly Job[],
	rules: CompiledRule[],
	ctx: ProtectContext,
	probe: ScanProbe,
): Fed {
	const out: Fed = { denials: [], facts: [], reaches: [], decideAgain: false };
	const known = (call.kind === "write" || call.kind === "edit") && call.filePath !== undefined;
	if (jobs.length === 0 || (!known && call.command === undefined)) return out;
	const path = known ? resolveWritePath(call.filePath ?? "", ctx) : "";
	const target = known ? fold(realPath(path)) : undefined;
	const content = known ? written(call, () => probe.readFile(path)?.toString("utf8")) : "";
	const readFile: ReadFile = (p) =>
		target !== undefined && fold(realPath(p)) === target ? Buffer.from(content) : probe.readFile(p);
	const self = known
		? { id: "call", name: "write", arguments: { path: call.filePath, content } }
		: { id: "call", name: "bash", arguments: { command: call.command } };
	for (const job of jobs) {
		if (!sameMessageBlock(job.command, job.id, [self], ctx, readFile, { sure: !known })) continue;
		out.facts.push({
			id: "feeds-background",
			text: `changes a file that the background command ${job.id}, already running, may run without another check`,
			severity: "info",
			evidence: brief(job.command),
		});
		if (!known) {
			out.decideAgain = true;
			continue;
		}
		const before = look(job.command, rules, ctx, probe);
		const after = look(job.command, rules, ctx, { ...probe, readFile });
		for (const reason of after.denials)
			if (!before.denials.includes(reason))
				out.denials.push(`the background command ${job.id}, already running, may then run this: ${reason}`);
		const key = (f: Fact) => `${f.id} ${f.text} ${f.evidence}`;
		const old = new Set(before.facts.map(key));
		const fresh = after.facts.filter((f) => factFloor(f) !== undefined && !old.has(key(f)));
		out.facts.push(...fresh);
		const places = new Set(before.places);
		const reaches = after.places.some((p) => !places.has(p));
		if (reaches) out.reaches.push({ command: job.command, scan: after.scan });
		out.decideAgain ||= fresh.length > 0 || reaches;
	}
	return out;
}

function look(command: string, rules: CompiledRule[], ctx: ProtectContext, probe: ScanProbe) {
	const picture = readCall(command, ctx, probe);
	const { scan, reading } = picture;
	const files = runFiles(command, ctx, probe.readFile, picture);
	return {
		scan,
		denials: hardDenials(command, rules, ctx, reading),
		facts: [...assess(normalizeBash(command), ctx, picture).facts, ...scriptFacts(files, ctx)],
		places: [
			...scan.hosts.map((h) => `host ${h.host}`),
			...scan.unknowns.map((u) => `unknown ${JSON.stringify(u)}`),
			...(scan.dynamicTarget ? ["a target put together as it runs"] : []),
			...(scan.obfuscated ? ["hidden code"] : []),
		],
	};
}

/** What the file holds after the call. */
function written(call: NormalizedCall, now: () => string | undefined): string {
	if (!call.edits) return call.content ?? "";
	let text = now() ?? "";
	for (const e of call.edits) {
		const at = text.indexOf(e.oldText);
		// pi matches less strictly, so what can't be placed is still looked at.
		text =
			at === -1 ? `${text}\n${e.newText}` : text.slice(0, at) + e.newText + text.slice(at + e.oldText.length);
	}
	return text;
}
