/**
 * The tools an agent has for work that goes on while it does something else. The names and parameters are
 * Qwen Code's: `is_background` on the shell tool, `monitor`, `loop_wakeup` and `task_stop`.
 *
 * A command given to any of them passes the gate as a `bash` command does (`commandOf`), before it gets
 * here. `loop_wakeup` and `task_stop` start nothing, so they pass without a question.
 *
 * pi's own `bash` is replaced by one that also takes `is_background` and otherwise is pi's. One that another
 * extension put there, such as a sandbox's, is left alone, and then nothing here runs commands: they would
 * go around it. The same holds for a session that was given no `bash` at all.
 */

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createLocalBashOperations } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { visible, visibleLine } from "../visible.ts";
import {
	brief,
	duration,
	EVENTS,
	type Exec,
	IDLE_MS,
	type Job,
	Jobs,
	type Wake,
	type Wakeup,
} from "./jobs.ts";
import {
	JOB_MESSAGE,
	leftOver,
	STOPPED_MESSAGE,
	TRACK_ENTRY,
	type Track,
	WAKEUP_MESSAGE,
} from "./messages.ts";

/** How long pi waits for background commands before a run with no one there exits. */
const EXIT_WAIT_MS = 30 * 60_000;
/** Before that the agent is told what still runs, unless it ends this soon. */
const EXIT_NOTICE_MS = 10_000;
/** A message sent as the agent settles is on its way this long. */
const DELIVERY_MS = 500;
const MESSAGES = { job: JOB_MESSAGE, wakeup: WAKEUP_MESSAGE, stopped: STOPPED_MESSAGE };
const STATUS_KEY = "pi-guru-jobs";

/** With `waits`: this session can run commands in the background as well. */
const wakeupAbout = (waits: boolean) =>
	[
		"Be sent your own note after a delay, once or, with repeat, again and again (at least 5 minutes apart) until you stop it or 24 hours after the person last wrote. End your turn after setting it.",
		waits
			? "Its main use is to check that long work, such as a subagent, has not stalled. The note comes with how long each background command has run and when it last printed something. Silence alone proves nothing: many commands print only at the end, so look at the files it writes, its log or its processes before you stop it. Stop a repeating wake-up once the work is done."
			: "Use it to look again later at something that will not report to you. Stop a repeating wake-up once it has served its purpose.",
		...(waits
			? [
					"Each wake-up costs a turn. To wait for something a command can test, such as a CI run or a deploy, use a loop with bash and is_background instead. You are told on your own when a background command ends.",
				]
			: ["Each wake-up costs a turn."]),
		"Lost when pi closes.",
	].join(" ");
const STOP_ABOUT = "Stop a background command or a monitor, or cancel a wake-up, by its id (bg1, wake2).";
const MONITOR_ABOUT = `Run a command that keeps printing, and be woken with its new lines while you do something else or have ended your turn: \`tail -f app.log\`, or a loop that polls for something and prints only what is new, such as new issues. Print only what matters; filter with grep --line-buffered. It is stopped after max_events lines (default ${EVENTS.default}) or idle_timeout_ms without output (default 5 minutes): set that higher, up to 24 hours, for something that is rarely news. To be told once, when something is done or has become true, use bash with is_background: true.`;

interface ToolText {
	content: { type: "text"; text: string }[];
	details: undefined;
}
const said = (text: string): ToolText => ({ content: [{ type: "text", text }], details: undefined });

/** What newer versions of pi have that the types we build against may not. */
interface NewerPi {
	getSettings?: () => { shellPath?: string; shellCommandPrefix?: string };
}

export class Background {
	private readonly jobs: Jobs;
	private readonly pi: ExtensionAPI;
	private ctx: ExtensionContext | undefined;
	private folder: string | undefined;
	/** Sent, and not seen in the conversation yet. */
	private readonly onTheWay = new Map<string, Wake>();
	private readonly noticed = new Set<string>();
	private check: NodeJS.Timeout | undefined;

	constructor(pi: ExtensionAPI) {
		this.pi = pi;
		this.jobs = new Jobs({
			dir: () => {
				this.folder ??= mkdtempSync(join(tmpdir(), "pi-guru-jobs-"));
				return this.folder;
			},
			send: (wake) => this.send(wake),
			changed: () => this.showStatus(),
		});
	}

	/** Add the tools. Called as the session starts, once every extension has registered its own. */
	start(ctx: ExtensionContext, enabled: boolean): void {
		this.ctx = ctx;
		const newer = this.pi as unknown as NewerPi;
		if (!enabled || !newer.getSettings) return;
		for (const [type, label] of [
			[JOB_MESSAGE, "background"],
			[STOPPED_MESSAGE, "background"],
			[WAKEUP_MESSAGE, "wake-up"],
		])
			registerRenderer(this.pi, type, label);
		const runs = this.mayRunCommands();
		if (runs) {
			this.addBash(exits(ctx));
			if (!exits(ctx)) this.addMonitor();
		}
		if (!exits(ctx)) this.addWakeup(runs);
		this.addStop();
		this.sayWhatEnded(ctx);
	}

	/** After a reload or a resume: the agent may still be waiting for what ended with the last session. */
	private sayWhatEnded(ctx: ExtensionContext): void {
		const { ids, last } = leftOver(ctx.sessionManager.getBranch() as Parameters<typeof leftOver>[0]);
		this.jobs.idsAfter(last);
		if (ids.length === 0) return;
		this.pi.sendMessage(
			{
				customType: JOB_MESSAGE,
				content: `pi was closed or reloaded, which ended what was running or set: ${ids.join(", ")}. Nothing more will come from them. Start again only what is still needed.`,
				display: true,
				details: { headline: `ended with the last session: ${ids.join(", ")}`, over: ids },
			},
			{ triggerTurn: false },
		);
	}

	/** Whether this is a tool of ours that starts nothing. */
	startsNothing(toolName: string): boolean {
		return toolName !== "monitor" && this.owns(toolName);
	}

	/** Whether a call to this tool reaches ours, and not one of that name from another extension. */
	owns(toolName: string): boolean {
		const about = {
			loop_wakeup: [wakeupAbout(true), wakeupAbout(false)],
			task_stop: [STOP_ABOUT],
			monitor: [MONITOR_ABOUT],
		}[toolName];
		if (about === undefined) return false;
		return this.pi.getAllTools().some((t) => t.name === toolName && about.includes(t.description));
	}

	/** The background commands running now. */
	running(): Job[] {
		return this.jobs.list().filter((i): i is Job => i.kind !== "wakeup");
	}

	/** A turn starts: what was sent has reached the agent, unless pi still has it queued. */
	taken(ctx: ExtensionContext): void {
		this.jobs.taken(this.queued(ctx));
	}

	/** The wake-ups pi has not put in the conversation yet. */
	private queued(ctx: ExtensionContext): Set<string> {
		if (this.onTheWay.size > 0) this.arrived(ctx);
		return new Set([...this.onTheWay.values()].filter((w) => w.kind === "wakeup").map((w) => w.id));
	}

	personWrote(): void {
		this.jobs.personWrote();
	}

	/** With no one there pi exits once the agent is done, so let what it started finish and report first. */
	async beforeExit(ctx: ExtensionContext): Promise<void> {
		if (!exits(ctx)) return;
		await this.jobs.settled(EXIT_NOTICE_MS);
		const left = this.running();
		const fresh = left.filter((j) => !this.noticed.has(j.id));
		if (fresh.length === 0) return this.jobs.settled(EXIT_WAIT_MS);
		for (const j of fresh) this.noticed.add(j.id);
		this.send({
			...{ kind: "job", id: "", wake: true, over: false, headline: "waiting for background commands" },
			text: `Still running: ${left.map((j) => `${j.id} (${brief(j.command)})`).join(", ")}. This run ends when they have ended, or in 30 minutes. Stop what you no longer need with task_stop; for the rest, end your turn and you will be told.`,
		});
	}

	/** The agent is done for now. A message that never arrived, such as one Esc took off the queue, goes again. */
	settled(aborted: boolean, ctx: ExtensionContext): void {
		// After Esc, new output waits until the person writes: `turn_start` lets it through.
		if (!aborted) this.taken(ctx);
		clearTimeout(this.check);
		if (this.onTheWay.size === 0) return;
		this.check = setTimeout(() => {
			try {
				if (!ctx.isIdle()) return; // it settles again
				this.arrived(ctx);
				for (const [message, wake] of [...this.onTheWay])
					this.send({ ...wake, wake: wake.wake && !aborted }, message);
				this.jobs.wokeUp(this.queued(ctx));
			} catch {
				// The session was replaced meanwhile.
			}
		}, DELIVERY_MS);
	}

	/** The messages for the model, without the second copy of one that was sent again and was only late. */
	once<T>(messages: T[]): T[] {
		const seen = new Set<string>();
		return messages.filter((m) => {
			const { customType, details } = m as { customType?: string; details?: { message?: unknown } };
			const id = customType?.startsWith("pi-guru:") ? details?.message : undefined;
			if (typeof id !== "string") return true;
			if (seen.has(id)) return false;
			seen.add(id);
			return true;
		});
	}

	/** Forget the messages that are in the conversation. */
	private arrived(ctx: ExtensionContext): void {
		for (const e of ctx.sessionManager.getBranch()) {
			if (e.type !== "custom_message") continue;
			this.onTheWay.delete(String((e.details as { message?: unknown } | undefined)?.message));
		}
	}

	close(): void {
		clearTimeout(this.check);
		this.jobs.close();
		this.ctx = undefined;
		if (this.folder === undefined) return;
		try {
			rmSync(this.folder, { recursive: true, force: true });
		} catch {
			// Something still holds it; it is in the temporary folder.
		}
		this.folder = undefined;
	}

	/** `/jobs`: what is running and waiting, to stop one; `/jobs stop <id>` or `/jobs stop all`. */
	async command(args: string, ctx: ExtensionContext): Promise<void> {
		const list = this.jobs.list();
		const [verb, id] = args.trim().split(/\s+/);
		if (list.length === 0) {
			ctx.ui.notify("pi-guru: nothing is running in the background, and no wake-up is set", "info");
			return;
		}
		if (verb === "stop" && id) {
			for (const one of id === "all" ? list.map((i) => i.id) : [id]) this.stop(one, ctx);
			return;
		}
		if (verb) {
			ctx.ui.notify("pi-guru: use /jobs, /jobs stop <id> or /jobs stop all", "warning");
			return;
		}
		const lines = list.map(describe);
		const keep = "Leave them running";
		const picked = await ctx.ui.select("Running and waiting. Choose one to stop it.", [keep, ...lines]);
		const at = picked === undefined ? -1 : lines.indexOf(picked);
		if (at !== -1) this.stop(list[at].id, ctx);
	}

	private stop(id: string, ctx: ExtensionContext): void {
		try {
			ctx.ui.notify(`pi-guru: ${visibleLine(this.jobs.stop(id, "person"))}`, "info");
		} catch (err) {
			ctx.ui.notify(`pi-guru: ${(err as Error).message}`, "warning");
		}
	}

	private mayRunCommands(): boolean {
		const bash = this.pi.getAllTools().find((t) => t.name === "bash");
		return (
			bash !== undefined &&
			/^<?builtin:/.test(bash.sourceInfo.path) &&
			this.pi.getActiveTools().includes("bash")
		);
	}

	/** The shell and the prefix pi's own bash would use now. */
	private shell(): { shellPath?: string; commandPrefix?: string } {
		const settings = (this.pi as unknown as Required<NewerPi>).getSettings();
		return { shellPath: settings.shellPath, commandPrefix: settings.shellCommandPrefix };
	}

	/** The command as pi's own bash would run it now: its shell, prefix, folder and variables. */
	private async exec(command: string, ctx: ExtensionContext): Promise<Exec> {
		const shell = this.shell();
		let run: Exec | undefined;
		const take = createBashToolDefinition(ctx.cwd, {
			...shell,
			operations: {
				exec: async (whole, cwd, { env }) => {
					const ops = createLocalBashOperations({ shellPath: shell.shellPath });
					run = (onData, signal) => ops.exec(whole, cwd, { onData, signal, env });
					return { exitCode: 0 };
				},
			},
		});
		await take.execute("", { command }, undefined, undefined, ctx);
		if (!run) throw new Error("This command can't run in the background.");
		return run;
	}

	private addBash(exiting: boolean): void {
		const own = createBashToolDefinition(process.cwd());
		this.pi.registerTool({
			...own,
			promptGuidelines: [
				...(own.promptGuidelines ?? []),
				"Set is_background: true on bash for anything that takes more than about a minute, and for servers. You are told when it ends, with its last output: do other work or end your turn, and don't sleep or poll for it. To wait for something, such as a CI run, run a loop that ends when it is true this way: until <it has finished, whether it worked or not>; do sleep 30; done; <print the result>. Give such a loop a timeout, since it may never come true. Don't use & or nohup.",
				...(exiting
					? [
							"This run ends only when the background commands of bash have ended: stop a server with task_stop once you are done with it.",
						]
					: []),
			],
			parameters: Type.Object({
				...own.parameters.properties,
				is_background: Type.Optional(
					Type.Boolean({
						description:
							"Run it in the background: this returns at once and you are told when the command ends. A timeout given with it stops the command. The exit code of this call only says that it started.",
					}),
				),
			}),
			execute: async (id, params, signal, onUpdate, ctx) => {
				const { is_background, ...rest } = params as {
					command: string;
					timeout?: number;
					is_background?: boolean;
				};
				if (is_background !== true)
					return createBashToolDefinition(ctx.cwd, this.shell()).execute(id, rest, signal, onUpdate, ctx);
				const { command, timeout } = rest;
				if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0 && timeout < 2_000_000))
					throw new Error("Invalid timeout: must be a number of seconds.");
				const job = this.jobs.run(command, await this.exec(command, ctx), {
					timeoutMs: timeout === undefined ? undefined : timeout * 1000,
				});
				this.track({ started: job.id });
				const text = `Running in the background as ${job.id}. You will be told when it ends; don't wait or poll for it. Output so far is in ${job.log}`;
				// Scripts in codemode get this in place of the text.
				const structuredContent = { output: text, truncated: false, exit_code: 0, wall_time_seconds: 0 };
				return Object.assign(said(text), { structuredContent });
			},
		});
	}

	private addMonitor(): void {
		this.pi.registerTool({
			name: "monitor",
			label: "monitor",
			description: MONITOR_ABOUT,
			promptSnippet: "Watch a command's output and be woken by new lines",
			parameters: Type.Object({
				command: Type.String({ description: "Shell command to run; each line it prints is sent to you" }),
				description: Type.Optional(Type.String({ description: "What it watches, in a few words" })),
				max_events: Type.Optional(
					Type.Integer({ description: `Stop after this many lines. At most ${EVENTS.max}.` }),
				),
				idle_timeout_ms: Type.Optional(
					Type.Integer({ description: `Stop after this long without output. At most ${IDLE_MS.max}.` }),
				),
			}),
			execute: async (_id, p, _signal, _onUpdate, ctx) => {
				const job = this.jobs.watch(p.command, await this.exec(p.command, ctx), {
					maxEvents: p.max_events,
					idleMs: p.idle_timeout_ms,
				});
				this.track({ started: job.id });
				return said(`Watching as ${job.id}. New lines will be sent to you. All output: ${job.log}`);
			},
		});
	}

	private addWakeup(waits: boolean): void {
		this.pi.registerTool({
			name: "loop_wakeup",
			label: "wake-up",
			description: wakeupAbout(waits),
			promptSnippet: "Wake yourself up later with a note",
			parameters: Type.Object({
				delaySeconds: Type.Number({ description: "Seconds from now, from 60 to 3600" }),
				prompt: Type.String({ description: "The note you will get: what to check and what to do then" }),
				reason: Type.Optional(Type.String({ description: "Why this delay, in one short sentence" })),
				repeat: Type.Optional(
					Type.Boolean({
						description: "Come again after the same delay (300 or more) each time, until task_stop",
					}),
				),
			}),
			execute: async (_id, p) => {
				const w = this.jobs.wakeUp(p.delaySeconds, p.prompt, p.reason, p.repeat === true);
				this.track({ started: w.id });
				const time = duration(w.seconds * 1000);
				return said(
					w.repeat
						? `Wake-up ${w.id} is set for every ${time}. End your turn. Stop it with task_stop when it is no longer needed.`
						: `Wake-up ${w.id} is set for ${time} from now. End your turn.`,
				);
			},
		});
	}

	private addStop(): void {
		this.pi.registerTool({
			name: "task_stop",
			label: "stop task",
			description: STOP_ABOUT,
			parameters: Type.Object({ task_id: Type.String({ description: "The id, such as bg1 or wake2" }) }),
			execute: async (_id, p) => {
				const what = this.jobs.stop(p.task_id, "agent");
				this.track({ over: p.task_id });
				return said(what);
			},
		});
	}

	private track(data: Track): void {
		this.pi.appendEntry<Track>(TRACK_ENTRY, data);
	}

	private send(wake: Wake, message: string = randomUUID()): void {
		this.onTheWay.set(message, wake);
		this.pi.sendMessage(
			{
				customType: MESSAGES[wake.kind],
				content: wake.text,
				display: true,
				details: { headline: wake.headline, over: wake.over ? [wake.id] : [], message },
			},
			wake.wake
				? { triggerTurn: true, deliverAs: wake.kind === "wakeup" ? "followUp" : "steer" }
				: { triggerTurn: false },
		);
	}

	private showStatus(): void {
		const running = this.running().length;
		const due = this.jobs
			.list()
			.flatMap((i) => (i.kind === "wakeup" ? [i.dueAt] : []))
			.sort((a, b) => a - b)[0];
		const parts = [
			...(running > 0 ? [`${running} in background`] : []),
			...(due === undefined ? [] : [`wake-up ${clock(due)}`]),
		];
		this.ctx?.ui.setStatus(STATUS_KEY, parts.length > 0 ? `${parts.join(" · ")} (/jobs)` : undefined);
	}
}

/** `-p` and JSON mode: pi exits when the agent is done, so nothing can wake it later. */
const exits = (ctx: ExtensionContext) => ctx.mode === "print" || ctx.mode === "json";

const clock = (at: number) =>
	new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

function describe(item: Job | Wakeup): string {
	if (item.kind === "wakeup")
		return visibleLine(
			`${item.id} · wakes the agent ${item.repeat ? `every ${duration(item.seconds * 1000)}, next at` : "at"} ${clock(item.dueAt)}: ${item.prompt}`,
		);
	const what = item.kind === "watch" ? "watching" : "running";
	return visibleLine(`${item.id} · ${what} for ${duration(Date.now() - item.startedAt)}: ${item.command}`);
}

function registerRenderer(pi: ExtensionAPI, type: string, label: string): void {
	pi.registerMessageRenderer<{ headline?: string }>(type, (message, { expanded }, theme) => {
		const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
		const headline = visibleLine(message.details?.headline ?? "").slice(0, 200);
		box.addChild(new Text(`${theme.fg("accent", `[pi-guru ${label}]`)} ${headline}`, 0, 0));
		const text = typeof message.content === "string" ? message.content : "";
		if (expanded) box.addChild(new Text(theme.fg("dim", visible(text)), 0, 0));
		return box;
	});
}
