/**
 * Drives the real extension handlers (tool_call, tool_result, session_start, turn_end) with a fake pi:
 * a judge that always answers the same risk, a person who always picks the same menu entry, a seeded
 * blocklist cache and a `fetch` that throws. No model, network or browser.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import piGuru from "../../extensions/pi-guru.ts";

// biome-ignore lint/suspicious/noExplicitAny: a minimal fake of the pi API surface used here.
type Any = any;

export const PW = "mcp__playwright__browser_";
export const CHROME = "mcp__claude-in-chrome__";
/** The sample key from Stripe's documentation, in two parts so secret scanners don't take it for a real one. */
export const SECRET = ["sk_live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");

export interface Outcome {
	blocked: boolean;
	reason: string;
	prompts: number;
	judged: number;
	/** The text of each prompt shown. */
	asked: string[];
	/** The full judge request, as JSON. */
	judgeSaw: string;
}

/** What Playwright MCP writes: its own header, then an inline snapshot. */
export function page(url: string, snapshot = '- generic [ref=e1]: "hi"'): string {
	return `### Ran Playwright code\n\`\`\`js\nawait x;\n\`\`\`\n### Page\n- Page URL: ${url}\n- Page Title: t\n### Snapshot\n\`\`\`yaml\n${snapshot}\n\`\`\``;
}

export function harness(
	opts: {
		ui?: boolean;
		answer?: string;
		/** The judge's answer; a function sees the pending action it was asked about. */
		risk?: string | ((action: string) => string);
		config?: object;
		entries?: Any[];
		stopAsking?: boolean;
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "pi-guru-browser-"));
	const saved = { cfg: process.env.PI_GURU_CONFIG, box: process.env.PI_GURU_SANDBOXED };
	process.env.PI_GURU_CONFIG = join(dir, "pi-guru.json");
	delete process.env.PI_GURU_SANDBOXED;
	writeFileSync(
		process.env.PI_GURU_CONFIG,
		JSON.stringify({
			judgeMode: "auto",
			trustedSites: ["trusted.example"],
			deniedSites: ["denied.example"],
			blocklist: { feeds: [{ name: "fixture", url: "https://feeds.test/f.txt", format: "domains" }] },
			...opts.config,
		}),
	);
	mkdirSync(join(dir, "pi-guru-blocklist"));
	writeFileSync(join(dir, "pi-guru-blocklist", "fixture.hosts"), "phish.test\n");
	writeFileSync(
		join(dir, "pi-guru-blocklist", "fixture.json"),
		JSON.stringify({ fetchedAt: Date.now(), count: 1 }),
	);
	vi.stubGlobal("fetch", async () => {
		throw new Error("no network in tests");
	});

	const handlers: Record<string, (e: Any, c: Any) => Promise<Any>> = {};
	const commands: Record<string, Any> = {};
	const entries: Any[] = [...(opts.entries ?? [])];
	const asked: string[] = [];
	const judged: Any[] = [];
	const notes: { kind: string; data: Any }[] = [];
	piGuru({
		registerCommand: (name: string, command: Any) => {
			commands[name] = command;
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		on: (name: string, h: Any) => {
			handlers[name] = h;
		},
		registerEntryRenderer: () => {},
		appendEntry: (kind: string, data: Any) => {
			notes.push({ kind, data });
			entries.push({ type: "custom", customType: kind, data });
		},
	} as Any);
	const ctx = {
		cwd: dir,
		hasUI: opts.ui ?? true,
		mode: "rpc",
		isProjectTrusted: () => false,
		model: { id: "m", provider: "p", baseUrl: "https://model.example/v1" },
		modelRegistry: {
			hasConfiguredAuth: () => true,
			complete: async (_m: Any, request: Any) => {
				judged.push(request);
				const all = JSON.stringify(request);
				const action = all.slice(all.lastIndexOf("[pending action]"));
				const risk = typeof opts.risk === "function" ? opts.risk(action) : (opts.risk ?? "low");
				const text = JSON.stringify({ risk, rationale: "fake" });
				return { role: "assistant", content: [{ type: "text", text }], usage: {} };
			},
		},
		sessionManager: { getBranch: () => entries, buildContextEntries: () => entries },
		ui: {
			notify: () => {},
			setStatus: () => {},
			input: async () => "stop asking",
			select: async (title: string, labels: string[]) => {
				asked.push(title);
				const want = opts.answer ?? "Allow once";
				// Never fall back to a menu entry that only shows more and asks again.
				return (
					labels.find((l) => l.startsWith(want)) ??
					labels.find((l) => l === "Allow once") ??
					labels.find((l) => /^Approve\b/.test(l)) ??
					labels[0]
				);
			},
		},
	} as Any;

	let n = 0;
	const before = async (tool: string, input: unknown, id: string): Promise<Outcome> => {
		const [p, j] = [asked.length, judged.length];
		const r = await handlers.tool_call(
			{ type: "tool_call", toolName: PWname(tool), input, toolCallId: id },
			ctx,
		);
		return {
			blocked: r?.block === true,
			reason: r?.reason ?? "",
			prompts: asked.length - p,
			judged: judged.length - j,
			asked: asked.slice(p),
			judgeSaw: JSON.stringify(judged.slice(j)),
		};
	};
	const after = (tool: string, input: unknown, id: string, text: string, isError = false) =>
		handlers.tool_result(
			{
				type: "tool_result",
				toolName: PWname(tool),
				input,
				toolCallId: id,
				content: [{ type: "text", text }],
				isError,
			},
			ctx,
		);
	return {
		dir,
		ctx,
		notes,
		opts,
		/** `/gate level off` and the like, as the person types them. */
		command: (name: string, args: string) => commands[name].handler(args, ctx),
		handlers,
		entries,
		/** One call checked but not yet run. */
		start: (tool: string, input: unknown, id = `t${n++}`) => before(tool, input, id),
		finish: after,
		/** One call checked and, unless blocked, run with this result text. */
		async call(tool: string, input: unknown = {}, result?: string, isError = false): Promise<Outcome> {
			const id = `t${n++}`;
			const out = await before(tool, input, id);
			if (!out.blocked) await after(tool, input, id, result ?? "### Result\nok", isError);
			return out;
		},
		says(text: string) {
			entries.push({ type: "custom", customType: "pi-guru:typed", data: { text } });
			entries.push({ type: "message", message: { role: "user", content: text } });
		},
		/** A message as pi delivers it: the `input` event first, then the stored text with files expanded. */
		async sends(text: string, stored = text, source = "interactive") {
			await handlers.input({ type: "input", text, source }, ctx);
			entries.push({ type: "message", message: { role: "user", content: [{ type: "text", text: stored }] } });
		},
		/** The assistant message that holds these calls, as pi stores it before checking them. */
		message(calls: { id: string; tool: string; input: unknown }[], text = "") {
			const content = calls.map((c) => ({
				type: "toolCall",
				id: c.id,
				name: PWname(c.tool),
				arguments: c.input,
			}));
			entries.push({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text }, ...content] },
			});
		},
		stored(tool: string, id: string, text: string) {
			entries.push({
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: id,
					toolName: PWname(tool),
					content: [{ type: "text", text }],
				},
			});
		},
		session: (reason: string) => handlers.session_start({ type: "session_start", reason }, ctx),
		turnEnd: () => handlers.turn_end({ type: "turn_end", message: { role: "assistant", content: [] } }, ctx),
		dispose() {
			vi.unstubAllGlobals();
			if (saved.cfg === undefined) delete process.env.PI_GURU_CONFIG;
			else process.env.PI_GURU_CONFIG = saved.cfg;
			if (saved.box !== undefined) process.env.PI_GURU_SANDBOXED = saved.box;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}
export type Harness = ReturnType<typeof harness>;

/** Short names are Playwright tools: `navigate` → `mcp__playwright__browser_navigate`. */
function PWname(tool: string): string {
	return /^(?:bash|read|grep|write|edit|codemode|web_search|webfetch)$|__/.test(tool) ? tool : PW + tool;
}
