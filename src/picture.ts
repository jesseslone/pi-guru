/**
 * One picture of a Bash call: every command it would run, however deep, with the scan of the
 * code behind them. It is worked out once for each call, and every check reads the same one: the hard
 * denies, self-protection, the floors, the site check, the same-message check, approvals and reconsider.
 */

import { forgetPaths } from "./real-path.ts";
import { Engine } from "./scan/engine.ts";
import type { ScanProbe } from "./scan/resolve.ts";
import { type ScriptScan, scanCall } from "./scan/scan.ts";
import type { ShellContext, ShellReading } from "./shell/walk.ts";

export interface CallPicture {
	reading: ShellReading;
	scan: ScriptScan;
}

/** Read a command and all the code it will run. */
export function readCall(command: string, ctx: ShellContext, probe: ScanProbe): CallPicture {
	forgetPaths();
	const engine = new Engine({ home: ctx.home, ...probe }, {}, ctx);
	const scan = scanCall(engine, command);
	return { reading: engine.reader.reading(), scan };
}

/** The last few commands read without their files: approvals and the tests of one check share them. */
const recent = new Map<string, ShellReading>();

/** Read a command as typed, with the code on its own line, and no file it runs. */
export function readCommand(command: string, ctx: ShellContext): ShellReading {
	forgetPaths();
	const key = JSON.stringify([ctx.cwd, ctx.home, ctx.tmp, command]);
	let reading = recent.get(key);
	if (!reading) {
		const engine = new Engine(undefined, {}, ctx);
		engine.run(command);
		reading = engine.reader.reading();
		if (recent.size >= 8) recent.delete(recent.keys().next().value as string);
		recent.set(key, reading);
	}
	return reading;
}
