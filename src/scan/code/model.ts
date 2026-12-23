/**
 * A small expression model that Python and JavaScript both map into, so the question "where
 * does this call connect?" is answered once, in `reader.ts`, for both.
 */

export type Expr =
	/** A string; a non-string part is an interpolated expression. */
	| { t: "text"; parts: (string | Expr)[] }
	| { t: "name"; name: string; pos: number }
	| { t: "attr"; of: Expr; name: string }
	| { t: "index"; of: Expr; key: Expr }
	| Call
	| { t: "list"; items: Expr[] }
	/** An entry without a key is a spread. */
	| { t: "dict"; entries: { key?: Expr; value: Expr }[] }
	| { t: "sum"; left: Expr; right: Expr }
	/** `a or b`, `a ?? b`, `c ? a : b`: any of them. */
	| { t: "either"; items: Expr[] }
	| { t: "spread"; of: Expr }
	/** A number, boolean, null, or function: never a destination. */
	| { t: "plain"; text: string }
	| { t: "opaque" };

export interface Call {
	t: "call";
	fn: Expr;
	args: Expr[];
	named: Map<string, Expr>;
	pos: number;
}

export const NOTHING: Expr = { t: "opaque" };

export interface ImportFact {
	/** The name it binds; absent for `import './x'`. */
	local?: string;
	/** The module, and the path to what is bound inside it: `urllib` + `.request.urlopen`. */
	root: string;
	rest: string;
	pos: number;
}

export interface FunctionFact {
	name?: string;
	params: { name: string; fallback?: Expr }[];
	/** Offsets of the whole function: the scope of its parameters and variables. */
	from: number;
	to: number;
}

export interface BindFact {
	name: string;
	expr: Expr;
	pos: number;
	/** Assigned from an inner scope (`global X`), so it holds everywhere. */
	wide?: boolean;
}

/** One use of a name, with the longest `a.b(c).d` chain it starts. */
export interface Ref {
	chain: Expr;
	/** `assigned`: bound to a name, which is followed. `harmless`: a type, an except clause, a comparison. */
	context: "assigned" | "harmless" | "used";
	/** The plain function it is an argument of, as in `f(session, url)`. */
	passedTo?: string;
	pos: number;
}

export interface ModuleFact {
	/** As the code names it: `./a`, `@/lib/a`, or `a.b` and `..a` in Python. */
	module: string;
	/** Python: a name taken from that module, which is a file of its own if there is one. */
	member?: string;
	pos: number;
	/** Without it the code can't be said to have been read. */
	required: boolean;
}

/** What a language adapter reads out of one source file. */
export interface Facts {
	imports: ImportFact[];
	/** Modules it loads that may be files of the project. */
	files: ModuleFact[];
	binds: BindFact[];
	/** `xs.append(v)`, `xs.push(v)`, `xs += […]`: more items for a list. */
	grows: { name: string; items: Expr; pos: number }[];
	functions: FunctionFact[];
	calls: Call[];
	/** Full URLs lying in strings outside text that is only printed or compared. */
	urls: { text: string; pos: number }[];
	/** Every use of these names. */
	refs(names: ReadonlySet<string>): Ref[];
	/** Parts of the file the grammar could not parse. */
	broken: boolean;
}
