/** Splitting a command's arguments into options and operands. */

import { OPAQUE } from "../sites/normalize.ts";
import { type Arg, arg, toArg } from "./argv.ts";

/** Which options take a value. Anything else is read as a plain switch. */
export interface FlagSpec {
	/** Single letters, as in `-o FILE`, `-oFILE` or `-sSo FILE`. */
	short?: string;
	/** Long names without the dashes, as in `--output FILE`; `--output=FILE` works for any name. */
	long?: readonly string[];
	/** The rest is another command, so the first operand ends the options (`sudo`, `ssh`). */
	stop?: boolean;
	/** One dash introduces a whole word (`find -exec`, `openssl -connect`), listed in `long`. */
	singleDash?: boolean;
	/** Accept unambiguous abbreviations of the long names, as curl does. */
	abbreviates?: boolean;
}

export interface Flags {
	/** Options in order. Names are without dashes; `value` is absent for a switch. */
	flags: { name: string; value?: Arg }[];
	operands: Arg[];
	/** Index in the arguments of the first operand; the length when there is none. */
	firstOperand: number;
}

export function readFlags(args: readonly Arg[], spec: FlagSpec): Flags {
	const out: Flags = { flags: [], operands: [], firstOperand: args.length };
	const long = new Set(spec.long ?? []);
	const operand = (i: number) => {
		if (out.firstOperand === args.length) out.firstOperand = i;
		out.operands.push(args[i]);
	};
	for (let i = 0; i < args.length; i++) {
		const t = args[i].text;
		if (t === "--") {
			for (let j = i + 1; j < args.length; j++) operand(j);
			if (out.firstOperand === args.length) out.firstOperand = i + 1;
			break;
		}
		if (!t.startsWith("-") || t === "-") {
			operand(i);
			if (!spec.stop) continue;
			for (let j = i + 1; j < args.length; j++) operand(j);
			break;
		}
		if (t.startsWith("--") || spec.singleDash) {
			const eq = t.indexOf("=");
			let name = t.slice(t.startsWith("--") ? 2 : 1, eq === -1 ? undefined : eq);
			if (spec.abbreviates && !long.has(name)) {
				const matches = [...long].filter((l) => l.startsWith(name));
				if (matches.length === 1) name = matches[0];
			}
			if (eq !== -1) out.flags.push({ name, value: after(args[i], eq + 1) });
			else if (long.has(name)) out.flags.push({ name, value: args[++i] });
			else out.flags.push({ name });
			continue;
		}
		for (let at = 1; at < t.length; at++) {
			const name = t[at];
			if (name === OPAQUE) {
				out.flags.push({ name: OPAQUE });
				break;
			}
			if (!spec.short?.includes(name)) {
				out.flags.push({ name });
				continue;
			}
			const rest = t.slice(at + 1);
			out.flags.push({ name, value: rest !== "" ? after(args[i], at + 1) : args[++i] });
			break;
		}
	}
	return out;
}

/** An argument past its first `from` characters, in each of its values that starts the same way. */
function after(a: Arg, from: number): Arg {
	const head = a.text.slice(0, from);
	return a.values?.every((v) => v.startsWith(head))
		? toArg(a.values.map((v) => v.slice(from)))
		: arg(a.text.slice(from));
}

/** The values given to any of these options. */
export function valuesOf(f: Flags, ...names: string[]): Arg[] {
	return f.flags.flatMap((x) => (names.includes(x.name) && x.value ? [x.value] : []));
}

export function has(f: Flags, ...names: string[]): boolean {
	return f.flags.some((x) => names.includes(x.name));
}
