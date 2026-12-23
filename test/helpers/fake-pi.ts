/**
 * The real extension on a fake pi: a scripted conversation, person and judge, with every judge request,
 * dialog and session entry recorded. Nothing is executed and no model is called.
 */
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../../extensions/pi-guru.ts";

type Any = any;

const textBlock = (text: string) => ({ type: "text", text });
export const user = (text: string) => ({
	type: "message",
	message: { role: "user", content: [textBlock(text)] },
});
export const assistant = (text: string, calls: Any[] = []) => ({
	type: "message",
	message: {
		role: "assistant",
		content: [textBlock(text), ...calls.map((c) => ({ type: "toolCall", ...c }))],
	},
});
export const toolResult = (text: string, toolName = "read", isError = false) => ({
	type: "message",
	message: { role: "toolResult", toolName, isError, content: [textBlock(text)] },
});

export interface FakeOptions {
	hasUI?: boolean;
	/** The judge's reply; a function sees the request. */
	reply?: string | Error;
	/** Labels to pick in dialogs, in order; the last repeats. */
	picks?: string[];
	config?: Record<string, unknown>;
	branch?: Any[];
}

export async function fakePi(opts: FakeOptions = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-guru-ext-"));
	const configPath = join(cwd, "pi-guru-config.json");
	writeFileSync(configPath, JSON.stringify(opts.config ?? {}));
	const before = process.env.PI_GURU_CONFIG;
	process.env.PI_GURU_CONFIG = configPath;
	const handlers: Record<string, Any> = {};
	const branch: Any[] = opts.branch ?? [];
	const entries: { kind: string; data: Any }[] = [];
	const renderers: Record<string, Any> = {};
	const pi = {
		on: (name: string, handler: Any) => {
			handlers[name] = handler;
		},
		registerCommand() {},
		registerEntryRenderer: (kind: string, render: Any) => {
			renderers[kind] = render;
		},
		appendEntry: (kind: string, data: Any) => {
			entries.push({ kind, data });
			branch.push({ type: "custom", customType: kind, data });
		},
	};
	extension(pi as Any);
	if (before === undefined) delete process.env.PI_GURU_CONFIG;
	else process.env.PI_GURU_CONFIG = before;

	const requests: { system: string; text: string }[] = [];
	const dialogs: { title: string; labels: string[] }[] = [];
	const picks = opts.picks ?? ["Deny"];
	const hasUI = opts.hasUI ?? true;
	const ctx = {
		cwd,
		hasUI,
		mode: hasUI ? "rpc" : "print",
		signal: undefined,
		model: { id: "fake", provider: "fake", baseUrl: "http://localhost:1" },
		modelRegistry: {
			hasConfiguredAuth: () => true,
			complete: async (_model: Any, request: Any) => {
				requests.push({
					system: request.systemPrompt,
					text: request.messages.map((m: Any) => m.content[0].text).join("\n====\n"),
				});
				if (opts.reply instanceof Error) throw opts.reply;
				const text = opts.reply ?? '{"risk":"low","rationale":"fake judge says low"}';
				return { content: [textBlock(text)], usage: { totalTokens: 1 } };
			},
		},
		sessionManager: { getBranch: () => branch, buildContextEntries: () => branch },
		isProjectTrusted: () => false,
		getSystemPrompt: () => "",
		ui: {
			notify() {},
			setStatus() {},
			input: async () => "stop asking",
			select: async (title: string, labels: string[]) => {
				dialogs.push({ title, labels });
				const pick = picks.length > 1 ? picks.shift() : picks[0];
				return labels.find((l) => l === pick) ?? labels.find((l) => l.startsWith(pick ?? ""));
			},
		},
	};
	return {
		cwd,
		entries,
		requests,
		dialogs,
		branch,
		renderers,
		/** A person or another source sends a message: pi fires `input`, then stores the expanded text. */
		send: async (text: string, o: { source?: string; expanded?: string } = {}) => {
			await handlers.input?.({ type: "input", text, source: o.source ?? "interactive" }, ctx);
			branch.push(user(o.expanded ?? text));
		},
		call: async (toolName: string, input: Any) =>
			(await handlers.tool_call({ type: "tool_call", toolName, toolCallId: "x", input }, ctx)) as
				| { block: true; reason: string; terminate?: boolean }
				| undefined,
		handoffs: () => {
			try {
				const dir = join(cwd, ".pi", "handoffs");
				return readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8"));
			} catch {
				return [];
			}
		},
	};
}
