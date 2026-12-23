/**
 * The hard limit on scan work. The scan runs synchronously while the agent waits, so it
 * must end on any input. Every loop asks {@link Budget.spent}; once it is true the rest is skipped
 * and the result reads as "network target unknown", never as clean.
 *
 * A deadline can't interrupt a single regex or parse, so those are kept linear on their own, over
 * input capped in bytes.
 */

/** Processor time for scanning one call, in ms. */
export const SCAN_BUDGET_MS = 200;
/** Longest wait whatever the processor is doing, in ms. A busy machine alone shouldn't end a scan early. */
export const SCAN_MAX_WAIT_MS = 700;

export class Budget {
	private readonly started = performance.now();
	private readonly used = process.cpuUsage();
	/** Time spent on work that is bounded by itself, as wall and processor ms. */
	private freeWait = 0;
	private freeMs = 0;
	private tick = 0;
	private over = false;

	constructor(
		private readonly ms: number = SCAN_BUDGET_MS,
		private readonly maxWait: number = SCAN_MAX_WAIT_MS,
	) {}

	/** Give up early: some other cap was hit, so the scan is incomplete. */
	exhaust(): void {
		this.over = true;
	}

	/** Stop the clock for work with a limit of its own; call the result to start it again. */
	pause(): () => void {
		const [wall, cpu] = [performance.now(), process.cpuUsage()];
		return () => {
			const { user, system } = process.cpuUsage(cpu);
			this.freeWait += performance.now() - wall;
			this.freeMs += (user + system) / 1000;
		};
	}

	/** True once the time is used up. Cheap enough for inner loops: it reads the clock every 16 calls. */
	spent(): boolean {
		return this.over || ((this.tick++ & 15) === 0 && this.check());
	}

	/** {@link spent}, reading the clock now: for between steps that each take a while. */
	check(): boolean {
		const waited = performance.now() - this.started - this.freeWait;
		if (waited > this.maxWait) this.over = true;
		else if (waited > this.ms) {
			const { user, system } = process.cpuUsage(this.used);
			this.over ||= (user + system) / 1000 - this.freeMs > this.ms;
		} else if (this.ms === 0) this.over = true;
		return this.over;
	}
}

/** Byte offset to 1-based line, and lines by number, without rescanning the source each time. */
export class LineIndex {
	private readonly starts: number[] = [0];

	constructor(private readonly source: string) {
		for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) this.starts.push(i + 1);
	}

	lineAt(index: number): number {
		let lo = 0;
		let hi = this.starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (this.starts[mid] <= index) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	}

	/** Lines `from`..`to`, 1-based and inclusive, clamped to the source, each cut at `maxLength`. */
	text(from: number, to: number, maxLength: number): string {
		const out: string[] = [];
		for (let n = Math.max(1, from); n <= Math.min(to, this.starts.length); n++) {
			const start = this.starts[n - 1];
			const end = n < this.starts.length ? this.starts[n] - 1 : this.source.length;
			out.push(
				end - start > maxLength
					? `${this.source.slice(start, start + maxLength)}…`
					: this.source.slice(start, end),
			);
		}
		return out.join("\n");
	}
}
