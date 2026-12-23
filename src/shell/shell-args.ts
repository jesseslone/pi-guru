/** What a shell is told to run by its own arguments (`bash -euo pipefail -c '…' name arg`). */

import type { Arg } from "./argv.ts";
import { words } from "./values.ts";

export const SHELLS = words("sh bash zsh dash ksh mksh ash fish rbash");

export interface ShellRun {
	/** Text given with `-c`, and the arguments after it (`$0` first). */
	code?: Arg;
	/** A script file. */
	file?: Arg;
	/** Neither: it reads commands from its input. */
	input?: boolean;
	args: Arg[];
	/** What `$0` is for text given with `-c`. */
	zero?: Arg;
	/** Files read before anything else. */
	startup: Arg[];
}

export function shellRun(args: readonly Arg[]): ShellRun | undefined {
	const startup: Arg[] = [];
	let i = 0;
	let command = false;
	let parseOnly = false;
	let input = false;
	for (; i < args.length; i++) {
		const t = args[i].text;
		if (t === "--" || t === "-") {
			i++;
			break;
		}
		if (/^--(?:rcfile|init-file)$/.test(t)) {
			if (args[i + 1]) startup.push(args[i + 1]);
			i++;
			continue;
		}
		if (/^--(?:version|help)$/.test(t)) return undefined;
		if (t === "--command") {
			command = true;
			continue;
		}
		if (t.startsWith("--")) continue;
		if (!/^[-+][A-Za-z]/.test(t)) break;
		if (t[0] === "-") {
			if (t.includes("c")) command = true;
			if (t.includes("n") && !t.includes("c")) parseOnly = true;
			if (t.includes("s")) input = true;
		}
		// `-o pipefail`, also as the end of a cluster: `-euo pipefail`.
		for (const letter of t.slice(1, 24)) if (letter === "o" || letter === "O") i++;
	}
	if (parseOnly) return undefined;
	const rest = args.slice(i);
	if (command) return rest[0] ? { code: rest[0], args: rest.slice(2), zero: rest[1], startup } : undefined;
	if (rest[0] && !input) return { file: rest[0], args: rest.slice(1), startup };
	return { input: true, args: input ? rest : [], startup };
}
