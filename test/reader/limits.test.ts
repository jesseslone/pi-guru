import { beforeAll, describe, expect, it } from "vitest";
import { outcomeOf } from "./harness.ts";

/** Hostile text ends in "can't be read" and asks. It never hangs, never runs out of memory (H3). */
describe("a command that grows without end", () => {
	// Loading the extension and its parsers is not what is being timed.
	beforeAll(async () => {
		await outcomeOf("python3 -c 'print(1)' && ls");
	});
	const rep = (s: string, n: number) => s.repeat(n);
	it.each([
		["eval of itself twice", `x='eval "$x" "$x"'; eval "$x"`],
		["a quoted value doubled 24 times", `x='a a '; ${rep('x="$x$x"; ', 24)}rm $x`],
		["a value doubled 25 times", `x=aaaaaaaa; ${rep("x=$x$x; ", 25)}rm $x`],
		["a value doubled 60 times", `x=aaaaaaaa; ${rep("x=$x$x; ", 60)}rm $x`],
		["+= doubling", `x=aaaaaaaa; ${rep("x+=$x; ", 40)}rm $x`],
		["an array doubled", `a=(x y); ${rep('a=("${a[@]}" "${a[@]}"); ', 40)}rm "\${a[@]}"`],
		["positional arguments doubled", `set -- a b; ${rep('set -- "$@" "$@"; ', 40)}rm "$@"`],
		["bash -c of itself", `x='bash -c "$x"; bash -c "$x"'; export x; bash -c "$x"`],
		["a function that calls itself twice", `f(){ f "$1$1"; f "$1$1"; rm "$1"; }; f ~/a`],
		["alias and trap growth", `x='trap "$x" EXIT; alias a="$x"; eval "$x"'; eval "$x"`],
	])(
		"%s",
		async (_name, command) => {
			const before = process.memoryUsage().rss;
			const t = process.cpuUsage();
			const r = await outcomeOf(command);
			const used = process.cpuUsage(t);
			if (process.env.SHOW_TIMES) console.log(_name, (used.user + used.system) / 1000);
			expect(r.ran).toBe(false);
			expect((used.user + used.system) / 1000).toBeLessThan(5000);
			expect(process.memoryUsage().rss - before).toBeLessThan(600e6);
		},
		60_000,
	);
});
