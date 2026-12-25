/**
 * PowerShell read as the shell commands it amounts to, so every check that reads Bash reads it too:
 * `Remove-Item -Recurse x` is `rm -r x`, and `python x.py` is itself. It is an allowlist: a cmdlet, option
 * or piece of syntax not written down here leaves all of the code unread, and the person is asked.
 *
 * What it writes is for the reader only and never run. A value nobody can tell is an unset variable.
 */

import { OPAQUE } from "../sites/normalize.ts";
import type { Arg } from "./argv.ts";
import { words } from "./values.ts";

/** Thrown for anything not understood. */
class Unread extends Error {}
const giveUp = (): never => {
	throw new Unread();
};

const MAX_CODE = 200_000;
const MAX_NESTED = 40;
const MAX_MADE = 1_000_000;
const MAX_TERMS = 1000;

export const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
/** A value nobody can tell, written in a form no script or environment can set. */
export const ANYTHING = '"${(e)x}"';

/** A piece of a word: plain text, or shell text for a value. */
type Part = { text: string } | { shell: string; of?: string /** The variable it is. */ };
type Item = Part[];

const literal = (w: Item | undefined): string | undefined =>
	w?.every((p) => "text" in p) ? w.map((p) => ("text" in p ? p.text : "")).join("") : undefined;
/** Neighbouring pieces of text as one. */
function joined(w: Item): Item {
	const out: Item = [];
	for (const p of w) {
		const last = out[out.length - 1];
		if (last && "text" in last && "text" in p) out[out.length - 1] = { text: last.text + p.text };
		else out.push(p);
	}
	return out;
}
const shell = (w: Item): string => w.map((p) => ("text" in p ? quoted(p.text) : p.shell)).join("") || "''";
const unknown: Item = [{ shell: ANYTHING }];

const PROVIDER = /^\w{2,}:(?!\/\/)|::/;
const textAt = (w: Item, i: number): string =>
	w[i] && "text" in w[i] ? (w[i] as { text: string }).text : "";

/** A path given to a cmdlet: `~` and wildcards count there even in quotes. */
function pathOf(w: Item, wild = true): string {
	const start = w[0] && "text" in w[0] ? w[0].text : "";
	// `HKCU:\x`, `Env:x`, `FileSystem::x`: not a file, or not one that can be told.
	if (PROVIDER.test(start) || (w[0] && "shell" in w[0] && /^:/.test(textAt(w, 1)))) giveUp();
	if (wild && w.some((p) => "text" in p && p.text.includes("["))) giveUp();
	return (
		w
			.map((p, i) => {
				if (!("text" in p)) return p.shell;
				let { text } = p;
				let out = "";
				if (i === 0 && /^~(?=[\\/]|$)/.test(text)) {
					out = "~";
					text = text.slice(1).replaceAll("\\", "/");
				}
				for (const piece of wild ? text.split(/([*?])/) : [text])
					if (piece !== "") out += piece === "*" || piece === "?" ? piece : quoted(piece);
				return out;
			})
			.join("") || "''"
	);
}

interface Given {
	/** `-Name`, in lower case, without the dash. */
	name?: string;
	/** `-Name` as typed. */
	typed?: string;
	/** `-Name:value` */
	joined?: boolean;
	/** The commas between the items have spaces next to them. */
	apart?: boolean;
	items: Item[];
}

/** One stage of a pipeline: shell text, or a value when it is only an expression. */
interface Stage {
	shell: string;
	value?: Item[];
}

const ALIASES: Record<string, string> = Object.fromEntries(
	`gci,dir,ls=get-childitem gc,cat,type=get-content gi=get-item gp=get-itemproperty gl,pwd=get-location rvpa=resolve-path
	gps,ps=get-process gsv=get-service gcm=get-command gm=get-member gv=get-variable gdr=get-psdrive gcim=get-ciminstance
	select=select-object sls=select-string where,?=where-object sort=sort-object group=group-object measure=measure-object
	compare,diff=compare-object foreach,%=foreach-object ft=format-table fl=format-list fw=format-wide oh=out-host
	write,echo=write-output sl,cd,chdir=set-location pushd=push-location popd=pop-location ri,rm,del,erase,rd,rmdir=remove-item
	cp,copy,cpi=copy-item mv,move,mi=move-item ren,rni=rename-item ni=new-item md=mkdir sc=set-content ac=add-content
	clc=clear-content tee=tee-object epcsv=export-csv saps,start=start-process spps,kill=stop-process sleep=start-sleep
	iwr,wget,curl=invoke-webrequest irm=invoke-restmethod iex=invoke-expression clear,cls=clear-host`
		.split(/\s+/)
		.flatMap((s) => {
			const at = s.lastIndexOf("=");
			return s
				.slice(0, at)
				.split(",")
				.map((a) => [a, s.slice(at + 1)]);
		}),
);
/** Cmdlets that look at the files or things they are given. */
const LOOKS = words(
	`get-childitem get-item get-itemproperty get-itempropertyvalue test-path get-filehash get-process get-service get-command
	get-help get-variable get-psdrive get-volume get-host get-acl get-culture get-executionpolicy get-module get-random
	get-timezone get-uptime get-history get-alias`,
);
/** Cmdlets that only shape what a pipeline brings them. */
const SHAPES = words(
	`select-object where-object sort-object group-object measure-object compare-object foreach-object format-table format-list
	format-wide format-hex out-string out-host out-null out-default convertto-json convertfrom-json convertto-csv
	convertfrom-csv get-member get-unique join-string measure-command`,
);
const SAYS = words(
	"write-output write-host write-error write-warning write-verbose write-information write-debug",
);
/** Properties `ForEach-Object Name` may read; any other word there could be a method. */
const PROPERTIES = words(
	"name fullname basename extension directory directoryname length count path id value key line lastwritetime version source",
);
/** Variables PowerShell sets itself, or that change how it reads commands. */
const AUTOMATIC = words(
	`_ psitem home pwd null true false args input host error this matches psscriptroot pscommandpath myinvocation
	psdefaultparametervalues ofs pshome profile executioncontext psboundparameters pscmdlet`,
);
const MOVES = /^(?:cd|pushd|popd)(?: |$)/;
const NUMBER = /[-+]?(?:0x[\da-f]+|\d+(?:\.\d+)?)(?:[kmgtp]b|[ldu])?(?=\.\.|[\s;|&)}\],+*/%<>-]|$)/iy;
const SAFE_METHODS = words(
	"tostring trim trimend trimstart split tolower toupper startswith endswith contains indexof substring equals gettype padleft padright",
);
const KEYWORDS = words(
	`for do switch function filter param class enum using begin process end trap data dynamicparam workflow configuration
	until in elseif else catch finally parallel sequence inlinescript`,
);
/** Shell builtins that mean something else, or nothing, in PowerShell. */
const NOT_HERE = words(
	`set export eval source exec alias unalias command builtin trap declare local readonly typeset unset read shift
	test time function let printf env true false exit return history h r`,
);
/** The verbs of cmdlets: `Verb-Noun` that is not listed above is not read. */
const CMDLET =
	/^(?:add|approve|assert|backup|block|build|checkpoint|clear|close|compare|complete|compress|confirm|connect|convert|convertfrom|convertto|copy|debug|deny|deploy|disable|disconnect|dismount|edit|enable|enter|exit|expand|export|find|foreach|format|get|grant|group|hide|import|initialize|install|invoke|join|limit|lock|measure|merge|mount|move|new|open|optimize|out|ping|pop|protect|publish|push|read|receive|redo|register|remove|rename|repair|request|reset|resize|resolve|restart|restore|resume|revoke|save|search|select|send|set|show|skip|sort|split|start|step|stop|submit|suspend|switch|sync|tee|test|trace|unblock|undo|uninstall|unlock|unprotect|unpublish|unregister|update|use|wait|watch|where|write)-[a-z]+$/;
const OTHER_ALIASES = words(
	"ii icm sasv nsn etsn exsn iex ipmo sal nal rsn gsn gwmi iwmi rwmi swmi asnp trcm ise sbp ebp gbp gjb sajb rcjb rjb spjb wjb rujb sujb ipal epal ipcsv sp rp cli clp cpp mp rnp si sv nv rv clv ndr rdr gal epsn gsnp rsnp ihy ghy clhy rmo nmo gmo npssc rbp dbp spsv rcsn cnsn dnsn ogv lp gcs gpv cvpa fhx cfs fc ipsn man shcm gu gin gtz stz scb gcb gerr mount",
);

interface Shared {
	/** What the code gave its variables: the text, or null when it isn't known. */
	vars: Map<string, string | null>;
	/** Another script ran in this session and may have set anything. */
	changed: boolean;
}

class Code {
	private i = 0;
	private depth = 0;
	/** Commands inside the values of the pipeline being read: they run first, whatever becomes of the value. */
	private before: string[] = [];
	/** Commands in its blocks. */
	private after: string[] = [];
	/** The value of the statement last read, when it was only a value. */
	private only: Item[] | undefined;
	private made = 0;

	constructor(
		private readonly s: string,
		private readonly shared: Shared = { vars: new Map(), changed: false },
	) {}

	/** Text inside this code that is code of its own. */
	private inner<T>(text: string, read: (c: Code) => T): T {
		const c = new Code(text, this.shared);
		c.depth = this.depth + 1;
		if (c.depth > MAX_NESTED) giveUp();
		const out = read(c);
		this.before.push(...c.before);
		return out;
	}

	all(): string {
		return this.statements("");
	}

	// ── text ──────────────────────────────────────────────────────────────────────────────────

	private has(text: string): boolean {
		return this.s.startsWith(text, this.i);
	}
	private match(re: RegExp): RegExpExecArray | undefined {
		re.lastIndex = this.i;
		const m = re.exec(this.s);
		if (m) this.i += m[0].length;
		return m ?? undefined;
	}
	private blank(lines = false): void {
		for (;;) {
			const c = this.s[this.i];
			if (c === " " || c === "\t" || (c === "\r" && !lines)) this.i++;
			else if (lines && (c === "\n" || c === "\r")) this.i++;
			else if (c === "`" && /^`\r?\n/.test(this.s.slice(this.i, this.i + 3)))
				this.i += this.s[this.i + 1] === "\r" ? 3 : 2;
			else if (c === "#") {
				const end = this.s.indexOf("\n", this.i);
				this.i = end === -1 ? this.s.length : end;
			} else if (this.has("<#")) {
				const end = this.s.indexOf("#>", this.i);
				if (end === -1) giveUp();
				this.i = end + 2;
			} else return;
		}
	}
	private expect(c: string): void {
		this.blank(true);
		if (this.s[this.i] !== c) giveUp();
		this.i++;
	}
	private ends(): boolean {
		return this.i >= this.s.length || /[;\n|)}&]/.test(this.s[this.i]);
	}

	// ── statements ────────────────────────────────────────────────────────────────────────────

	private statements(end: string): string {
		if (++this.depth > MAX_NESTED) giveUp();
		const out: string[] = [];
		let value: Item[] | undefined;
		for (;;) {
			this.blank(true);
			const c = this.s[this.i];
			if (c === ";") this.i++;
			else if (c === undefined || c === end) {
				if ((c ?? "") !== end) giveUp();
				if (c) this.i++;
				break;
			} else {
				this.only = undefined;
				out.push(this.statement());
				value = this.only;
				this.blank();
				if (!(this.i >= this.s.length || /[;\n]/.test(this.s[this.i]) || this.s[this.i] === end)) giveUp();
			}
		}
		this.depth--;
		this.only = out.length === 1 ? value : undefined;
		const text = out.filter(Boolean).join("\n") || ":";
		// Commands inside values are written out twice, so deep nesting adds up.
		this.made += text.length;
		if (this.made > MAX_MADE) giveUp();
		return text;
	}

	/** `(…)` and `$(…)`, past the opening bracket: the value, with what it runs put before the pipeline. */
	private group(): Item[] {
		const { before, after } = this;
		this.before = [];
		this.after = [];
		const text = this.statements(")");
		const value = this.only;
		this.only = undefined;
		this.before = before;
		this.after = after;
		if (!value || text.includes("\n") || /\s>/.test(text)) this.before.push(text);
		return value ?? [[{ shell: `"$(${text}\n)"` }]];
	}

	private body(): string {
		this.expect("{");
		return this.statements("}");
	}
	private condition(): string {
		this.expect("(");
		return `{ ${this.statements(")")}\n}`;
	}
	/** The next word, when it is `name`. */
	private keyword(name: string): boolean {
		const at = this.i;
		this.blank(true);
		if (this.match(/[a-z]+(?![\w-])/iy)?.[0].toLowerCase() === name) return true;
		this.i = at;
		return false;
	}

	private statement(): string {
		if (this.match(/if(?=\s*\()/iy)) {
			let out = `if ${this.condition()}; then\n${this.body()}`;
			while (this.keyword("elseif")) out += `\nelif ${this.condition()}; then\n${this.body()}`;
			if (this.keyword("else")) out += `\nelse\n${this.body()}`;
			return this.noValue(`${out}\nfi`);
		}
		if (this.match(/while(?=\s*\()/iy))
			return this.noValue(`while ${this.condition()}; do\n${this.body()}\ndone`);
		if (this.match(/foreach(?=\s*\()/iy)) {
			this.expect("(");
			this.blank(true);
			const name = this.match(/\$(\w+)/y)?.[1] ?? giveUp();
			if (!this.keyword("in")) giveUp();
			this.blank(true);
			const { before, after } = this;
			this.before = [];
			this.after = [];
			const over = this.pipeline();
			const first = [...this.before, ...(over.value ? [] : [over.shell]), ...this.after];
			this.before = before;
			this.after = after;
			this.expect(")");
			const items = over.value ? over.value.map(shell).join(" ") : ANYTHING;
			const own = this.names(name, null);
			return this.noValue([...first, `for ${own} in ${items}; do\n${this.body()}\ndone`].join("\n"));
		}
		if (this.match(/try(?=\s*\{)/iy)) {
			// Any of it may be left out.
			const out = [maybe(this.body())];
			while (this.keyword("catch")) {
				this.blank(true);
				while (this.match(/\[[\w.]+\]\s*,?\s*/y));
				out.push(maybe(this.body()));
			}
			if (this.keyword("finally")) out.push(this.body());
			return this.noValue(out.join("\n"));
		}
		if (this.match(/(?:break|continue)(?![\w-])/iy)) return ":";
		// What follows is still read: nothing here says whether this was reached.
		if (this.match(/(?:return|throw|exit)(?![\w-])/iy)) {
			this.blank();
			return this.ends() ? ":" : this.whole();
		}
		if (this.match(/(?:\[CmdletBinding\(\)\]\s*)?param(?=\s*\()/iy)) return this.noValue(this.parameters());
		const word = /[a-z]+(?![\w-])/iy;
		word.lastIndex = this.i;
		if (KEYWORDS.has(word.exec(this.s)?.[0].toLowerCase() ?? "")) giveUp();
		const set = this.assignment();
		return set === undefined ? this.whole() : this.noValue(set);
	}

	/** What the last branch or block came to is not what the whole statement does. */
	private noValue(text: string): string {
		this.only = undefined;
		return text;
	}

	/** `param([string]$Name = "x")`: variables whose values come from outside. */
	private parameters(): string {
		const { before, after } = this;
		this.before = [];
		this.after = [];
		const out: string[] = [];
		this.expect("(");
		for (;;) {
			this.blank(true);
			if (this.match(/\)/y)) break;
			while (this.match(/\[[\w.]+(?:\[\]|\([^()[\]{}]*\))?\]\s*/y));
			const name = this.match(/\$(\w+)/y)?.[1] ?? giveUp();
			this.blank(true);
			if (this.match(/=/y)) {
				this.blank(true);
				this.operand();
				this.blank(true);
			}
			out.push(`${this.names(name, null)}=${ANYTHING}`);
			if (!this.match(/,/y) && !this.has(")")) giveUp();
		}
		const text = [...this.before, ...this.after, ...out].join("\n");
		this.before = before;
		this.after = after;
		return text;
	}

	/** Note what a variable is given, and get its name in the shell. */
	private names(name: string, value: string | null): string {
		const own = name.toLowerCase();
		if (AUTOMATIC.has(own)) giveUp();
		const { vars } = this.shared;
		vars.set(own, vars.has(own) ? null : value);
		return `ps_${own}`;
	}

	/** One pipeline, with what runs inside its values before it and what its blocks run after it. */
	private one(): { text: string; value?: Item[] } {
		const { before, after } = this;
		this.before = [];
		this.after = [];
		const p = this.pipeline();
		const text = [...this.before, p.shell, ...this.after].join("\n");
		this.before = before;
		this.after = after;
		return { text, value: p.value };
	}

	/** Pipelines, and the `&&` and `||` between them. */
	private whole(): string {
		const first = this.one();
		let { text } = first;
		for (;;) {
			this.blank();
			const op = this.match(/&&|\|\|/y);
			if (!op) break;
			first.value = undefined;
			text = `{ ${text}\n} ${op[0]} { ${this.one().text}\n}`;
			this.made += text.length;
			if (this.made > MAX_MADE) giveUp();
		}
		this.only = first.value;
		return text;
	}

	private assignment(): string | undefined {
		const m = this.match(/\$(?:\{([\w:]+)\}|(\w+(?::\w+)?))\s*(\+\+|--|[-+*/]?=(?!=))\s*/y);
		if (!m) return undefined;
		const [scope, own] = scoped(m[1] ?? m[2]);
		const step = /^(?:\+\+|--)$/.test(m[3]);
		const { before, after } = this;
		this.before = [];
		this.after = [];
		const v: Stage = step ? { shell: ":" } : this.pipeline();
		this.blank();
		if (this.has("&&") || this.has("||")) giveUp();
		const item = m[3] === "=" && v.value?.length === 1 ? v.value[0] : unknown;
		const text = literal(item) ?? null;
		// `$p = 'Env:X'` makes `$p` something other than a file.
		if (text !== null && PROVIDER.test(text)) giveUp();
		const out = [...this.before, ...(v.value ? [] : [v.shell]), ...this.after];
		this.before = before;
		this.after = after;
		if (scope === "env") {
			// `$HOME` and the current folder don't follow these, as they would in a shell.
			if (/^(?:home|pwd|oldpwd|cdpath|ifs|\d.*)$/i.test(own)) giveUp();
			out.push(`export ${own.toUpperCase()}=${shell(item)}`);
		} else if (own.toLowerCase() !== "null") out.push(`${this.names(own, text)}=${shell(item)}`);
		return out.join("\n");
	}

	private pipeline(): Stage {
		const stages: Stage[] = [];
		do {
			this.blank(true);
			stages.push(this.stage(stages.at(-1)));
			this.blank();
		} while (!this.has("||") && this.match(/\|/y));
		if (this.has("&") && !this.has("&&")) giveUp();
		const [first, ...rest] = stages;
		if (rest.length === 0) return first;
		// A folder change stays, though it would not in a shell's pipeline.
		if (MOVES.test(first.shell) && rest.every((r) => r.shell === "cut")) return { shell: first.shell };
		// So does anything `Invoke-Expression` does.
		if (stages.some((r) => MOVES.test(r.shell) || r.shell.startsWith("{ "))) giveUp();
		return {
			shell: stages
				// Each value is a line of its own to the next command.
				.map((r, i) => (i + 1 < stages.length ? r.shell.replace(/^echo /, "printf '%s\\n' ") : r.shell))
				.join(" | "),
		};
	}

	private stage(from: Stage | undefined): Stage {
		const c = this.s[this.i];
		if (c === undefined) giveUp();
		const call = this.match(/&(?!&)\s*|\.(?=\s)\s*/y);
		NUMBER.lastIndex = this.i;
		if (!call && (/["'$([@!+-]/.test(c) || NUMBER.test(this.s))) {
			const value = this.expression();
			const to = this.redirects();
			const echo = `echo ${value.map(shell).join(" ")}${to}`;
			return to || from ? { shell: echo } : { shell: echo, value };
		}
		if (call && this.has("{")) {
			this.after.push(maybe(this.body()));
			return { shell: "cut" };
		}
		return { shell: this.command(call !== undefined, from) };
	}

	private redirects(): string {
		let out = "";
		for (;;) {
			this.blank();
			const m = this.match(/([1-6*]?)(>>?)(&1)?/y);
			if (!m) return out;
			if (m[3]) continue;
			this.blank();
			const target = this.item();
			const to = literal(target) === "" ? "/dev/null" : pathOf(target, false);
			out += ` ${m[1] === "*" ? "&" : m[1] === "1" ? "" : m[1]}${m[2]} ${to}`;
		}
	}

	// ── words ─────────────────────────────────────────────────────────────────────────────────

	/** One word of a command line. */
	private item(): Item {
		const c = this.s[this.i];
		if (c === "'" || c === '"') {
			const w = this.string();
			if (!this.wordEnds()) giveUp();
			return w;
		}
		if (c === "(" || (c === "@" && /['"(]/.test(this.s[this.i + 1] ?? ""))) {
			const w = this.operand();
			if (!this.wordEnds()) giveUp();
			return w.length === 1 ? w[0] : unknown;
		}
		if (c === "@" || c === "{" || this.has("--%")) giveUp();
		const out: Item = [];
		const first = this.i;
		for (;;) {
			const x = this.s[this.i];
			if (x === undefined || /[\s;|&(){}<>,]/.test(x)) break;
			if (x === OPAQUE) {
				out.push(...unknown);
				this.i++;
			} else if (x === "'" || x === '"') out.push(...this.string());
			else if (x === "`") {
				out.push({ text: this.s[this.i + 1] ?? giveUp() });
				this.i += 2;
			} else if (x === "$") {
				const whole = this.i === first;
				out.push(...this.variable());
				// `$x.Name` is a property only at the start of a word.
				if (whole && this.postfix()) out.splice(0, out.length, ...unknown);
			} else {
				out.push({ text: x });
				this.i++;
			}
		}
		if (this.has("(") || this.has("{") || this.i === first) giveUp();
		return joined(out);
	}
	private wordEnds(): boolean {
		return this.i >= this.s.length || /[\s;|&)}<>,]/.test(this.s[this.i]);
	}

	private string(): Item {
		const here = this.match(/@(["'])[ \t]*\r?\n/y);
		if (here) {
			const end = here[1] === "'" ? /\r?\n'@/g : /\r?\n"@/g;
			// The first line may be the last.
			end.lastIndex = this.i - 1;
			const m = end.exec(this.s);
			if (!m) return giveUp();
			const text = this.s.slice(this.i, Math.max(this.i, m.index));
			this.i = m.index + m[0].length;
			return here[1] === "'" ? plainText(text) : this.inner(text, (c) => c.expandable());
		}
		const q = this.s[this.i++];
		if (q === "'") {
			let text = "";
			for (;;) {
				const end = this.s.indexOf("'", this.i);
				if (end === -1) return giveUp();
				text += this.s.slice(this.i, end);
				this.i = end + 1;
				if (this.s[this.i] !== "'") return plainText(text);
				text += "'";
				this.i++;
			}
		}
		if (q !== '"') giveUp();
		const w = this.expandable('"');
		this.i++;
		return w;
	}

	/** Text in which `$x` and `$(…)` count, up to `end`. */
	expandable(end?: string): Item {
		const out: Item = [];
		for (;;) {
			const c = this.s[this.i];
			if (c === undefined) return end ? giveUp() : joined(out);
			if (c === end) {
				if (this.s[this.i + 1] !== end) return joined(out);
				out.push({ text: end });
				this.i += 2;
			} else if (c === OPAQUE) {
				out.push(...unknown);
				this.i++;
			} else if (c === "`") {
				const next = this.s[this.i + 1] ?? giveUp();
				if (/[u0abefv]/.test(next)) giveUp();
				out.push({ text: next === "n" ? "\n" : next === "r" ? "\r" : next === "t" ? "\t" : next });
				this.i += 2;
			} else if (this.has("$(")) {
				this.i += 2;
				const value = this.group();
				out.push(...(value.length === 1 ? value[0] : unknown));
			} else if (c === "$" && /[\w{?^$]/.test(this.s[this.i + 1] ?? "")) out.push(...this.variable());
			else {
				out.push({ text: c });
				this.i++;
			}
		}
	}

	private variable(): Item {
		if (this.has("$(")) {
			this.i += 2;
			const value = this.group();
			return value.length === 1 ? value[0] : unknown;
		}
		if (this.match(/\$[?^$]/y)) return unknown;
		const m = this.match(/\$(?:\{([\w:]+)\}|(\w+(?::\w+)?))/y);
		if (!m) return giveUp();
		const [scope, name] = scoped(m[1] ?? m[2]);
		if (scope === "env" && (this.shared.changed || /^(?:home|pwd|\d.*)$/i.test(name))) return unknown;
		if (scope === "env") return [{ shell: `"\${${name.toUpperCase()}}"` }];
		switch (name.toLowerCase()) {
			case "null":
				return [{ text: "" }];
			case "true":
			case "false":
				return [{ text: name }];
			case "home":
			case "pwd":
				return [{ shell: `"$${name.toUpperCase()}"` }];
			case "psscriptroot":
				return [{ shell: '"$(dirname "$0")"' }];
			case "pscommandpath":
				return [{ shell: '"$0"' }];
		}
		// One this code never set, `$_` included.
		const own = name.toLowerCase();
		return this.shared.vars.has(own) ? [{ shell: `"\${ps_${own}}"`, of: own }] : unknown;
	}

	/** `.Name`, `[0]` and harmless methods after a value. True when there were any. */
	private postfix(): boolean {
		let any = false;
		for (;;) {
			const m = this.match(/\??\.(\w+)(\()?/y);
			if (m) {
				if (m[2]) {
					if (!SAFE_METHODS.has(m[1].toLowerCase())) giveUp();
					this.blank(true);
					if (!this.match(/\)/y)) {
						this.expression();
						this.expect(")");
					}
				}
			} else if (this.has("[")) {
				this.i++;
				this.expression();
				this.expect("]");
			} else if (this.has("::")) giveUp();
			else return any;
			any = true;
		}
	}

	// ── expressions ───────────────────────────────────────────────────────────────────────────

	/** One value, or the several a comma joins. */
	private expression(): Item[] {
		if (++this.depth > MAX_NESTED) giveUp();
		const out: Item[] = [];
		let known = true;
		let terms = 0;
		for (;;) {
			let one = this.operand();
			for (;;) {
				this.blank();
				const op = this.match(/-[a-z]+(?![\w-])|[+*/%]|-(?=[\s\d$(])|\.\./iy);
				if (!op) break;
				if (++terms > MAX_TERMS) giveUp();
				this.blank(true);
				if (this.has("{")) giveUp();
				const next = this.operand();
				one =
					op[0] === "+" && one.length === 1 && next.length === 1
						? [joined([...one[0], ...next[0]])]
						: [unknown];
			}
			if (one.length !== 1) known = false;
			out.push(...one);
			this.blank();
			if (!this.match(/,\s*/y)) break;
			known = true;
		}
		this.depth--;
		return known || out.length > 0 ? out : [unknown];
	}

	private operand(): Item[] {
		this.blank();
		// `-not x`, `!x`, `-split x`, `[int]x`.
		if (
			this.match(
				/!\s*|-(?:not|split|join|bnot)\s+|\[(?:int|long|string|double|bool|datetime|array|string\[\])\]\s*/iy,
			)
		) {
			this.operand();
			return [unknown];
		}
		const c = this.s[this.i];
		let value: Item[];
		if (c === "'" || c === '"' || /^@["']/.test(this.s.slice(this.i, this.i + 2))) value = [this.string()];
		else if (c === "$") value = [this.variable()];
		else if (this.has("(") || this.has("@(")) {
			this.i += c === "@" ? 2 : 1;
			this.blank(true);
			value = this.match(/\)/y) ? [] : this.group();
		} else {
			const n = this.match(NUMBER);
			if (!n) return giveUp();
			value = [[{ text: n[0] }]];
		}
		return this.postfix() ? [unknown] : value;
	}

	// ── commands ──────────────────────────────────────────────────────────────────────────────

	private command(called: boolean, from: Stage | undefined): string {
		const name = this.item();
		const typed = literal(name);
		const lower = typed?.toLowerCase() ?? "";
		const cmdlet = Object.hasOwn(ALIASES, lower) ? ALIASES[lower] : lower;
		const blocks: string[] = [];
		const given: Given[] = [];
		let to = "";
		for (;;) {
			to += this.redirects();
			if (this.ends()) break;
			if (this.has("{")) {
				if (!SHAPES.has(cmdlet)) giveUp();
				blocks.push(this.body());
				continue;
			}
			const p = this.match(/-([a-z?]\w*)(?:(:)|(?=[\s;|&)}]|$))/iy);
			if (p) {
				given.push({ name: p[1].toLowerCase(), typed: `-${p[1]}`, joined: p[2] === ":", items: [] });
				if (p[2] === ":") this.blank();
				else continue;
			}
			const items = [this.item()];
			this.blank();
			let apart = false;
			for (let at = this.i; this.match(/,\s*/y); at = this.i) {
				apart ||= this.i - at > 1 || /\s/.test(this.s[at - 1]);
				items.push(this.item());
				this.blank();
			}
			if (p) Object.assign(given[given.length - 1], { items, apart });
			else given.push({ items, apart });
		}
		this.after.push(...blocks.map(maybe));
		return this.asShell(name, typed, cmdlet, called, given, from) + to;
	}

	private asShell(
		name: Item,
		typed: string | undefined,
		cmdlet: string,
		called: boolean,
		given: Given[],
		from: Stage | undefined,
	): string {
		const piped = from !== undefined;
		const args = (): string =>
			given
				.flatMap((g) => [
					...(g.name === undefined ? [] : [quoted(`-${g.name}`)]),
					...g.items.map((w) => shell(w)),
				])
				.join(" ");
		if (typed === undefined || typed === "") {
			// `$py = ".venv\Scripts\python.exe"; & $py x.py`: a program, and not a cmdlet's name.
			const [part] = name;
			const held =
				name.length === 1 && "shell" in part && part.of ? this.shared.vars.get(part.of) : undefined;
			const end = textAt(name, name.length - 1);
			if (!/[\\/][^\\/]+$/.test(held ?? end) || /\.ps1$/i.test(held ?? end)) giveUp();
			return `${shell(name)} ${this.raw(given)}`;
		}
		// `-OutVariable x` sets `$x`.
		if (
			(SAYS.has(cmdlet) || SHAPES.has(cmdlet) || LOOKS.has(cmdlet) || cmdlet === "get-content") &&
			given.some((g) => g.name && /^(?:[oewip]v|outv|errorv|warningv|informationv|pipelinev)/.test(g.name))
		)
			giveUp();
		if (SAYS.has(cmdlet)) return `echo ${args()}`;
		if (SHAPES.has(cmdlet)) {
			if (
				cmdlet === "foreach-object" &&
				given.some((g) => g.items.some((w) => !PROPERTIES.has(literal(w)?.toLowerCase() ?? "")))
			)
				giveUp();
			return "cut";
		}
		if (LOOKS.has(cmdlet) || cmdlet === "get-content") {
			// Another computer: `-ComputerName`, `-c`, `-CimSession`.
			if (given.some((g) => g.name && /^(?:c(?!ontent)|session|online)/.test(g.name))) giveUp();
			const all = given.flatMap((g) => g.items);
			if (all.some((w) => (literal(w) ?? "").includes("::"))) giveUp();
			if (all.length > 0 && all.every((w) => /^(?:env|variable):/i.test(literal(w) ?? ""))) return "env";
			const paths = all.filter((w) => !PROVIDER.test(literal(w) ?? ""));
			// Paths given as text: `'x' | Get-Content`.
			if (paths.length === 0 && from?.shell.startsWith("echo ")) giveUp();
			if (cmdlet === "get-content" && paths.length === 0 && from) {
				// `gci x | gc` reads what is in `x`.
				if (!/^file(?: |$)/.test(from.shell) || /[|>\n]/.test(from.shell)) giveUp();
				return `cat ${from.shell.slice(5) || "./*"}`;
			}
			return [cmdlet === "get-content" ? "cat" : "file", ...paths.map((w) => pathOf(w, false))].join(" ");
		}
		const known = Object.hasOwn(CMDLETS, cmdlet) ? CMDLETS[cmdlet] : undefined;
		// PowerShell 7 has no `curl` or `wget` of its own, so options say which one is meant.
		if (known && !(/^(?:curl|wget)$/i.test(typed) && given.some((g) => g.name && g.name.length < 3)))
			return known(new Bound(given, piped, (code) => this.inner(code, (c) => c.all())));
		const own = typed.toLowerCase();
		// `Microsoft.PowerShell.Management\Remove-Item`, and `.\get-content`, which is a script here.
		if (/[\\/][a-z]+-[a-z]+$/.test(own) || /(?:^|[\\/])sort(?:\.exe)?$/.test(own)) giveUp();
		if (CMDLET.test(own) || OTHER_ALIASES.has(own) || (NOT_HERE.has(own) && !called)) giveUp();
		if (NOT_HERE.has(own) || /[*?[\]]/.test(own)) giveUp();
		if (/\.ps1$/.test(own)) {
			// It runs in this session: it may move, and set anything.
			this.shared.vars.clear();
			this.shared.changed = true;
			this.after.push(maybe(`cd ${ANYTHING}`));
		}
		if (/\.ps1$/.test(own)) return `pwsh -File ${pathOf(name, false)} ${this.raw(given)}`;
		return `${pathOf(name, false)} ${this.raw(given)}`;
	}

	/** Arguments of a program, spelled as they were typed. */
	private raw(given: Given[]): string {
		return given
			.flatMap(({ typed, joined, items, apart }) => {
				// `--ext .ts,.tsx` is one argument to a program.
				if (items.length > 1 && apart) giveUp();
				const values = items.length > 1 ? [items.map(shell).join("','")] : items.map(shell);
				if (typed === undefined) return values;
				return joined ? [`${quoted(`${typed}:`)}${values.join(" ")}`] : [quoted(typed), ...values];
			})
			.join(" ");
	}
}

function plainText(text: string): Item {
	return text.split(OPAQUE).flatMap((t, i) => (i > 0 ? [...unknown, { text: t }] : [{ text: t }]));
}

export const maybe = (body: string): string => `if test -n ${ANYTHING}; then\n${body}\nfi`;

/** The drive or scope of a variable, and its name. Only `env:` and the ordinary scopes are known. */
function scoped(name: string): [string, string] {
	const [scope, own] = name.includes(":") ? name.toLowerCase().split(":", 2) : ["", name];
	if (!/^(?:env|global|script|local|private|using)?$/.test(scope) || !/^\w+$/.test(own)) giveUp();
	return [scope, own];
}

// ── cmdlets ───────────────────────────────────────────────────────────────────────────────────

const COMMON = "erroraction warningaction informationaction progressaction".split(" ");
const COMMON_SWITCHES = "verbose debug whatif confirm force passthru".split(" ");
const SHORT: Record<string, string> = {
	ea: "erroraction",
	wa: "warningaction",
	infa: "informationaction",
	vb: "verbose",
	db: "debug",
	wi: "whatif",
	cf: "confirm",
	lp: "literalpath",
	pspath: "literalpath",
};

/** A cmdlet's options by their full names. Any option it doesn't know leaves the code unread. */
class Bound {
	private readonly values = new Map<string, Item[]>();
	constructor(
		private readonly given: Given[],
		readonly piped: boolean,
		/** Reads text the cmdlet runs as code. */
		readonly run: (code: string) => string,
	) {}

	read(positional: string, named = "", switches = ""): this {
		const order = positional.split(" ").filter(Boolean);
		const values = [...order, ...named.split(" ").filter(Boolean), ...COMMON];
		const flags = [...switches.split(" ").filter(Boolean), ...COMMON_SWITCHES];
		const free: Item[][] = [];
		for (let i = 0; i < this.given.length; i++) {
			const g = this.given[i];
			if (g.name === undefined) {
				free.push(g.items);
				continue;
			}
			const all = [...values, ...flags];
			const asked = SHORT[g.name] ?? g.name;
			const hits = all.includes(asked) ? [asked] : all.filter((n) => n.startsWith(asked));
			const own = hits.filter((n) => !COMMON.includes(n) && !COMMON_SWITCHES.includes(n));
			const name = hits.length === 1 ? hits[0] : own.length === 1 ? own[0] : giveUp();
			if (flags.includes(name)) {
				if (!g.joined || !/^false$/i.test(literal(g.items[0]) ?? "")) this.values.set(name, []);
			} else if (g.joined) this.values.set(name, g.items);
			else {
				const next = this.given[++i];
				if (!next || next.name !== undefined) giveUp();
				this.values.set(name, next.items);
			}
		}
		for (const items of free) {
			const name = order.find(
				(n) => !this.values.has(n) && !(n === "path" && this.values.has("literalpath")),
			);
			this.values.set(name ?? giveUp(), items);
		}
		return this;
	}

	has = (name: string): boolean => this.values.has(name);
	one(name: string): Item | undefined {
		const v = this.values.get(name);
		return v && v.length > 1 ? giveUp() : v?.[0];
	}
	many = (name: string): Item[] => this.values.get(name) ?? [];
	/** The files it is given; those a pipeline brings can't be told. */
	paths(name = "path"): string[] {
		const exact = this.values.get("literalpath");
		if (exact) return exact.map((w) => pathOf(w, false));
		const v = this.values.get(name)?.map((w) => pathOf(w));
		return v ?? (this.piped ? [ANYTHING] : giveUp());
	}
	path = (name: string): string => pathOf(this.one(name) ?? giveUp(), false);
}

const FILES = "literalpath include exclude filter";
const write =
	(operator: string, positional: string, named: string, switches = "") =>
	(b: Bound): string => {
		b.read(positional, named, switches);
		const paths = b.paths(positional.split(" ")[0]);
		const value = b.has("value") ? b.one("value") : undefined;
		const how = b.has("append") ? ">>" : operator;
		return paths.map((p) => `cat ${how} ${p}${value ? ` <<< ${shell(value)}` : ""}`).join("\n");
	};
const fetch = (b: Bound): string => {
	b.read(
		"uri",
		"outfile method body useragent contenttype infile proxy timeoutsec maximumredirection maximumretrycount retryintervalsec",
		"usebasicparsing skipcertificatecheck disablekeepalive skiphttperrorcheck",
	);
	const out = ["curl", "-L"];
	if (b.has("skipcertificatecheck")) out.push("-k");
	for (const [name, flag] of [
		["method", "-X"],
		["body", "-d"],
		["proxy", "-x"],
	]) {
		const v = b.has(name) ? b.one(name) : undefined;
		if (v) out.push(flag, shell(v));
	}
	if (b.has("infile")) out.push("-T", b.path("infile"));
	if (b.has("outfile")) out.push("-o", b.path("outfile"));
	return [...out, b.has("uri") ? shell(b.one("uri") ?? unknown) : ANYTHING].join(" ");
};

const CMDLETS: Record<string, (b: Bound) => string> = {
	"remove-item": (b) => {
		b.read("path", FILES, "recurse");
		return `rm ${b.has("recurse") ? "-r " : ""}${b.has("force") ? "-f " : ""}${b.paths().join(" ")}`;
	},
	"copy-item": (b) => {
		b.read("path destination", FILES, "recurse container");
		return `cp -r ${b.paths().join(" ")} ${b.has("destination") ? b.path("destination") : "."}`;
	},
	"move-item": (b) => {
		b.read("path destination", FILES);
		return `mv ${b.paths().join(" ")} ${b.has("destination") ? b.path("destination") : "."}`;
	},
	"rename-item": (b) => {
		b.read("path newname", "literalpath");
		const [from] = b.paths();
		return `mv ${from} "$(dirname ${from})"/${b.path("newname")}`;
	},
	"new-item": (b) => {
		b.read("path", "name itemtype type value target");
		const kind = b.one("itemtype") ?? b.one("type");
		const what = kind ? literal(kind)?.toLowerCase() : "file";
		const name = b.has("name") ? `/${b.path("name")}` : "";
		const paths = (b.has("path") ? b.paths() : name ? ["."] : giveUp()).map((p) => p + name);
		const value = b.one("value") ?? b.one("target");
		if (what && /^d(?:ir|irectory)?$/.test(what)) return `mkdir -p ${paths.join(" ")}`;
		if (b.piped && !value) giveUp();
		if (what === "file")
			return value
				? paths.map((p) => `cat > ${p} <<< ${shell(value)}`).join("\n")
				: `touch ${paths.join(" ")}`;
		if (what && /^(?:symboliclink|junction|hardlink)$/.test(what) && value)
			return `ln -s ${pathOf(value, false)} ${paths[0]}`;
		return giveUp();
	},
	mkdir: (b) => {
		b.read("path", "name");
		return `mkdir -p ${b.paths().join(" ")}`;
	},
	"set-content": write(">", "path value", `${FILES} encoding`, "nonewline asbytestream"),
	"add-content": write(">>", "path value", `${FILES} encoding`, "nonewline asbytestream"),
	"out-file": write(">", "filepath encoding", "literalpath width", "append noclobber nonewline"),
	"export-csv": write(
		">",
		"path delimiter",
		"literalpath encoding",
		"append notypeinformation nti noclobber",
	),
	"clear-content": (b) => {
		b.read("path", FILES);
		return b
			.paths()
			.map((p) => `: > ${p}`)
			.join("\n");
	},
	"tee-object": (b) => {
		b.read("filepath", "literalpath encoding", "append");
		return `tee ${b.paths("filepath").join(" ")}`;
	},
	"select-string": (b) => {
		b.read(
			"pattern path",
			`${FILES} encoding context`,
			"simplematch casesensitive quiet list notmatch allmatches raw",
		);
		return b.has("path") || b.has("literalpath") ? `cat ${b.paths().join(" ")}` : "cut";
	},
	"set-location": (b) => {
		b.read("path", "literalpath");
		return b.has("path") || b.has("literalpath") ? `cd ${b.paths()[0]}` : ":";
	},
	"push-location": (b) => {
		b.read("path", "literalpath");
		return b.has("path") || b.has("literalpath") ? `pushd ${b.paths()[0]}` : giveUp();
	},
	"pop-location": (b) => {
		b.read("");
		return "popd";
	},
	"get-location": (b) => {
		b.read("");
		return "pwd";
	},
	"join-path": (b) => {
		b.read("path childpath", "additionalchildpath", "resolve");
		if (b.has("additionalchildpath")) giveUp();
		return `printf '%s/%s' ${shell(b.one("path") ?? unknown)} ${shell(b.one("childpath") ?? unknown)}`;
	},
	"split-path": (b) => {
		b.read("path", "literalpath", "parent leaf leafbase extension noqualifier qualifier isabsolute resolve");
		if (b.has("leaf")) return `basename ${b.paths()[0]}`;
		return b.has("leafbase") || b.has("extension") || b.has("noqualifier") || b.has("qualifier")
			? "cut"
			: `dirname ${b.paths()[0]}`;
	},
	"resolve-path": (b) => {
		b.read("path", "literalpath", "relative");
		return `realpath ${b.paths().join(" ")}`;
	},
	"convert-path": (b) => {
		b.read("path", "literalpath");
		return `realpath ${b.paths().join(" ")}`;
	},
	"get-date": (b) => {
		b.read("date", "format uformat");
		return "date";
	},
	"get-ciminstance": (b) => {
		b.read("classname", "namespace filter query property");
		return "file";
	},
	"clear-host": () => ":",
	"start-process": (b) => {
		b.read(
			"filepath argumentlist",
			"workingdirectory verb windowstyle redirectstandardoutput redirectstandarderror redirectstandardinput",
			"wait nonewwindow",
		);
		if (b.has("redirectstandardinput")) giveUp();
		const file = b.one("filepath") ?? giveUp();
		const name = literal(file);
		// A program's arguments may come as one string.
		const args = b.many("argumentlist").flatMap((w) => {
			const text = literal(w);
			if (text === undefined) return giveUp();
			return [...text.matchAll(/(?:[^\s"]|"[^"]*")+/g)].map((m) => quoted(m[0].replaceAll('"', "")));
		});
		const verb = b.has("verb") ? literal(b.one("verb"))?.toLowerCase() : "open";
		if (verb !== "open" && verb !== "runas") giveUp();
		const address = name && /^\w{2,}:\/\//.test(name);
		let out = address ? `curl ${quoted(name)}` : `${pathOf(file, false)} ${args.join(" ")}`;
		if (name && /\.ps1$/i.test(name)) out = `pwsh -File ${out}`;
		if (verb === "runas") out = `sudo ${out}`;
		if (b.has("redirectstandardoutput")) out += ` > ${b.path("redirectstandardoutput")}`;
		if (b.has("redirectstandarderror")) out += ` 2> ${b.path("redirectstandarderror")}`;
		return b.has("workingdirectory") ? `(cd ${b.path("workingdirectory")}\n${out}\n)` : out;
	},
	"start-sleep": (b) => {
		b.read("seconds", "milliseconds");
		return "sleep 1";
	},
	"wait-process": (b) => {
		b.read("name", "id timeout");
		return "sleep 1";
	},
	"stop-process": (b) => {
		b.read("id", "name");
		const name = b.one("name");
		return name ? `pkill ${shell(name)}` : `kill ${shell(b.has("id") ? (b.one("id") ?? unknown) : unknown)}`;
	},
	"expand-archive": (b) => {
		b.read("path destinationpath", "literalpath");
		return `unzip ${b.paths()[0]} -d ${b.has("destinationpath") ? b.path("destinationpath") : "."}`;
	},
	"compress-archive": (b) => {
		b.read("path destinationpath", "literalpath compressionlevel", "update");
		return `zip -r ${b.path("destinationpath")} ${b.paths().join(" ")}`;
	},
	"invoke-webrequest": fetch,
	"invoke-restmethod": fetch,
	"invoke-expression": (b) => {
		b.read("command");
		const code = literal(b.one("command"));
		return code === undefined ? giveUp() : `{ ${b.run(code)}\n}`;
	},
};

/** Shell text for PowerShell code, or undefined when any of it is not understood. */
export function fromPowerShell(code: string): string | undefined {
	// PowerShell takes typographic quotes and dashes for the plain ones.
	if (code.length > MAX_CODE || /[\u2013-\u2015\u2018-\u201e]/.test(code)) return undefined;
	try {
		return new Code(code.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n")).all();
	} catch (e) {
		if (e instanceof Unread || e instanceof RangeError) return undefined;
		throw e;
	}
}

/** What `powershell` is given to run by its own arguments. */
export interface PowerShellRun {
	code?: Arg;
	file?: Arg;
	args: Arg[];
}

/** Its options that change nothing about what it reaches; the second kind takes a value. */
const QUIET = /^-(?:nop\w*|noni\w*|nol\w*|noe\w*|sta|mta|nowindow)$/i;
const VALUED = /^-(?:ex\w*|ep|w|win\w*|o|of|outputf\w*|inputf\w*|if|v|version)$/i;

export function powerShellRun(name: string, args: readonly Arg[]): PowerShellRun | undefined {
	let i = 0;
	for (; i < args.length; i++) {
		const t = args[i].text;
		if (VALUED.test(t)) i++;
		else if (!QUIET.test(t)) break;
	}
	const first = args[i]?.text;
	if (first === undefined || first === "-") return undefined;
	const rest = args.slice(i + 1);
	if (/^-f(?:i|il|ile)?$/i.test(first)) return rest[0] ? { file: rest[0], args: rest.slice(1) } : undefined;
	const command = /^-c(?:o|om|omm\w*)?$/i.test(first);
	if (!command && first.startsWith("-")) return undefined;
	// PowerShell 7 takes a bare word for a file, Windows PowerShell for a command.
	if (!command && (name === "pwsh" || args[i].text.endsWith(".ps1")))
		return { file: args[i], args: [...rest] };
	const words = command ? rest : args.slice(i);
	if (words.length === 0 || words[0].text === "-" || words.some((a) => (a.values?.length ?? 1) > 1))
		return undefined;
	return { code: { text: words.map((a) => a.text).join(" ") }, args: [] };
}
