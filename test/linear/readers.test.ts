import { beforeAll, describe, expect, it } from "vitest";
import { cost, superlinear } from "./cost.ts";
import { PLAIN, TIMED, wholeCall } from "./readers.ts";
import { growth, HOSTILE } from "./texts.ts";

const B = "\\";
/** One in every few of the hostile texts, or all of them with SWEEP=all (some 25 minutes). */
const ALL = process.env.SWEEP === "all";
const TEXTS = HOSTILE.filter((p) => ALL || (p.after === "" && ["", '"'].includes(p.before)));
/** The parser, not pi-guru, reads these; what it is given is limited instead (see the last tests). */
const PARSED = /being written|script's calls/;

beforeAll(() => {
	wholeCall("python3 x.py; node x.js", { "x.py": "a()", "x.js": "a()" });
});

describe("a function given hostile text takes time in proportion to its length", () => {
	it.each(Object.keys(PLAIN).filter((n) => !PARSED.test(n)))(
		"%s",
		(name) => {
			expect(growth(PLAIN[name], TEXTS, ALL ? {} : { from: 2048, to: 8192 })).toEqual([]);
		},
		600_000,
	);
});

describe("things that lead to one another", () => {
	const chain = (n: number, line: (i: number) => string, more = "") =>
		Array.from({ length: n }, (_, i) => line(i)).join("\n") + more;
	const cases: Record<string, (n: number) => [string, Record<string, string>]> = {
		"a make variable twice in the next": (n) => [
			"make a",
			{ Makefile: `a:\n\techo $(V0)\n${chain(n / 20, (i) => `V${i} = $(V${i + 1})$(V${i + 1})`)}\n` },
		],
		"a make variable many times in the next": (n) => [
			"make a",
			{ Makefile: `a:\n\techo $(V0)\n${chain(12, (i) => `V${i} = ${`$(V${i + 1})`.repeat(n / 60)}`)}\n` },
		],
		"make targets with settings": (n) => [
			"make t0",
			{ Makefile: chain(n / 30, (i) => `t${i}: A = b\nt${i}: t${i + 1}\n\techo ${i}`) },
		],
		"make patterns": (n) => [
			"make all",
			{
				Makefile: `all: ${chain(n / 20, (i) => `a${i}`).replaceAll("\n", " ")}\n${chain(n / 20, (i) => `%${i}:\n\tb`)}`,
			},
		],
		"just recipes": (n) => ["just t0", { justfile: chain(n / 20, (i) => `t${i}: t${i + 1}\n  echo ${i}`) }],
		"shell functions": (n) => [
			"bash x.sh",
			{ "x.sh": chain(n / 20, (i) => `f${i}() { f${i + 1}; }`, "\nf0") },
		],
		"shell variables": (n) => [
			"bash x.sh",
			{ "x.sh": chain(n / 12, (i) => `a${i + 1}=$a${i}x`, "\nrm $a9") },
		],
		"many different files": (n) => [
			"bash x.sh",
			{ "x.sh": chain(n / 20, (i) => `cp a${i} b${i} && ./b${i}`) },
		],
	};
	it.each(Object.entries(cases))(
		"%s",
		(_name, make) => {
			for (const n of [6000, 48_000]) expect(cost(() => wholeCall(...make(n)), 2)).toBeLessThan(1500);
		},
		120_000,
	);
});

/** The reviewer's inputs (r6: a8, a9, a10, a12). Before the fix: 1.6 to 139 seconds. */
describe("built files and escaped quotes", () => {
	const row = `{${B}"id${B}":1,${B}"name${B}":${B}"b${B}"},`;
	const q = `${B}"`;
	const bundled = (i: number) =>
		`/***/ "./src/m${i}.js":\n/***/ ((m, e, r) => {\neval("__webpack_require__.r(e);${B}n${`const a = f(${q}x${q}, ${q}y${q});${B}${B}n`.repeat(120)}${B}n//# sourceURL=webpack:///./src/m${i}.js?");\n/***/ }),\n`;
	it.each<[string, string, Record<string, string>]>([
		[
			"90 KB of JSON in Python",
			"python3 load.py",
			{ "load.py": `import json\nD = json.loads("[${row.repeat(3000)}{}]")\n` },
		],
		["200 KB of JSON in JavaScript", "node x.js", { "x.js": `module.exports = "${row.repeat(6000)}";\n` }],
		[
			"the same after an apostrophe",
			"node x.js",
			{ "x.js": `// don't\nmodule.exports = "${row.repeat(4000)}";\n` },
		],
		["an unclosed quote in a shell script", "bash x.sh", { "x.sh": `echo '${q.repeat(100_000)}\n` }],
		["a closed one", "bash x.sh", { "x.sh": `echo '${q.repeat(100_000)}'\n` }],
		[
			"a webpack development build",
			"node x.js",
			{ "x.js": Array.from({ length: 30 }, (_, i) => bundled(i)).join("") },
		],
		["the command itself", `echo '${q.repeat(20_000)}'`, {}],
	])("%s", (_name, command, files) => {
		expect(cost(() => wholeCall(command, files), 2)).toBeLessThan(1000);
	});

	it("minified code, where a few names stand for everything", () => {
		const body = "e=t;t=r;r=n;n=e;".repeat(9);
		const text = `!function(){var e=[],t=[],r=[],n=[];${body}require("child_process").spawn("ls",e)}()`;
		expect(cost(() => wholeCall("node x.js", { "x.js": text }), 2)).toBeLessThan(1000);
	});

	it.each(["x.py", "x.js"])("an unclosed quote in %s that the parser can't get out of", (file) => {
		const run = file === "x.py" ? "python3 x.py" : "node x.js";
		for (const text of [`"${"{}".repeat(50_000)}`, `\`${"// a\n".repeat(25_000)}`, "{a".repeat(50_000)]) {
			expect(cost(() => wholeCall(run, { [file]: text }))).toBeLessThan(1500);
			expect(
				cost(() => PLAIN[file === "x.py" ? "Python being written" : "JavaScript being written"](text)),
			).toBeLessThan(1500);
		}
	});
});

it.runIf(ALL)(
	"a whole call never takes long, whatever it is given",
	() => {
		const slow: string[] = [];
		// Without the rarer openings: this alone takes ten minutes.
		for (const [name, run] of Object.entries(TIMED))
			for (const p of TEXTS.filter((t) => t.after === "" && ["", '"', "'"].includes(t.before))) {
				const text = p.before + p.again.repeat(Math.ceil(100_000 / p.again.length)) + p.after;
				const ms = cost(() => run(text));
				if (ms > 2000) slow.push(`${name} ${JSON.stringify(p)} ${Math.round(ms)} ms`);
			}
		expect(slow).toEqual([]);
	},
	3_600_000,
);

it.each(["$((", "((", "$(", "echo $(( (", "<("])("%s without end is not read, and nothing breaks", (open) => {
	for (const text of [open.repeat(100_000 / open.length), `${open.repeat(550)}1`]) {
		expect(() => wholeCall(text)).not.toThrow();
		expect(() => wholeCall("bash x.sh", { "x.sh": text })).not.toThrow();
	}
});

it("counts growth, not size", () => {
	expect(superlinear((n) => "a".repeat(n * 50).replace(/a/g, "b"))).toBeUndefined();
});
