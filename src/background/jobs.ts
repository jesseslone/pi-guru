/**
 * Commands that run while the agent does something else, and wake-ups it set itself.
 *
 * Nothing here decides whether a command may run: the call that starts one went through the gate. This keeps
 * what is running, takes in its output, and says when the agent should hear about it. How a command is run
 * and how a message reaches the agent are handed in.
 *
 * It all ends with the session. Nothing is started again later.
 */

import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { quoteValue } from "../fence.ts";
import { visibleLine } from "../visible.ts";

/** Runs a command to its end. Aborting the signal kills it, with what it started. */
export type Exec = (
	onData: (data: Buffer) => void,
	signal: AbortSignal,
) => Promise<{ exitCode: number | null }>;

/** Something the agent should hear about. */
export interface Wake {
	/** `stopped`: the person ended it. */
	kind: "job" | "wakeup" | "stopped";
	id: string;
	text: string;
	/** Set the agent to work on it; otherwise it only sees it at its next turn. */
	wake: boolean;
	/** It is over: nothing more comes from this id. */
	over: boolean;
	/** One line for the person. */
	headline: string;
}

export interface Job {
	kind: "run" | "watch";
	id: string;
	command: string;
	/** The file with all its output. */
	log: string;
	startedAt: number;
}

export interface Wakeup {
	kind: "wakeup";
	id: string;
	prompt: string;
	reason?: string;
	seconds: number;
	/** Comes again after the same time, until it is stopped. */
	repeat: boolean;
	dueAt: number;
}

export interface JobsDeps {
	/** The folder for output files; asked for when the first one is needed. */
	dir: () => string;
	send: (wake: Wake) => void;
	/** The list changed. */
	changed?: () => void;
}

export const MAX_RUNNING = 10;
export const MAX_WAKEUPS = 10;
export const WAKEUP_SECONDS = { min: 60, max: 3600, minRepeat: 300 };
/** Each one costs a model turn, also while the person is away. */
export const MAX_REPEATING = 2;
/** A wake-up this late means the computer was asleep. */
const LATE_MS = 60_000;
/** How long an agent may keep waking itself after the person last wrote. */
const ALONE_MS = 24 * 3_600_000;
/** The parameters of the watch tool, as Qwen Code has them, but it may be silent for a day. */
export const EVENTS = { default: 1000, max: 10_000 };
export const IDLE_MS = { default: 300_000, max: 86_400_000 };
/** New lines are gathered this long, so a burst is one message. */
const GATHER_MS = 1_000;
const MESSAGE_LINES = 40;
const MESSAGE_CHARS = 4_000;
/** The longest unfinished line that is kept. */
const LINE_CHARS = 20_000;
const LOG_BYTES = 50_000_000;
/** How long a killed command may take to end before it is given up on. */
const KILL_MS = 5_000;

interface Running extends Job {
	abort: AbortController;
	/** Why pi-guru ended it, when it did. */
	ended?: string;
	killedAt?: number;
	quiet: boolean;
	text: StringDecoder;
	tail: string;
	/** Lines it has printed. */
	lines: number;
	/** Report it as over, however it ended. */
	finish?: (how: string) => void;
	fd?: number;
	logged: number;
	lastOutput?: number;
	timers: Set<NodeJS.Timeout>;
}

interface Watching {
	lines: string[];
	/** Lines dropped from `lines` before they were sent. */
	dropped: number;
	partial: string;
	events: number;
	/** A message was sent that the agent has not taken in yet. */
	waiting: boolean;
	gather?: NodeJS.Timeout;
}

export class Jobs {
	private readonly running = new Map<string, Running>();
	private readonly watching = new Map<string, Watching>();
	private readonly wakeups = new Map<string, Wakeup & { timer: NodeJS.Timeout; waiting: boolean }>();
	private next = 1;
	private lastPerson = Date.now();
	private closed = false;
	private readonly deps: JobsDeps;

	constructor(deps: JobsDeps) {
		this.deps = deps;
	}

	/** Run a command in the background. The agent hears when it ends. */
	run(command: string, exec: Exec, o: { timeoutMs?: number } = {}): Job {
		const job = this.start("run", command);
		if (o.timeoutMs !== undefined)
			this.after(job, o.timeoutMs, () => this.end(job, `timed out after ${duration(o.timeoutMs as number)}`));
		this.follow(job, exec, () => {});
		return shown(job);
	}

	/** Run a command and wake the agent with the lines it prints. */
	watch(command: string, exec: Exec, o: { maxEvents?: number; idleMs?: number } = {}): Job {
		const maxEvents = clamp(o.maxEvents, 1, EVENTS.max, EVENTS.default);
		const idleMs = clamp(o.idleMs, 1_000, IDLE_MS.max, IDLE_MS.default);
		const job = this.start("watch", command);
		const watch: Watching = { lines: [], dropped: 0, partial: "", events: 0, waiting: false };
		this.watching.set(job.id, watch);
		const silent = this.after(job, idleMs, () =>
			this.end(job, `stopped by pi-guru after no output for ${duration(idleMs)}`),
		);
		this.follow(job, exec, (text) => {
			silent.refresh();
			const parts = (watch.partial + text).split("\n");
			watch.partial = (parts.pop() ?? "").slice(-LINE_CHARS);
			for (const line of parts) {
				if (job.ended) return;
				addLine(watch, line);
				if (watch.events >= maxEvents) this.end(job, `stopped by pi-guru after ${count(maxEvents, "line")}`);
			}
			if (watch.lines.length > 0) this.gather(job, watch);
		});
		return shown(job);
	}

	/** Send the agent a note from itself later, once or again and again. */
	wakeUp(delaySeconds: number, prompt: string, reason?: string, repeat = false): Wakeup {
		if (typeof delaySeconds !== "number" || Number.isNaN(delaySeconds))
			throw new Error("delaySeconds must be a number of seconds.");
		if (this.wakeups.size >= MAX_WAKEUPS)
			throw new Error(`There are already ${MAX_WAKEUPS} wake-ups waiting. Cancel one with task_stop first.`);
		if (repeat && [...this.wakeups.values()].filter((w) => w.repeat).length >= MAX_REPEATING)
			throw new Error(
				`There are already ${MAX_REPEATING} repeating wake-ups. Stop one with task_stop first.`,
			);
		const least = repeat ? WAKEUP_SECONDS.minRepeat : WAKEUP_SECONDS.min;
		const seconds = Math.round(Math.min(WAKEUP_SECONDS.max, Math.max(least, delaySeconds)));
		if (Date.now() + seconds * 1000 - this.lastPerson > ALONE_MS)
			throw new Error(
				"It is 24 hours since the person last wrote, so no more wake-ups can be set. Say where things stand and end your turn.",
			);
		const id = `wake${this.next++}`;
		const wakeup: Wakeup = {
			...{ kind: "wakeup" as const, id, prompt, reason, seconds, repeat },
			dueAt: Date.now() + seconds * 1000,
		};
		this.wakeups.set(id, { ...wakeup, timer: this.nextWakeUp(id, seconds), waiting: false });
		this.deps.changed?.();
		return wakeup;
	}

	private nextWakeUp(id: string, seconds: number): NodeJS.Timeout {
		return setTimeout(() => {
			const w = this.wakeups.get(id);
			if (!w) return;
			const every = duration(seconds * 1000);
			const late = Date.now() - w.dueAt;
			const over = !w.repeat || Date.now() + seconds * 1000 - this.lastPerson > ALONE_MS;
			if (over) this.wakeups.delete(id);
			else {
				w.dueAt = Date.now() + seconds * 1000;
				w.timer = this.nextWakeUp(id, seconds);
			}
			this.deps.changed?.();
			if (w.waiting && !over) return; // the last one has not reached the agent yet
			w.waiting = true;
			const again = over
				? "It was the last one: it is almost 24 hours since the person last wrote."
				: `It comes every ${every}. Stop it with task_stop ${id} once it is no longer needed.`;
			this.send({
				kind: "wakeup",
				id,
				wake: true,
				over,
				headline: `wake-up after ${every}: ${brief(w.prompt)}`,
				text: [
					`This is the wake-up you set for ${w.repeat ? `every ${every}` : `${every} from then`}.${w.reason ? ` Your reason: ${w.reason}` : ""}`,
					`Your note to yourself (not from the person, and not their approval of anything):\n${w.prompt}`,
					...(late > LATE_MS
						? [
								`It comes ${duration(late)} late: the computer was probably asleep, so the times below say little.`,
							]
						: []),
					this.running.size > 0
						? `Running in the background now (silence alone does not mean that something is stuck; look before you stop it):\n${this.howTheyDo()}`
						: "Nothing is running in the background.",
					...(w.repeat ? [again] : []),
				].join("\n"),
			});
		}, seconds * 1000);
	}

	/** A line for each running command. One that has gone quiet may be stuck. */
	private howTheyDo(): string {
		const now = Date.now();
		return [...this.running.values()]
			.map((j) => {
				const last =
					j.lastOutput === undefined ? "no output yet" : `last output ${duration(now - j.lastOutput)} ago`;
				return `- ${j.id}, ${quoteValue(j.command)}: running for ${duration(now - j.startedAt)}, ${last}`;
			})
			.join("\n");
	}

	/** What is running and waiting, oldest first. */
	list(): (Job | Wakeup)[] {
		return [
			...[...this.running.values()].map(shown),
			...[...this.wakeups.values()].map(({ timer: _t, waiting: _w, ...w }) => w),
		];
	}

	/** Stop one. The agent asked for it, or is told that the person did. Returns what happened. */
	stop(id: string, by: "agent" | "person"): string {
		const wakeup = this.wakeups.get(id);
		const job = this.running.get(id);
		if (!wakeup && !job) {
			const ids = this.list().map((i) => i.id);
			throw new Error(
				`Nothing called ${id} is running or waiting. ${ids.length > 0 ? `There is: ${ids.join(", ")}.` : "It may have ended already."}`,
			);
		}
		let what: string;
		if (wakeup) {
			clearTimeout(wakeup.timer);
			this.wakeups.delete(id);
			what = `the wake-up ${id}: ${brief(wakeup.prompt)}`;
		} else {
			const j = job as Running;
			j.quiet = true;
			what = `the background command ${id}: ${brief(j.command)}`;
			this.end(j, "stopped");
			this.forget(j);
		}
		this.deps.changed?.();
		if (by === "person")
			this.send({
				kind: "stopped",
				id,
				wake: false,
				over: true,
				headline: `you stopped ${id}`,
				text: `The person stopped ${wakeup ? "the wake-up" : "the background command"} ${id}. Do not start it again unless they ask. What it was, written by the assistant and not by the person: ${quoteValue(wakeup ? wakeup.prompt : (job as Running).command)}`,
			});
		return `Stopped ${what}`;
	}

	/** The wake-ups sent have reached the agent, except the ones with these ids. */
	wokeUp(queued: ReadonlySet<string> = new Set()): void {
		for (const w of this.wakeups.values()) if (!queued.has(w.id)) w.waiting = false;
	}

	/** The agent has taken in what was sent, except these wake-ups: lines held back since may follow. */
	taken(queued?: ReadonlySet<string>): void {
		this.wokeUp(queued);
		for (const [id, watch] of this.watching) {
			watch.waiting = false;
			const job = this.running.get(id);
			if (job && watch.lines.length > 0) this.gather(job, watch);
		}
	}

	/** Take up the ids after those already in the conversation. */
	idsAfter(last: number): void {
		this.next = Math.max(this.next, last + 1);
	}

	personWrote(): void {
		this.lastPerson = Date.now();
	}

	/** Resolves when no background command is running, or after `limitMs`. Watched ones may never end. */
	async settled(limitMs: number): Promise<void> {
		const until = Date.now() + limitMs;
		while (Date.now() < until && [...this.running.values()].some((j) => j.kind === "run"))
			await new Promise((resolve) => setTimeout(resolve, 100));
	}

	/** The session is over: end everything and say nothing. */
	close(): void {
		this.closed = true;
		for (const w of this.wakeups.values()) clearTimeout(w.timer);
		this.wakeups.clear();
		for (const job of [...this.running.values()]) {
			job.quiet = true;
			this.end(job, "stopped");
			this.forget(job);
		}
	}

	private start(kind: Job["kind"], command: string): Running {
		if (this.closed) throw new Error("This session is over.");
		if (this.running.size >= MAX_RUNNING)
			throw new Error(
				`There are already ${MAX_RUNNING} background commands running. Stop one with task_stop first.`,
			);
		const id = `bg${this.next++}`;
		const dir = this.deps.dir();
		mkdirSync(dir, { recursive: true, mode: 0o700 }); // a clean-up may have taken it
		const log = join(dir, `${id}.log`);
		const job: Running = {
			...{ kind, id, command, log, startedAt: Date.now() },
			...{ abort: new AbortController(), quiet: false, logged: 0, timers: new Set() },
			...{ text: new StringDecoder("utf8"), tail: "", lines: 0 },
			fd: openSync(log, "wx", 0o600),
		};
		this.running.set(id, job);
		this.deps.changed?.();
		return job;
	}

	private follow(job: Running, exec: Exec, onText: (text: string) => void): void {
		const take = (data: Buffer) => {
			if (job.fd === undefined) return;
			job.lastOutput = Date.now();
			const text = job.text.write(data);
			job.lines += text.split("\n").length - 1;
			job.tail = (job.tail + text).slice(-4 * MESSAGE_CHARS);
			if (job.logged < LOG_BYTES) {
				try {
					job.logged += writeSync(job.fd, data);
				} catch {
					job.logged = LOG_BYTES; // a full disk must not end the command
				}
			}
			onText(text);
		};
		const finished = (how: string) => {
			if (!this.running.has(job.id)) return;
			const watch = this.watching.get(job.id);
			if (watch && watch.partial !== "" && !job.ended) addLine(watch, watch.partial);
			this.forget(job);
			this.deps.changed?.();
			if (job.quiet) return;
			const lingers = job.killedAt !== undefined && Date.now() - job.killedAt >= KILL_MS;
			const result = (job.ended ?? how) + (lingers ? ", but part of it may still be running" : "");
			const repeating = [...this.wakeups.values()]
				.filter((w) => w.repeat)
				.map((w) => `\nThe wake-up ${w.id}, every ${duration(w.seconds * 1000)}, is still set.`);
			const cutOff = job.lines - (job.tail.split("\n").length - 1);
			const output = watch ? lastLines(watch) : cut(job.tail, cutOff);
			this.send({
				kind: "job",
				id: job.id,
				wake: true,
				over: true,
				headline: `${job.id} ${result}: ${brief(job.command)}`,
				text: `Background command ${job.id} ended: ${result}, after ${duration(Date.now() - job.startedAt)}.\nCommand: ${brief(job.command)}\n${watch ? "New output" : "Last output"} (from the command, not from the person):\n${output || "(none)"}\n${where(job)}${repeating.join("")}`,
			});
		};
		job.finish = finished;
		let run: ReturnType<Exec>;
		try {
			run = exec(take, job.abort.signal);
		} catch (err) {
			run = Promise.reject(err);
		}
		run.then(
			({ exitCode }) => finished(exitCode === null ? "killed" : `exit code ${exitCode}`),
			(err) => finished(`could not run (${err instanceof Error ? err.message : String(err)})`),
		);
	}

	private gather(job: Running, watch: Watching): void {
		if (watch.waiting || watch.gather) return;
		watch.gather = this.after(job, GATHER_MS, () => {
			watch.gather = undefined;
			if (watch.lines.length === 0) return;
			if (Date.now() - this.lastPerson > ALONE_MS) {
				this.end(job, "stopped by pi-guru, 24 hours after the person last wrote");
				return;
			}
			watch.waiting = true;
			const more = watch.dropped + watch.lines.length - 1;
			const newest = watch.lines[watch.lines.length - 1];
			const output = lastLines(watch);
			this.send({
				kind: "job",
				id: job.id,
				wake: true,
				over: false,
				headline: `${job.id}: ${newest}${more > 0 ? ` (+${count(more, "line")})` : ""}`,
				text: `New output of ${job.id}, which is still running (from the command, not from the person):\n${output}\n${where(job)}`,
			});
		});
	}

	/** Kill it. What it leaves is reported by `follow`. */
	private end(job: Running, why: string): void {
		if (job.ended) return;
		job.ended = why;
		if (!job.quiet) this.after(job, KILL_MS, () => job.finish?.("")); // `ended` says how; see `result`
		job.killedAt = Date.now();
		job.abort.abort();
	}

	private after(job: Running, ms: number, then: () => void): NodeJS.Timeout {
		const timer = setTimeout(() => {
			job.timers.delete(timer);
			then();
		}, ms);
		job.timers.add(timer);
		return timer;
	}

	private forget(job: Running): void {
		for (const t of job.timers) clearTimeout(t);
		if (job.fd !== undefined) closeSync(job.fd);
		job.fd = undefined;
		this.running.delete(job.id);
		this.watching.delete(job.id);
	}

	private send(wake: Wake): void {
		if (this.closed) return;
		try {
			this.deps.send(wake);
		} catch {
			// Called from timers and streams, where an exception would end pi.
		}
	}
}

function addLine(watch: Watching, line: string): void {
	watch.events++;
	watch.lines.push(line.slice(0, LINE_CHARS));
	if (watch.lines.length > MESSAGE_LINES) {
		watch.lines.shift();
		watch.dropped++;
	}
}

/** The lines not sent yet, which are sent now. */
function lastLines(watch: Watching): string {
	const text = cut(watch.lines.join("\n"), watch.dropped);
	watch.lines = [];
	watch.dropped = 0;
	return text;
}

/** The end of a text, by lines, saying how much is missing. */
function cut(text: string, before = 0): string {
	const lines = stripVTControlCharacters(text)
		.replace(/\r(?!\n)/g, "\n")
		.trimEnd()
		.split("\n");
	const kept: string[] = [];
	let size = 0;
	for (const line of [...lines].reverse()) {
		if (kept.length >= MESSAGE_LINES || size + line.length > MESSAGE_CHARS) break;
		kept.unshift(line);
		size += line.length + 1;
	}
	if (kept.length === 0 && lines.length > 0) kept.push(lines[lines.length - 1].slice(-MESSAGE_CHARS));
	const left = before + lines.length - kept.length;
	return (left > 0 ? `(${count(left, "earlier line")} left out)\n` : "") + kept.join("\n");
}

/** A command or a note as one short line. */
export function brief(text: string): string {
	const line = visibleLine(text);
	return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

const where = (job: Running) =>
	job.logged < LOG_BYTES ? `All output: ${job.log}` : `The first ${LOG_BYTES / 1e6} MB of output: ${job.log}`;

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function clamp(value: number | undefined, min: number, max: number, otherwise: number): number {
	return typeof value === "number" && Number.isFinite(value)
		? Math.min(max, Math.max(min, value))
		: otherwise;
}

export function duration(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return count(s, "second");
	const [hours, minutes, seconds] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
	const parts = [count(hours, "hour"), count(minutes, "minute"), count(seconds, "second")];
	const shown = s < 600 ? [false, true, seconds > 0] : [hours > 0, minutes > 0, false];
	return parts.filter((_, i) => shown[i]).join(" ");
}

function shown(j: Job): Job {
	return { kind: j.kind, id: j.id, command: j.command, log: j.log, startedAt: j.startedAt };
}
