import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Exec, Jobs, type Wake } from "../../src/background/jobs.ts";

/** A command the test plays: it says what is printed and when it ends. */
function command() {
	let print: (text: string) => void = () => {};
	let end: (code: number | null) => void = () => {};
	const state = { killed: false };
	const exec: Exec = (onData, signal) => {
		print = (text) => onData(Buffer.from(text));
		return new Promise((resolve, reject) => {
			end = (exitCode) => resolve({ exitCode });
			signal.addEventListener("abort", () => {
				state.killed = true;
				reject(new Error("aborted"));
			});
		});
	};
	return { exec, state, print: (t: string) => print(t), end: (c: number | null) => end(c) };
}

let dir = "";
let sent: Wake[] = [];
let jobs: Jobs;
/** Let time pass, and what waits on it happen. */
const pass = async (ms: number) => {
	await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
	vi.useFakeTimers();
	dir = mkdtempSync(join(tmpdir(), "pi-guru-jobs-"));
	sent = [];
	jobs = new Jobs({ dir: () => dir, send: (w) => sent.push(w) });
});
afterEach(() => {
	jobs.close();
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
});

describe("a background command", () => {
	it("reports once, when it ends, with its exit code and last output", async () => {
		const c = command();
		const job = jobs.run("npm test", c.exec);
		c.print("12 passed\n");
		await pass(5_000);
		expect(sent).toEqual([]);
		c.end(0);
		await pass(10);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ kind: "job", id: job.id, wake: true });
		expect(sent[0].text).toContain("exit code 0");
		expect(sent[0].text).toContain("npm test");
		expect(sent[0].text).toContain("12 passed");
		expect(jobs.list()).toEqual([]);
	});
	it("keeps all its output in a file and reports only the end of it", async () => {
		const c = command();
		const job = jobs.run("build", c.exec);
		for (let i = 1; i <= 500; i++) c.print(`line ${i}\n`);
		c.end(1);
		await pass(10);
		expect(readFileSync(job.log, "utf8")).toContain("line 1\n");
		expect(sent[0].text).toContain("line 500");
		expect(sent[0].text).not.toContain("line 1\n");
		expect(sent[0].text).toContain(job.log);
	});
	it("is stopped at its timeout, and says so", async () => {
		const c = command();
		jobs.run("serve", c.exec, { timeoutMs: 60_000 });
		await pass(60_010);
		expect(c.state.killed).toBe(true);
		expect(sent[0].text).toContain("timed out");
	});
	it("says why when it could not start", async () => {
		jobs.run("x", () => Promise.reject(new Error("no such shell")));
		await pass(10);
		expect(sent[0].text).toContain("no such shell");
	});
	it("keeps characters whole that arrive in two pieces, and counts all lines", async () => {
		let data: (d: Buffer) => void = () => {};
		let end: () => void = () => {};
		jobs.run("x", (onData) => {
			data = onData;
			return new Promise((resolve) => {
				end = () => resolve({ exitCode: 0 });
			});
		});
		for (let i = 0; i < 10_000; i++) data(Buffer.from(`row ${i}\n`));
		const tick = Buffer.from("héllo ✓\n");
		data(tick.subarray(0, 2));
		data(tick.subarray(2, 9));
		data(tick.subarray(9));
		end();
		await pass(10);
		expect(sent[0].text).toContain("héllo ✓");
		expect(sent[0].text).toContain("9961 earlier lines left out");
	});
	it("a long command is not sent back whole", async () => {
		const c = command();
		jobs.run(`cat <<X\n${"y".repeat(99_000)}\nX`, c.exec);
		c.end(0);
		await pass(10);
		expect(sent[0].text.length).toBeLessThan(1_000);
	});
	it("one that survives being killed is reported and forgotten all the same", async () => {
		jobs.run("stubborn", () => new Promise(() => {}), { timeoutMs: 1_000 });
		await pass(10_000);
		expect(sent).toHaveLength(1);
		expect(sent[0].text).toContain("may still be running");
		expect(jobs.list()).toEqual([]);
	});
	it("runs after a clean-up removed the folder for output", async () => {
		rmSync(dir, { recursive: true });
		const c = command();
		jobs.run("x", c.exec);
		c.end(0);
		await pass(10);
		expect(sent).toHaveLength(1);
	});
	it("is one of at most ten", () => {
		for (let i = 0; i < 10; i++) jobs.run("sleep", command().exec);
		expect(() => jobs.run("sleep", command().exec)).toThrow(/ten|10/);
	});
});

describe("a watched command", () => {
	it("wakes the agent with new lines, several at a time", async () => {
		const c = command();
		const job = jobs.watch("tail -f app.log", c.exec);
		c.print("ERROR one\nERROR two\npart");
		await pass(1_100);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ kind: "job", id: job.id, wake: true });
		expect(sent[0].text).toContain("ERROR one\nERROR two");
		expect(sent[0].text).not.toContain("part");
		expect(sent[0].headline).toBe("bg1: ERROR two (+1 line)");
	});
	it("holds further lines until the agent has taken the last ones in", async () => {
		const c = command();
		jobs.watch("tail -f app.log", c.exec);
		c.print("one\n");
		await pass(1_100);
		c.print("two\n");
		await pass(5_000);
		c.print("three\n");
		await pass(5_000);
		expect(sent).toHaveLength(1);
		jobs.taken();
		await pass(1_100);
		expect(sent).toHaveLength(2);
		expect(sent[1].text).toContain("two\nthree");
	});
	it("never sends a flood: a long burst is cut to its end", async () => {
		const c = command();
		jobs.watch("noisy", c.exec);
		c.print(
			Array.from({ length: 900 }, (_, i) => `row ${i} ${"x".repeat(300)}`)
				.join("\n")
				.concat("\n"),
		);
		await pass(1_100);
		expect(sent[0].text.length).toBeLessThan(6_000);
		expect(sent[0].text).toContain("row 899");
		expect(sent[0].text).toMatch(/earlier lines? left out/);
	});
	it("stops after five minutes of silence, and output starts that over", async () => {
		const c = command();
		jobs.watch("tail -f app.log", c.exec);
		await pass(200_000);
		c.print("alive\n");
		await pass(200_000);
		expect(c.state.killed).toBe(false);
		await pass(101_000);
		expect(c.state.killed).toBe(true);
		jobs.taken();
		await pass(10);
		expect(sent.at(-1)?.text).toContain("no output for 5 minutes");
	});
	it("can be allowed a day of silence, for something that is rarely news", async () => {
		const c = command();
		jobs.watch("poll for new issues", c.exec, { idleMs: 86_400_000 });
		await pass(23 * 3_600_000);
		expect(c.state.killed).toBe(false);
		c.print("#7 It crashes\n");
		await pass(1_100);
		expect(sent[0].text).toContain("#7 It crashes");
	});
	it("stops after the number of lines asked for", async () => {
		const c = command();
		jobs.watch("noisy", c.exec, { maxEvents: 3 });
		c.print("1\n2\n3\n4\n");
		await pass(1_100);
		expect(c.state.killed).toBe(true);
		expect(sent.at(-1)?.text).toContain("3 lines");
	});
	it("does not wake an agent for more than a day after the person last wrote", async () => {
		const c = command();
		jobs.watch("tail -f app.log", c.exec);
		for (let i = 0; i < 24 * 15 + 5; i++) {
			c.print(`line ${i}\n`);
			jobs.taken();
			await pass(240_000);
		}
		expect(c.state.killed).toBe(true);
		expect(sent.at(-1)?.text).toContain("24 hours");
	});
	it("passes on lines it was still holding when it ends", async () => {
		const c = command();
		jobs.watch("deploy", c.exec);
		c.print("done, no newline");
		c.end(0);
		await pass(1_100);
		expect(sent.map((w) => w.text).join("\n")).toContain("done, no newline");
		expect(sent.at(-1)?.text).toContain("exit code 0");
	});
});

describe("a wake-up", () => {
	it("comes at its time, says it is the agent's own note, and happens once", async () => {
		jobs.wakeUp(600, "check the deploy", "deploys take ten minutes");
		expect(jobs.list()).toHaveLength(1);
		await pass(599_000);
		expect(sent).toEqual([]);
		await pass(1_100);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ kind: "wakeup", wake: true });
		expect(sent[0].text).toContain("check the deploy");
		expect(sent[0].text).toContain("not from the person");
		await pass(3_600_000);
		expect(sent).toHaveLength(1);
		expect(jobs.list()).toEqual([]);
	});
	it("can repeat, until it is stopped", async () => {
		const w = jobs.wakeUp(1800, "is the subagent stuck?", undefined, true);
		for (let i = 1; i <= 3; i++) {
			await pass(1_800_000);
			jobs.taken();
			expect(sent).toHaveLength(i);
			expect(sent[i - 1]).toMatchObject({ kind: "wakeup", id: w.id, wake: true, over: false });
		}
		expect(sent[2].text).toContain("every 30 minutes");
		expect(jobs.list()).toMatchObject([{ id: w.id, dueAt: Date.now() + 1_800_000 }]);
		jobs.stop(w.id, "agent");
		await pass(7_200_000);
		expect(sent).toHaveLength(3);
	});
	it("does not pile up while the last one is still queued, however many turns go by", async () => {
		const w = jobs.wakeUp(300, "check", undefined, true);
		for (let i = 0; i < 100; i++) {
			await pass(60_000);
			if (sent.length > 0) jobs.taken(new Set([w.id]));
		}
		expect(sent).toHaveLength(1);
		jobs.taken();
		await pass(300_000);
		expect(sent).toHaveLength(2);
	});
	it("that repeats comes at most every five minutes, and there are at most two", () => {
		expect(jobs.wakeUp(60, "a", undefined, true).seconds).toBe(300);
		jobs.wakeUp(600, "b", undefined, true);
		expect(() => jobs.wakeUp(600, "c", undefined, true)).toThrow(/2 repeating/);
		expect(jobs.wakeUp(90, "once").seconds).toBe(90);
	});
	it("says when there is nothing left to check on", async () => {
		const c = command();
		jobs.run("pi -p x", c.exec);
		const w = jobs.wakeUp(300, "stuck?", undefined, true);
		c.end(0);
		await pass(10);
		expect(sent[0].text).toContain(`${w.id}, every 5 minutes, is still set`);
		await pass(300_000);
		expect(sent[1].text).toContain("Nothing is running in the background");
	});
	it("says so when it comes far too late, as after a night's sleep", async () => {
		const c = command();
		jobs.run("pi -p x", c.exec);
		c.print("x\n");
		jobs.wakeUp(600, "stuck?");
		vi.setSystemTime(Date.now() + 8 * 3_600_000);
		await pass(600_000);
		expect(sent[0].text).toMatch(/8 hours late.*asleep/);
	});
	it("that repeats ends a day after the person last wrote, and says so", async () => {
		jobs.wakeUp(3600, "check", undefined, true);
		for (let i = 0; i < 30; i++) {
			await pass(3_600_000);
			jobs.taken();
		}
		expect(sent).toHaveLength(24);
		expect(sent[23]).toMatchObject({ over: true });
		expect(sent[23].text).toContain("the last one");
		expect(jobs.list()).toEqual([]);
	});
	it("says how what is running is doing, so a stall shows", async () => {
		const c = command();
		const quiet = command();
		jobs.run("pi -p 'do the slice'", c.exec);
		jobs.watch("tail -f app.log", quiet.exec, { idleMs: 7_200_000 });
		await pass(600_000);
		c.print("step 1\n");
		jobs.wakeUp(3600, "stuck?");
		await pass(3_600_000);
		expect(sent.at(-1)?.text).toMatch(
			/bg1, "pi -p 'do the slice'": running for 1 hour 10 minutes, last output 1 hour ago/,
		);
		expect(sent.at(-1)?.text).toMatch(/bg2, "tail -f app.log": running for 1 hour 10 minutes, no output yet/);
	});
	it("is kept between one minute and one hour", async () => {
		expect(jobs.wakeUp(1, "a").seconds).toBe(60);
		expect(jobs.wakeUp(1e9, "b").seconds).toBe(3600);
		expect(() => jobs.wakeUp(Number.NaN, "c")).toThrow(/delaySeconds/);
	});
	it("can't keep an agent going for more than a day after the person last wrote", async () => {
		await pass(23.5 * 3_600_000);
		expect(() => jobs.wakeUp(3600, "again")).toThrow(/24 hours/);
		jobs.personWrote();
		expect(jobs.wakeUp(3600, "again").seconds).toBe(3600);
	});
});

describe("stopping", () => {
	it("by the agent ends the command and sends nothing more", async () => {
		const c = command();
		const job = jobs.run("serve", c.exec);
		expect(jobs.stop(job.id, "agent")).toContain("Stopped");
		await pass(10);
		expect(c.state.killed).toBe(true);
		expect(sent).toEqual([]);
		expect(jobs.list()).toEqual([]);
	});
	it("by the person tells the agent, without setting it to work", async () => {
		const job = jobs.run("serve", command().exec);
		jobs.stop(job.id, "person");
		await pass(10);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ wake: false });
		expect(sent[0].text).toContain("The person stopped");
	});
	it("cancels a wake-up", async () => {
		const w = jobs.wakeUp(60, "check");
		jobs.stop(w.id, "agent");
		await pass(120_000);
		expect(sent).toEqual([]);
	});
	it("an id that isn't there names the ones that are", () => {
		const job = jobs.run("serve", command().exec);
		expect(() => jobs.stop("bg99", "agent")).toThrow(job.id);
	});
	it("closing the session ends everything quietly", async () => {
		const c = command();
		jobs.run("serve", c.exec);
		jobs.wakeUp(60, "check");
		jobs.close();
		await pass(120_000);
		expect(c.state.killed).toBe(true);
		expect(sent).toEqual([]);
	});
});

describe("waiting before pi exits", () => {
	it("lasts until the background commands have reported, or the limit", async () => {
		const c = command();
		jobs.run("npm test", c.exec);
		let done = false;
		void jobs.settled(60_000).then(() => {
			done = true;
		});
		await pass(1_000);
		expect(done).toBe(false);
		c.end(0);
		await pass(300);
		expect(done).toBe(true);
		expect(sent).toHaveLength(1);

		jobs.run("hangs", command().exec);
		let late = false;
		void jobs.settled(60_000).then(() => {
			late = true;
		});
		await pass(61_000);
		expect(late).toBe(true);
	});
});
