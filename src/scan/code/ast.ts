/** Loading the parsers, and the few node operations the readers need. */

import { loadParse, tangled } from "../../assess/content.ts";
import type { Budget } from "../budget.ts";

/** The part of an ast-grep node the readers use. */
export interface Node {
	kind(): string;
	text(): string;
	isNamed(): boolean;
	range(): { start: { index: number }; end: { index: number } };
	parent(): Node | null;
	children(): Node[];
	field(name: string): Node | null;
	findAll(matcher: unknown): Node[];
}

export type Grammar = "python" | "TypeScript" | "Tsx";

/** Parse a source file, or undefined when the parser isn't available or would take too long. */
export function parseSource(grammar: Grammar, source: string, budget?: Budget): Node | undefined {
	const parse = loadParse();
	if (!parse) return undefined;
	const resume = budget?.pause();
	const no = tangled(grammar, source);
	resume?.();
	if (no) return undefined;
	try {
		return parse(grammar, source).root() as unknown as Node;
	} catch {
		return undefined;
	}
}

export const named = (n: Node): Node[] => n.children().filter((c) => c.isNamed() && c.kind() !== "comment");
export const at = (n: Node): number => n.range().start.index;

/** Every node of the given kinds, stopping when the time is up. */
export function* nodesOf(root: Node, kinds: string[], budget: Budget): Generator<Node> {
	if (budget.check()) return;
	for (const n of root.findAll({ rule: { any: kinds.map((kind) => ({ kind })) } })) {
		if (budget.spent()) return;
		yield n;
	}
}

/** What an escape sequence in a string literal stands for. */
export function unescaped(sequence: string): string {
	const m =
		/^\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\}|U([0-9a-fA-F]{8})|([0-7]{1,3}))$/.exec(
			sequence,
		);
	if (m) {
		const code = m[5] ? Number.parseInt(m[5], 8) : Number.parseInt(m[1] ?? m[2] ?? m[3] ?? m[4], 16);
		return code <= 0x10ffff ? String.fromCodePoint(code) : "";
	}
	const c = sequence.slice(1);
	if (c === "\n" || c === "\r\n") return "";
	return { n: "\n", t: "\t", r: "\r", "0": "\0" }[c] ?? c;
}

/** The innermost of `functions` (sorted by start) that contains `pos`. */
export function enclosing<T extends { from: number; to: number }>(
	functions: readonly T[],
	pos: number,
): T | undefined {
	let lo = 0;
	let hi = functions.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (functions[mid].from <= pos) lo = mid + 1;
		else hi = mid;
	}
	for (let i = lo - 1; i >= 0; i--) if (functions[i].to >= pos) return functions[i];
	return undefined;
}
