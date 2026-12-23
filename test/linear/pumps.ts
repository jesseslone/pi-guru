/**
 * Hostile inputs for a regular expression, worked out from the expression itself (slice 40, B3).
 *
 * A search goes quadratic when it can start in many places and run far from each, or when two repeats
 * can share the same text. So for every open-ended repeat this gives: what must come before it, then many
 * copies of something the repeat accepts, then something that makes the match fail; and many copies of the
 * whole beginning, for a search that starts over at each one.
 */

type Node =
	| { t: "set"; test: (c: string) => boolean }
	| { t: "seq"; items: Node[] }
	| { t: "alt"; items: Node[] }
	| { t: "rep"; of: Node; min: number; max: number }
	| { t: "none" }
	| { t: "same"; name: string }
	| { t: "group"; of: Node; name: string };

const POOL = [..."aA1 0_-./\\\"'`:=+,;()[]{}<>|&$#@%*?!~^\n\tbexynrtszZ9\u00e9\u200d\u0301"];
/** Longest repeat still counted as bounded. */
const LONG = 200;

class Parser {
	private at = 0;
	private groups = 0;
	constructor(
		private readonly s: string,
		private readonly flags: string,
	) {}

	parse(): Node {
		return this.alt();
	}

	private alt(): Node {
		const items = [this.seq()];
		while (this.s[this.at] === "|") {
			this.at++;
			items.push(this.seq());
		}
		return items.length === 1 ? items[0] : { t: "alt", items };
	}

	private seq(): Node {
		const items: Node[] = [];
		while (this.at < this.s.length && this.s[this.at] !== "|" && this.s[this.at] !== ")") {
			const atom = this.atom();
			items.push(this.repeat(atom));
		}
		return { t: "seq", items };
	}

	private repeat(of: Node): Node {
		const m = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})\??/.exec(this.s.slice(this.at, this.at + 24));
		if (!m) return of;
		this.at += m[0].length;
		if (m[1]) return { t: "rep", of, min: m[1] === "+" ? 1 : 0, max: m[1] === "?" ? 1 : Infinity };
		const min = Number(m[2]);
		return { t: "rep", of, min, max: m[3] ? (m[4] ? Number(m[4]) : Infinity) : min };
	}

	private set(source: string): Node {
		const re = new RegExp(`^${source}$`, this.flags.replace(/[gmy]/g, ""));
		return { t: "set", test: (c) => re.test(c) };
	}

	private atom(): Node {
		const { s } = this;
		const c = s[this.at];
		if (c === "(") {
			const m = /^\((?:\?(?:(:)|(<?[=!])|<([\w$]+)>))?/.exec(s.slice(this.at)) as RegExpExecArray;
			this.at += m[0].length;
			const name = m[1] || m[2] ? "" : (m[3] ?? String(++this.groups));
			const of = this.alt();
			this.at++;
			if (m[2]) return { t: "none" };
			return name ? { t: "group", of, name } : of;
		}
		if (c === "[") {
			let end = this.at + 1;
			while (s[end] !== "]") end += s[end] === "\\" ? 2 : 1;
			const source = s.slice(this.at, end + 1);
			this.at = end + 1;
			return this.set(source);
		}
		if (c === "\\") {
			const m =
				/^\\(?:k<([\w$]+)>|([1-9])|([bB])|[pP]\{[^}]*\}|u\{[^}]*\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/.exec(
					s.slice(this.at),
				) as RegExpExecArray;
			this.at += m[0].length;
			if (m[3]) return { t: "none" };
			if (m[1] || m[2]) return { t: "same", name: m[1] ?? m[2] };
			return this.set(m[0]);
		}
		this.at++;
		return c === "^" || c === "$" ? { t: "none" } : this.set(c === "/" ? "\\/" : c);
	}
}

/** Up to `n` different texts a node matches. */
function samples(n: Node, count: number, groups: Map<string, string>): string[] {
	switch (n.t) {
		case "none":
			return [""];
		case "set": {
			const hits = POOL.filter((c) => n.test(c));
			if (hits.length === 0)
				for (let i = 33; i < 0x2ff && hits.length === 0; i++)
					if (n.test(String.fromCharCode(i))) hits.push(String.fromCharCode(i));
			return hits.length > 0 ? hits.slice(0, count) : ["\u2028"];
		}
		case "same":
			return [groups.get(n.name) ?? ""];
		case "group": {
			const all = samples(n.of, count, groups);
			groups.set(n.name, all[0]);
			return all;
		}
		case "alt":
			return n.items.flatMap((i) => samples(i, Math.max(1, Math.ceil(count / 2)), groups)).slice(0, count);
		case "rep":
			return samples(n.of, count, groups).map((s) => s.repeat(n.min));
		case "seq": {
			const parts = n.items.map((i) => samples(i, count, groups));
			return Array.from({ length: count }, (_, k) => parts.map((p) => p[k % p.length] ?? "").join(""));
		}
	}
}

export interface Pump {
	before: string;
	again: string;
	after: string;
}

export function pumpsOf(source: string, flags: string): Pump[] {
	const root = new Parser(source, flags).parse();
	const out = new Map<string, Pump>();
	const add = (before: string, again: string): void => {
		if (again === "") return;
		for (const after of ["", "\n", "\u0001"])
			out.set(JSON.stringify([before, again, after]), { before, again, after });
	};
	const visit = (n: Node, before: string): void => {
		if (n.t === "group") visit(n.of, before);
		else if (n.t === "alt") for (const i of n.items) visit(i, before);
		else if (n.t === "seq") {
			let so = before;
			for (const i of n.items) {
				visit(i, so);
				so += samples(i, 1, new Map())[0] ?? "";
			}
		} else if (n.t === "rep") {
			if (n.max > LONG) {
				for (const s of new Set(samples(n.of, 40, new Map()))) add(before, s);
				for (const s of new Set(samples(n.of, 3, new Map()))) add("", before + s);
			}
			visit(n.of, before);
		}
	};
	visit(root, "");
	for (const s of samples(root, 3, new Map())) {
		add("", s);
		add("", s.slice(0, -1));
	}
	return [...out.values()];
}

/** The text of a pump at about `length` characters. */
export const textOf = (p: Pump, length: number): string =>
	p.before + p.again.repeat(Math.max(1, Math.ceil(length / p.again.length))) + p.after;
