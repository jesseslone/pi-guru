/** Processor time and how it grows (slice 40, B3). */

/** Processor milliseconds one run takes, the best of a few: other work on the machine doesn't count. */
export function cost(run: () => unknown, tries = 1): number {
	let best = Infinity;
	for (let i = 0; i < tries; i++) {
		const t = process.cpuUsage();
		run();
		const used = process.cpuUsage(t);
		best = Math.min(best, (used.user + used.system) / 1000);
	}
	return best;
}

/** Long enough to measure growth from. */
const NOTICE = 4;

/**
 * Whether the time grows faster than the text. The text is doubled until it takes long enough to measure, so
 * a hopeless case never runs for long; from there, a text four times as long may take four times as long,
 * and a quadratic takes sixteen. In between lies the garbage collector. Undefined when it is linear, else what was measured.
 */
export function superlinear(
	run: (length: number) => unknown,
	{ from = 512, to = 32_768 }: { from?: number; to?: number } = {},
): string | undefined {
	// Nothing takes long on a few characters, unless it doubles with each one more.
	for (const length of from > 24 ? [12, 24] : []) {
		const ms = cost(() => run(length), 2);
		if (ms > NOTICE * 5) return `${Math.round(ms)} ms at ${length} characters`;
	}
	for (let length = from; length <= to; length *= 2) {
		if (cost(() => run(length)) < NOTICE) continue;
		const small = cost(() => run(length), 5);
		if (small < NOTICE) continue;
		const large = cost(() => run(length * 4), 2);
		if (large < small * 10) continue;
		// Growth that is real goes on; a pause of the garbage collector does not.
		if (large < 300 && cost(() => run(length * 16), 2) < large * 10) continue;
		return `${small.toFixed(1)} ms at ${length}, ${Math.round(large)} ms at ${length * 4}`;
	}
	return undefined;
}
