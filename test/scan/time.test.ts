import { describe, expect, it } from "vitest";
import { Budget } from "../../src/scan/budget.ts";
import { scanScript } from "../../src/scan/scan.ts";

const B = "\\";
const probeOf = (source: string) => ({
	cwd: "/repo",
	readFile: (p: string) => (p === "/repo/x.py" ? Buffer.from(source) : undefined),
});

/** Elapsed ms to scan `source` as a Python file. */
function timed(command: string, source = ""): number {
	const t = performance.now();
	scanScript(command, probeOf(source));
	const ms = performance.now() - t;
	if (process.env.SHOW_TIMES) console.log(Math.round(ms), command.slice(0, 40), source.slice(0, 40));
	return ms;
}

describe("scan time is bounded ", () => {
	const benign = `#!/usr/bin/env python3\n# don't edit by hand\n${Array.from({ length: 400 }, (_, i) => `print("line ${i}\\n")`).join("\n")}\n`;
	it.each<[string, string, string?]>([
		["an ordinary script with an unpaired quote in a comment", "python3 x.py", benign],
		["backslashes after a quote", "python3 x.py", `"${B.repeat(5000)}`],
		["backslashes in a concatenation", "python3 x.py", `"a"+"${B.repeat(5000)}`],
		["inline backslashes", `python3 -c 'x="${B.repeat(5000)}'`],
		["43,000 unclosed eval( lines", "python3 x.py", "eval(\n".repeat(43_000)],
		["14,000 URLs", "python3 x.py", "https://a.example\n".repeat(14_000)],
		["250,000 letter As", "python3 x.py", "A".repeat(250_000)],
		["base64 lines", "python3 x.py", "QUFBQUFBQUFBQUFBQUFBQUFB\n".repeat(10_000)],
		["quote soup", "python3 x.py", "\"'`".repeat(80_000)],
		["a long concatenation", "python3 x.py", '"a"+'.repeat(60_000)],
		["a long hex escape run", "python3 x.py", `${B}x41`.repeat(60_000)],
		["import urlopen repeated", "python3 x.py", `import ${"urlopen ".repeat(30_000)}`],
		["curl repeated", "python3 x.py", "curl ".repeat(50_000)],
		["nested substitutions", `${"$(".repeat(5000)}x${")".repeat(5000)}`],
		["nested parentheses", `${"(".repeat(5000)}x${")".repeat(5000)}`],
		["heredoc openers", "<<a\n".repeat(3000)],
		[
			"a variable that doubles 40 times",
			`A0=x; ${Array.from({ length: 40 }, (_, i) => `A${i + 1}="$A${i}$A${i}"`).join("; ")}; curl $A40`,
		],
		[
			"functions that each call the next twice",
			`${Array.from({ length: 40 }, (_, i) => `f${i}(){ f${i + 1} a; f${i + 1} b; }`).join("; ")}; f0`,
		],
		["braces in braces", `echo ${"{a,b}".repeat(60)}`],
		["a loop inside a loop, 300 deep", `${"for i in 1 2; do ".repeat(300)}:${"; done".repeat(300)}`],
		["20,000 commands", "echo hi\n".repeat(20_000)],
		["nested bash -c", `bash -c ${"'bash -c ".repeat(200)}`],
		[
			"30,000 calls in Python",
			"python3 x.py",
			`import requests\n${'requests.get(f"https://{h}/x")\n'.repeat(6000)}`,
		],
		[
			"a long chain of names in Python",
			"python3 x.py",
			`import requests\na0 = U\n${Array.from({ length: 5000 }, (_, i) => `a${i + 1} = a${i} + a${i}`).join("\n")}\nrequests.get(a5000)`,
		],
		[
			"10,000 names for one library",
			"python3 x.py",
			`import requests\n${Array.from({ length: 10_000 }, (_, i) => `r${i} = requests`).join("\n")}`,
		],
		["deep brackets", "python3 x.py", `x = ${"[".repeat(50_000)}${"]".repeat(50_000)}`],
		["a deep sum", "python3 x.py", `import requests\nrequests.get(${"a+".repeat(20_000)}a)`],
		["a makefile-like variable chain", "python3 x.py", `x = "${"$(A)".repeat(40_000)}"`],
		["a deep member chain", `node -e 'fetch${".a".repeat(40_000)}'`],
	])("%s", (_name, command, source) => {
		// The best of three: other work on the machine is not the scan's doing.
		const best = () => Math.min(...[1, 2, 3].map(() => timed(command, source)));
		const first = timed(command, source);
		expect(first < 1000 ? first : best()).toBeLessThan(1000);
	});

	it("reads as unknown, not as clean, when the time runs out", () => {
		const scan = scanScript("python3 x.py", probeOf('requests.get("https://a.example")\n'), {
			budget: new Budget(0),
		});
		expect(scan.unknowns.map((u) => u.reason).join()).toMatch(/too long/);
	});

	it("skips a character code no string can hold instead of throwing", () => {
		for (const s of ["String.fromCharCode(99999999)", "chr(9999999)+chr(1)"])
			expect(() => scanScript("python3 x.py", probeOf(s))).not.toThrow();
	});
});
