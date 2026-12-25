/**
 * `cmd /c` lines and Windows batch files, read as the shell commands they amount to, like PowerShell
 * (`powershell.ts`). As in cmd, `%X%` is put into a line before the line is read, so its value has to be
 * known: one this text set for certain, one of Windows' own folders, or an argument. Undefined when any of
 * it is not understood, and the person is asked.
 */

import { OPAQUE } from "../sites/normalize.ts";
import type { Arg } from "./argv.ts";
import { ANYTHING, maybe, quoted } from "./powershell.ts";
import { words } from "./values.ts";

class Unread extends Error {}
const giveUp = (): never => {
	throw new Unread();
};

/** A word: its shell form, and its text when all of it is known. */
interface Word {
	shell: string;
	text?: string;
	/** As it was typed, with its quotes. */
	raw: string;
	/** Its text and the shell form of its values, in order. */
	parts: ({ text: string } | { shell: string })[];
	/** The text it ends in. */
	tail: string;
	/** All of it was in quotes. */
	quoted: boolean;
	/** A quote in it is never closed. */
	unclosed?: boolean;
	/** Holds `,`, `;` or `=` outside quotes, which part the arguments of cmd's own commands. */
	parted: boolean;
}
type Token = Word | { op: string };
const isOp = (t: Token): t is { op: string } => "op" in t;

const QUIET = words("rem title color cls setlocal pause ver vol prompt chcp mode exit verify break");
const BUILTIN =
	/^(?:echo|dir|type|del|erase|rd|rmdir|copy|move|ren|rename|md|mkdir|cd|chdir|pushd|popd|mklink|set|start|call|if|for|date|time|path|assoc|ftype|rem|title|color|cls|setlocal|endlocal|pause|ver|vol|prompt|goto|exit|shift|verify|break)(?=$|[\s/\\.:;,+=(])/i;
/** Windows' own folders, which the reader knows. */
const FOLDERS = words(
	"USERPROFILE TEMP TMP APPDATA LOCALAPPDATA PROGRAMFILES PROGRAMDATA SYSTEMROOT WINDIR CD",
);
/** Set by Windows to a plain name, number or date. */
const PLAIN = words("ERRORLEVEL RANDOM DATE TIME USERNAME COMPUTERNAME NUMBER_OF_PROCESSORS OS HOMEDRIVE");
/** Tools whose own batch file keeps what it does to itself. */
const TOOLS = words(
	"npm npx pnpm yarn tsc node python py pip git mvn gradle code dotnet cargo go bun deno uv",
);
/** Characters that would be code once a value is put into a line. */
const CODE = /[&|<>^%!"\r\n]/;
/** Stand-ins for values, in a line whose variables were filled in. */
const SLOT = 0xe100;
const MAX_SLOTS = 2000;
const MAX_CALLS = 40;
/** cmd's own limit on a line. */
const MAX_LINE = 8191;
const MAX_MADE = 1_000_000;

interface Script {
	/** What the file was given; undefined for a `cmd /c` line. */
	args?: readonly string[];
}

class Batch {
	private readonly slots: string[] = [];
	/** What this text set: undefined when the value is not certain. */
	private readonly known = new Map<string, string | undefined>();
	/** Values set on the line or in the block being read, which count from the next one. */
	private pending = new Map<string, string | undefined>();
	private readonly open: ("if" | "group")[] = [];
	/** Lines may be skipped or read twice. */
	private readonly jumps: boolean;
	/** What is being read may not run, or runs in a process of its own. */
	private unsure = false;
	/** Another batch file ran here and may have set anything. */
	private changed = false;
	private moved = false;
	private calls = 0;

	constructor(
		private readonly source: string,
		private readonly script: Script | undefined,
	) {
		if (/[\ue100-\uf8ff]/.test(source) || /enabledelayedexpansion/i.test(source)) giveUp();
		this.jumps = /^[ \t]*:(?![: \t])/m.test(source);
	}

	read(): string {
		const out: string[] = [];
		let made = 0;
		const lines = this.source
			.replace(/^\ufeff/, "")
			.replace(/\r\n?/g, "\n")
			.split("\n");
		for (let i = 0; i < lines.length; i++) {
			let line = lines[i];
			const start = line.trimStart().replace(/^@/, "").trimStart();
			if (start.startsWith(":") || /^rem(?:\s|$)/i.test(start)) {
				if (/\^\s*$/.test(line)) giveUp();
				// A label or comment takes its whole line; `rem x & y` is read, in case `y` runs.
				if (start.startsWith(":") || !start.includes("&")) continue;
			}
			const parts = [line];
			while (continues(line)) {
				parts[parts.length - 1] = line.slice(0, -1);
				if (++i >= lines.length) break;
				line = lines[i];
				parts.push(line);
			}
			this.calls = 0;
			line = this.filled(parts.join(""));
			if (line.length > MAX_LINE) giveUp();
			out.push(this.line(this.tokens(line)));
			made += out[out.length - 1].length;
			if (made > MAX_MADE) giveUp();
			if (this.open.length === 0) {
				for (const [k, v] of this.pending) this.known.set(k, v);
				this.pending = new Map();
			}
		}
		if (this.open.length > 0) giveUp();
		return out.filter(Boolean).join("\n") || ":";
	}

	// ── variables ─────────────────────────────────────────────────────────────────────────────

	private slot(shell: string): string {
		if (this.slots.length >= MAX_SLOTS) giveUp();
		this.slots.push(shell);
		return String.fromCharCode(SLOT + this.slots.length - 1);
	}

	/** The line with its variables put in. */
	private filled(line: string): string {
		const file = this.script !== undefined;
		return line.replace(
			/%%|%(~[a-z]*)?([0-9*])|%([^%\n:]*)(:[^%\n]*)?%|%/gi,
			(all, how: string | undefined, n: string | undefined, name: string | undefined, edit) => {
				if (all === "%%") return file ? "%" : giveUp();
				if (n !== undefined && file) return this.argument(how ?? "", n);
				// cmd drops a `%` that belongs to nothing.
				if (all === "%") return file ? "" : "%";
				if (name === undefined || edit) return giveUp();
				return this.variable(name.toUpperCase());
			},
		);
	}

	private argument(how: string, n: string): string {
		if (n === "0") return /^~d?p$/i.test(how) ? this.slot('"$(dirname "$0")"/') : this.slot('"$0"');
		if (!/^~?f?$/i.test(how)) giveUp();
		const args = this.script?.args ?? [];
		const given = n === "*" ? [...args] : args.slice(Number(n) - 1, Number(n));
		if (given.some((a) => CODE.test(a) || a.includes(OPAQUE))) giveUp();
		return given.map((a) => (/\s/.test(a) && how === "" ? `"${a}"` : a)).join(" ");
	}

	private variable(name: string): string {
		if (this.known.has(name)) return this.known.get(name) ?? giveUp();
		if (this.changed) giveUp();
		if (FOLDERS.has(name)) return this.slot(`"\${${name}}"`);
		return PLAIN.has(name) ? this.slot(ANYTHING) : giveUp();
	}

	// ── words ─────────────────────────────────────────────────────────────────────────────────

	private tokens(line: string): Token[] {
		const out: Token[] = [];
		let i = 0;
		while (i < line.length) {
			if (/\s/.test(line[i])) {
				i++;
				continue;
			}
			const op = /^(?:&&|\|\||[&|()]|\d?>>?(?:&\d)?|\d?<)/.exec(line.slice(i, i + 5));
			if (op) {
				out.push({ op: op[0] });
				i += op[0].length;
				continue;
			}
			let shell = "";
			const parts: Word["parts"] = [];
			let text: string | undefined = "";
			let run = "";
			let inside = false;
			let parted = false;
			const start = i;
			const add = (t: string) => {
				run += t;
				if (text !== undefined) text += t;
			};
			for (; i < line.length; i++) {
				const x = line[i];
				if (!inside && /[\s&|<>()]/.test(x)) break;
				const at = x.charCodeAt(0) - SLOT;
				if (x === '"') inside = !inside;
				else if (x === "^" && !inside) add(line[++i] ?? "");
				else if (x === OPAQUE || (at >= 0 && at < this.slots.length)) {
					const value = x === OPAQUE ? ANYTHING : this.slots[at];
					shell += (run && quoted(run)) + value;
					parts.push({ text: run }, { shell: value });
					run = "";
					text = undefined;
				} else {
					if (!inside && /[,;=]/.test(x)) parted = true;
					add(x);
				}
			}
			const raw = line.slice(start, i);
			shell += run && quoted(run);
			parts.push({ text: run });
			out.push({
				raw,
				parts,
				shell: shell || "''",
				text,
				tail: run,
				quoted: /^"[^"]*"$/.test(raw),
				parted,
				unclosed: inside,
			});
		}
		return out;
	}

	// ── commands ──────────────────────────────────────────────────────────────────────────────

	private line(tokens: Token[]): string {
		let out = "";
		let at: Word[] = [];
		let to = "";
		let closed = false;
		this.unsure = false;
		const flush = (after: string) => {
			if (after === "| ") this.unsure = true;
			const text = at.length > 0 || to ? this.command(at) + to : "";
			if (after === "| " && (closed || !text)) giveUp();
			// After a group the operator says little: what follows is read as if it may not run.
			if (closed && after !== "\n") this.unsure = true;
			out += text ? text + after : "\n";
			at = [];
			to = "";
			closed = false;
		};
		for (let i = 0; i < tokens.length; i++) {
			const t = tokens[i];
			if (!isOp(t)) {
				if (closed && !/^else$/i.test(t.text ?? "")) giveUp();
				closed = false;
				at.push(t);
				continue;
			}
			const { op } = t;
			if (op === "(") {
				const first = at[0]?.text?.replace(/^@/, "").toLowerCase();
				if (at.length === 0) {
					this.open.push("group");
				} else if (first === "if" || (first === "else" && at.length === 1)) {
					if (first === "if" && this.condition(at.slice(1)) !== ":") giveUp();
					at = [];
					out += `\nif test -n ${ANYTHING}; then\n:\n`;
					this.open.push("if");
				} else if (first === "echo" || first === "rem") {
					at.push(wordOf("("));
				} else giveUp();
			} else if (op === ")") {
				flush("\n");
				const was = this.open.pop() ?? giveUp();
				out += was === "if" ? "\nfi\n" : "\n";
				closed = true;
			} else if (/[<>]/.test(op)) {
				if (/&\d$/.test(op)) continue;
				const next = tokens[++i];
				if (!next || isOp(next)) return giveUp();
				to += ` ${op.replace(/^1/, "")} ${/^nul:?$/i.test(next.text ?? "") ? "/dev/null" : next.shell}`;
			} else if (op === "|") flush("| ");
			else if (op === "&") flush("\n");
			else {
				flush(` ${op} `);
				// Only a command that is reached counts, for the values it sets.
				this.unsure = true;
			}
		}
		flush("\n");
		// `a &&` with nothing behind it.
		return /(?:&&|\|\|) \s*$/.test(out) ? giveUp() : out.trim();
	}

	private command(line: Word[]): string {
		if (++this.calls > MAX_CALLS && line.length > 0 && this.calls > MAX_CALLS * 5) giveUp();
		if (line.length === 0) return ":";
		const [first, ...others] = line;
		// `%LOCALAPPDATA%\x\python.exe`: the program can be told, though not its folder.
		if (first.text === undefined)
			return /[\\/][^\\/]+$/.test(first.tail) ? line.map((w) => w.shell).join(" ") : giveUp();
		let rest = others;
		let name = first.text.replace(/^@+/, "");
		if (name === "") return rest.length > 0 ? this.nested(rest) : ":";
		const own = first.quoted ? undefined : BUILTIN.exec(name)?.[0];
		if (own && own.length < name.length) {
			// `cd..`, `del/q`, `echo.`
			const text = name.slice(own.length);
			rest = [{ ...wordOf(text), parted: first.parted }, ...rest];
			name = own;
		}
		name = name.toLowerCase();
		if (name === "else") return this.perhaps(rest);
		if (!own) return this.program(first.text.replace(/^@+/, ""), rest);
		if (QUIET.has(name)) return ":";
		switch (name) {
			case "echo":
				return /^(?:on|off)$/i.test(rest[0]?.text ?? "") ? ":" : `echo ${rest.map((w) => w.shell).join(" ")}`;
			case "set":
				return this.assign(rest);
			case "start":
				return this.start(rest);
			case "if":
				return this.condition(rest);
			case "goto":
				return /^:?eof$/i.test(rest[0]?.text ?? "") || this.jumps ? ":" : giveUp();
			case "call": {
				if (rest.some((w) => w.text?.includes("%"))) giveUp();
				if (rest[0]?.text?.startsWith(":")) return rest.length === 1 ? ":" : giveUp();
				const name = rest[0]?.text ?? "";
				// `call x` may be `x.bat`, unless it is a tool everyone has.
				const bare = !/[\\/.]/.test(name) && !TOOLS.has(name.toLowerCase());
				return this.nested(rest) + (bare ? this.ranHere() : "");
			}
			case "endlocal":
				for (const k of [...this.known.keys(), ...this.pending.keys()]) this.pending.set(k, undefined);
				return this.moved ? giveUp() : ":";
			case "date":
			case "time":
				return "date";
		}
		return this.onFiles(name, rest);
	}

	/** Another batch file runs in this one's place: it may move, and set anything. */
	private ranHere(): string {
		this.changed = true;
		this.known.clear();
		this.pending.clear();
		return `\ncd ${ANYTHING}`;
	}

	private nested(line: Word[]): string {
		if (++this.calls > MAX_CALLS) giveUp();
		return this.command(line);
	}
	/** What runs only if something holds. */
	private perhaps(line: Word[]): string {
		if (line.length === 0) return ":";
		this.unsure = true;
		return maybe(this.nested(line));
	}

	private onFiles(name: string, rest: Word[]): string {
		if (rest.some((w) => w.parted)) giveUp();
		const isFlag = (w: Word) => /^\/[a-z?-]/i.test(w.text ?? "");
		const flags = rest.filter(isFlag).map((w) => (w.text ?? "").toLowerCase());
		const args = rest.filter((w) => !isFlag(w));
		// A switch may hang on to a path: `rd "x"/s`.
		if (!/^(?:cd|chdir|type|pushd)$/.test(name) && args.some((w) => /\/[a-z?](?:[/:]|$)/i.test(w.tail)))
			giveUp();
		const paths = args.map(pathOf);
		const some = (): string => paths.join(" ") || giveUp();
		const two = (): string[] => (paths.length === 2 ? paths : giveUp());
		const every = flags.some((f) => f.includes("/s"));
		switch (name) {
			case "dir":
				return `file ${paths.join(" ")}`;
			case "type":
				return `cat ${some()}`;
			case "del":
			case "erase":
				return `rm -f ${every ? "-r " : ""}${some()}`;
			case "rd":
			case "rmdir":
				return `${every ? "rm -rf" : "rmdir"} ${some()}`;
			case "copy":
			case "move":
				if (args.some((w) => w.text?.includes("+"))) giveUp();
				if (paths.length === 1) paths.push(".");
				return `${name === "copy" ? "cp" : "mv"} ${two().join(" ")}`;
			case "ren":
			case "rename":
				return `mv ${two()[0]} "$(dirname ${paths[0]})"/${paths[1]}`;
			case "md":
			case "mkdir":
				return `mkdir -p ${some()}`;
			case "cd":
			case "chdir":
			case "pushd": {
				if (paths.length === 0) return "pwd";
				if (paths.length > 1 || this.jumps) giveUp();
				this.moved = true;
				return `${name === "pushd" ? "pushd" : "cd"} ${paths[0]}`;
			}
			case "popd":
				return this.jumps ? giveUp() : "popd";
			case "mklink":
				return `ln -s ${two()[1]} ${paths[0]}`;
		}
		return giveUp();
	}

	private program(typed: string, rest: Word[]): string {
		if (/[*?,;=]/.test(typed) || /\.ps1$/i.test(typed)) giveUp();
		const args = rest.map((w) => w.shell).join(" ");
		if (/^(?:.*[\\/])?(?:sort|find)(?:\.exe)?$/i.test(typed)) {
			if (rest.some((w) => /^\/o/i.test(w.text ?? "/o"))) giveUp();
			return `file ${args}`;
		}
		// What a shell takes for its own.
		if (
			/^(?:eval|source|exec|export|alias|trap|unset|read|test|function|command|builtin|declare|local|return|\.|\[|kill|sleep)$/i.test(
				typed,
			)
		)
			giveUp();
		const here = /\.(?:bat|cmd)$/i.test(typed) && !/[\\/]/.test(typed) ? "./" : "";
		const run = `${quoted(here + typed)} ${args}`;
		// A virtualenv's own script sets up the environment and stays where it is.
		if (/(?:^|[\\/])\.?v?env[\\/]scripts[\\/]activate(?:\.bat)?$/i.test(typed)) return run;
		return /\.(?:bat|cmd)$/i.test(typed) ? run + this.ranHere() : run;
	}

	private assign(rest: Word[]): string {
		if (rest.length === 0) return "env";
		if (rest.some((w) => w.unclosed)) giveUp();
		const asks = /^\/[ap]$/i.test(rest[0].text ?? "");
		const line = (asks ? rest.slice(1) : rest).map((w) => w.text ?? w.raw.replaceAll('"', "")).join(" ");
		const eq = line.indexOf("=");
		if (eq === -1) return asks ? giveUp() : ":";
		const name = line.slice(0, eq).toUpperCase();
		const value = line.slice(eq + 1);
		if (!/^\w+$/.test(name) || CODE.test(value)) return giveUp();
		const sure = !asks && !this.jumps && !this.unsure && this.open.length === 0 && !value.includes(OPAQUE);
		this.pending.set(name, sure ? value : undefined);
		return `export ${name}=${sure ? this.spelled(value) : ANYTHING}`;
	}

	/** A value that may hold slots, as shell text. */
	private spelled(value: string): string {
		return value
			.split(/([\ue100-\uf8ff])/)
			.map((p, i) => (i % 2 === 1 ? this.slots[p.charCodeAt(0) - SLOT] : quoted(p)))
			.join("");
	}

	private start(rest: Word[]): string {
		let i = rest[0]?.quoted ? 1 : 0;
		let dir: Word | undefined;
		for (; /^\//.test(rest[i]?.text ?? ""); i++) {
			if (/^\/d./i.test(rest[i].text ?? "")) giveUp();
			if (/^\/d$/i.test(rest[i].text ?? "")) dir = rest[++i] ?? giveUp();
		}
		const what = rest.slice(i);
		if (what.length === 0) return ":";
		if (/^\w{2,}:\/\//.test(what[0].text ?? "")) return `curl ${what[0].shell}`;
		if (/^\.{0,2}[\\/]?$/.test(what[0].text ?? "")) return `open ${what[0].shell}`;
		const run = this.nested(what);
		return dir ? `(cd ${pathOf(dir)}\n${run}\n)` : run;
	}

	/** What an `if` runs when it holds. */
	private condition(rest: Word[]): string {
		let i = 0;
		const is = (re: RegExp) => re.test(rest[i]?.text ?? "");
		while (is(/^(?:\/i|not)$/i)) i++;
		if (is(/^(?:exist|defined|errorlevel|cmdextversion)$/i)) i += 2;
		else if (/==./.test(rest[i]?.raw ?? "")) i++;
		else if (/^(?:==|equ|neq|lss|leq|gtr|geq)$/i.test(rest[i + 1]?.text ?? "")) i += 3;
		else giveUp();
		return i > rest.length ? giveUp() : this.perhaps(rest.slice(i));
	}
}

/** Does the line end in a `^` that joins the next one to it? */
function continues(line: string): boolean {
	if (!line.endsWith("^")) return false;
	let inside = false;
	for (let i = 0; i < line.length; i++) {
		if (line[i] === '"') inside = !inside;
		else if (line[i] === "^" && !inside && ++i >= line.length) return true;
	}
	return false;
}

function pathOf(w: Word): string {
	return w.parts
		.map((part) =>
			"shell" in part
				? part.shell
				: part.text
						.split(/([*?])/)
						.map((p) => (p === "*" || p === "?" ? p : p && quoted(p)))
						.join(""),
		)
		.join("");
}

const wordOf = (text: string): Word => ({
	raw: text,
	parts: [{ text }],
	shell: quoted(text),
	text,
	tail: text,
	quoted: false,
	parted: false,
});

/** Shell text for a `cmd /c` line, or for a batch file and what it is given. */
export function fromBatch(code: string, script?: Script): string | undefined {
	if (code.length > 200_000) return undefined;
	try {
		return new Batch(code, script).read();
	} catch (e) {
		if (e instanceof Unread || e instanceof RangeError) return undefined;
		throw e;
	}
}

/** What `cmd` runs by its own arguments: its text, or "input" when it reads that from its input. */
export function cmdRun(args: readonly Arg[]): { code?: Arg; input?: boolean } {
	// Git Bash needs `//c` to pass `/c`.
	const at = args.findIndex((a) => /^\/{1,2}[ckr](?!\/)/i.test(a.text));
	if (at === -1) return { input: true };
	// `/v:on` makes `!x!` a variable, and may be put anywhere before the text.
	if (args.slice(0, at).some((a) => !/^\/{1,2}(?:[dsqau]|[ef]:o(?:n|ff))$/i.test(a.text))) return {};
	const rest = args.slice(at + 1);
	const attached = args[at].text.replace(/^\/{1,2}[ckr]/i, "");
	if (/^\/|^:/.test(attached) || rest.some((a) => (a.values?.length ?? 1) > 1)) return {};
	// cmd takes off only the outermost quotes, so what was inside others may be code.
	if (rest.length > 1 && rest.some((a) => /[&|<>^]/.test(a.text))) return {};
	const all = [...(attached ? [attached] : []), ...rest.map((a) => a.text)];
	if (all.length === 0) return {};
	if (all.length === 1) return { code: { text: all[0].replace(/^"(.*)"$/s, "$1") } };
	return { code: { text: all.map((t) => (/\s/.test(t) && !t.includes('"') ? `"${t}"` : t)).join(" ") } };
}
