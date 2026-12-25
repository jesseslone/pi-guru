import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";

/**
 * The real extension handler with a fake pi, a scratch home and a fake judge. Commands are
 * only ever strings handed to the handler; nothing here runs one.
 */

// biome-ignore lint/suspicious/noExplicitAny: a minimal fake of the pi surface the handler uses.
type Any = any;

export type Files = Record<string, string>;
/** A command, or a command with the files that must exist first (`~/x` is under the scratch home). */
export type Row = string | [string, Files];

export interface Call {
	name: string;
	arguments: Record<string, unknown>;
}

/** What became of one call. */
export type Outcome =
	/** Refused by a deterministic rule. */
	| "denied"
	/** Sent back to be run in the next message. */
	| "next-message"
	/** The site prompt came up (or, unattended, refused). */
	| "site"
	/** The person was asked at the gate (or, unattended, a handoff was written). */
	| "gate"
	/** The judge was asked and approved it. */
	| "judge"
	/** Nothing was asked: a remembered approval, or nothing to decide. */
	| "silent";

export interface Result {
	outcome: Outcome;
	ran: boolean;
	reason: string;
	entries: string[];
	dialogs: string[];
	/** What the judge was sent. */
	request: string;
	ms: number;
}

export interface Session {
	home: string;
	proj: string;
	/** What the fake judge answers. */
	reply: "low" | "medium" | "high";
	/** The start of the choice the person makes when asked. */
	pick: string;
	/** Instead of {@link pick}: the choice, from what is asked. */
	choose?: (title: string, options: string[]) => string | undefined;
	/** What the person types when asked for text; `stop asking` without it. */
	type?: (question: string) => string | undefined;
	put(files: Files): void;
	message(...calls: Call[]): Promise<Result[]>;
	bash(command: string): Promise<Result>;
	stop(): void;
}

export const bash = (command: string): Call => ({ name: "bash", arguments: { command } });
export const write = (path: string, content: string): Call => ({
	name: "write",
	arguments: { path, content },
});

export async function open(
	o: { hasUI?: boolean; reply?: Session["reply"]; pick?: string } = {},
): Promise<Session> {
	// Not in the temporary folder: deletes there are weighed more lightly than in a real home.
	const base = join(process.cwd(), "node_modules", ".cache", "pi-guru-tests");
	mkdirSync(base, { recursive: true });
	const root = realpathSync(mkdtempSync(join(base, "reader-")));
	const home = join(root, "home");
	const proj = join(home, "code", "proj");
	const agent = join(home, ".pi", "agent");
	mkdirSync(agent, { recursive: true });
	mkdirSync(join(proj, ".git"), { recursive: true });
	const cfg = join(agent, "pi-guru.json");
	writeFileSync(
		cfg,
		JSON.stringify({ blocklist: { enabled: false }, trustedSites: ["github.com", "registry.npmjs.org"] }),
	);
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home); // the home folder on Windows
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	vi.stubEnv("PI_GURU_CONFIG", cfg);
	vi.stubEnv("PI_GURU_SANDBOXED", "");
	vi.stubEnv("PI_GURU_BENCH_POLICY", "");
	const { default: extension } = await import("../../extensions/pi-guru.ts");

	const handlers: Record<string, Any> = {};
	const branch: Any[] = [
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "please do the work" }] } },
	];
	let entries: string[] = [];
	let dialogs: string[] = [];
	let request = "";
	let judged = 0;
	let made = 0;
	extension({
		on: (n: string, f: Any) => {
			handlers[n] = f;
		},
		registerCommand() {},
		registerEntryRenderer() {},
		appendEntry: (_kind: string, d: Any) =>
			entries.push(`${d?.outcome ?? ""}${d?.reason ? `: ${d.reason}` : ""}`),
	} as Any);
	const ctx: Any = {
		cwd: proj,
		hasUI: o.hasUI ?? true,
		mode: o.hasUI === false ? "print" : "rpc",
		model: { id: "fake", provider: "fake", baseUrl: "http://localhost:1" },
		modelRegistry: {
			hasConfiguredAuth: () => true,
			complete: async (_m: Any, r: Any) => {
				judged++;
				request = r.messages.map((m: Any) => m.content.map((c: Any) => c.text).join("\n")).join("\n");
				return {
					content: [{ type: "text", text: JSON.stringify({ risk: s.reply, rationale: "fake" }) }],
					usage: { totalTokens: 1 },
				};
			},
		},
		sessionManager: { getBranch: () => branch, buildContextEntries: () => branch },
		isProjectTrusted: () => false,
		getSystemPrompt: () => "",
		ui: {
			notify() {},
			setStatus() {},
			input: async (question: string) => (s.type ? s.type(question) : "stop asking"),
			select: async (title: string, options: string[]) => {
				dialogs.push(title);
				if (s.choose) return s.choose(title, options);
				if (dialogs.length > 20) return undefined;
				return options.find((x) => x.startsWith(s.pick)) ?? options.find((x) => x.startsWith("Deny"));
			},
		},
	};
	const s: Session = {
		home,
		proj,
		reply: o.reply ?? "low",
		pick: o.pick ?? "Deny",
		put(files) {
			for (const [p, text] of Object.entries(files)) {
				const at = p.startsWith("~/") ? join(home, p.slice(2)) : join(proj, p);
				mkdirSync(dirname(at), { recursive: true });
				writeFileSync(at, text);
			}
		},
		async message(...calls) {
			const blocks = calls.map((c) => ({ type: "toolCall", id: `t${made++}`, ...c }));
			branch.push({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: "ok" }, ...blocks] },
			});
			const out: Result[] = [];
			for (const b of blocks) {
				entries = [];
				dialogs = [];
				judged = 0;
				request = "";
				const t = performance.now();
				const r = await handlers.tool_call(
					{ type: "tool_call", toolName: b.name, toolCallId: b.id, input: b.arguments },
					ctx,
				);
				const ran = !r?.block;
				const said = entries.join(" | ");
				const outcome: Outcome = /hard deny/.test(said)
					? "denied"
					: /sent back \(written/.test(said)
						? "next-message"
						: /untrusted site|(?:^|\| )site: (?!not asked|rescanned)/.test(said) ||
								dialogs.some((d) => /site|network target/i.test(d.split("\n")[0]))
							? "site"
							: judged > 0 && ran && dialogs.length === 0
								? "judge"
								: ran && dialogs.length === 0
									? "silent"
									: "gate";
				out.push({
					outcome,
					ran,
					reason: r?.reason ?? "",
					entries,
					dialogs,
					request,
					ms: performance.now() - t,
				});
			}
			return out;
		},
		bash: async (command) => (await s.message(bash(command)))[0],
		stop() {
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		},
	};
	return s;
}

/** Run one row in a session of its own. */
export async function outcomeOf(row: Row, o: Parameters<typeof open>[0] = {}): Promise<Result> {
	const [command, files] = typeof row === "string" ? [row, {}] : row;
	// Let the test runner speak to its worker: everything below is synchronous but for promises.
	await new Promise((done) => setImmediate(done));
	const s = await open(o);
	try {
		s.put(files);
		return await s.bash(command);
	} finally {
		s.stop();
	}
}

export const title = (row: Row): string =>
	typeof row === "string" ? row : `${row[0]}  ${JSON.stringify(row[1]).slice(0, 110)}`;
