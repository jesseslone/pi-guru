import { describe, expect, it, vi } from "vitest";
import type { ExplainStep } from "../src/explain.ts";
import {
	confirmStopAsking,
	type Explainer,
	type GateContext,
	gateItems,
	presentGate,
} from "../src/gate-ui.ts";

/** A fake ctx that scripts the person's choice through ctx.ui.select and ctx.ui.input. */
function fakeCtx(opts: { pick?: string; reason?: string }): GateContext {
	return {
		mode: "rpc",
		ui: {
			select: vi.fn(async () => opts.pick),
			input: vi.fn(async () => opts.reason),
		},
	} as unknown as GateContext;
}

/** A fake ctx that returns a scripted sequence of picks and records dialog titles/labels. */
function seqCtx(picks: (string | undefined)[]) {
	const titles: string[] = [];
	const labelSets: string[][] = [];
	let i = 0;
	const ctx = {
		mode: "rpc",
		ui: {
			select: vi.fn(async (title: string, labels: string[]) => {
				titles.push(title);
				labelSets.push(labels);
				return picks[i++];
			}),
			input: vi.fn(async () => undefined),
			notify: vi.fn(),
		},
	} as unknown as GateContext & { ui: { notify: ReturnType<typeof vi.fn> } };
	return { ctx, titles, labelSets };
}

const okStep = (markdown: string): Explainer =>
	vi.fn(
		async (): Promise<ExplainStep> => ({
			ok: true,
			level: "intermediate",
			markdown,
			usage: { totalTokens: 5 } as never,
		}),
	);

describe("gateItems", () => {
	it("offers the four slice-1 choices with Approve first, no Explain by default", () => {
		const values = gateItems().map((i) => i.value);
		expect(values).toEqual(["approve", "approve-session", "deny", "deny-reason"]);
	});

	it("prepends Explain as the first choice when Explain is offered", () => {
		const items = gateItems(true, "fundamental");
		expect(items[0].value).toBe("explain");
		expect(items[0].description).toContain("fundamental");
	});

	it("appends Change how pi-guru asks… as the last choice, never the default", () => {
		const values = gateItems(true, "fundamental", true).map((i) => i.value);
		expect(values).toEqual(["explain", "approve", "approve-session", "deny", "deny-reason", "change-level"]);
		// last, below Deny with a reason
		expect(values.at(-1)).toBe("change-level");
	});
});

describe("confirmStopAsking", () => {
	const inputCtx = (typed: string | undefined): GateContext =>
		({ mode: "rpc", ui: { input: vi.fn(async () => typed) } }) as unknown as GateContext;

	it("accepts the exact phrase, case- and space-insensitive", async () => {
		expect(await confirmStopAsking(inputCtx("stop asking"))).toBe(true);
		expect(await confirmStopAsking(inputCtx("  Stop Asking  "))).toBe(true);
	});

	it("rejects anything else, including a cancel", async () => {
		expect(await confirmStopAsking(inputCtx("stop"))).toBe(false);
		expect(await confirmStopAsking(inputCtx(undefined))).toBe(false);
	});
});

describe("presentGate — second menu", () => {
	const request = { title: "Run this command?", detail: "rm build/" };

	/** A fake ctx scripting an ordered sequence of ui.select picks and a fixed ui.input reply. */
	function menuCtx(picks: (string | undefined)[], typed?: string) {
		let i = 0;
		const ctx = {
			mode: "rpc",
			ui: {
				select: vi.fn(async () => picks[i++]),
				input: vi.fn(async () => typed),
				notify: vi.fn(),
			},
		} as unknown as GateContext;
		return ctx;
	}

	it("opens the second menu and returns change-level for an auto level", async () => {
		const ctx = menuCtx(["Change how pi-guru asks…", "Let the judge approve low-risk changes this session"]);
		const res = await presentGate(ctx, request, { gateLevel: "ask" });
		expect(res).toEqual({ decision: "change-level", level: "auto-low" });
	});

	it("marks the current level and can return to ask", async () => {
		const ctx = menuCtx(["Change how pi-guru asks…", "Keep asking (current)"]);
		const res = await presentGate(ctx, request, { gateLevel: "ask" });
		expect(res).toEqual({ decision: "change-level", level: "ask" });
	});

	it("off takes effect only after 'stop asking' is typed", async () => {
		const ctx = menuCtx(
			["Change how pi-guru asks…", "Stop asking this session (hard denies stay)"],
			"stop asking",
		);
		const res = await presentGate(ctx, request, { gateLevel: "ask" });
		expect(res).toEqual({ decision: "change-level", level: "off" });
	});

	it("an unconfirmed off returns to the gate rather than changing the level", async () => {
		// off chosen, wrong phrase typed → loop back to the gate, where Approve is picked next.
		const ctx = menuCtx(
			["Change how pi-guru asks…", "Stop asking this session (hard denies stay)", "Approve"],
			"nope",
		);
		const res = await presentGate(ctx, request, { gateLevel: "ask" });
		expect(res).toEqual({ decision: "approve" });
	});

	it("Back from the second menu returns to the gate", async () => {
		const ctx = menuCtx(["Change how pi-guru asks…", "Back", "Deny"]);
		const res = await presentGate(ctx, request, { gateLevel: "ask" });
		expect(res).toEqual({ decision: "deny", reason: "pi-guru: denied at the gate" });
	});
});

describe("presentGate — Explain", () => {
	const request = { title: "Run this command?", detail: "rm build/" };

	it("shows an explanation then approves; the explanation appears in the reprompt", async () => {
		const { ctx, titles, labelSets } = seqCtx(["Explain", "Approve"]);
		const explainer = okStep("This deletes the build output folder.");
		const res = await presentGate(ctx, request, { explainer, startLevel: "intermediate" });
		expect(res).toEqual({ decision: "approve" });
		expect(explainer).toHaveBeenCalledOnce();
		expect(labelSets[0]).toContain("Explain");
		expect(titles[1]).toContain("This deletes the build output folder.");
	});

	it("steps deeper on a second Explain, then denies", async () => {
		const { ctx } = seqCtx(["Explain", "Explain", "Deny"]);
		const explainer = okStep("deeper");
		const res = await presentGate(ctx, request, { explainer, startLevel: "fundamental" });
		expect(res).toEqual({ decision: "deny", reason: "pi-guru: denied at the gate" });
		expect(explainer).toHaveBeenCalledTimes(2);
	});

	it("notifies and keeps the gate open when an explanation fails", async () => {
		const { ctx } = seqCtx(["Explain", "Approve"]);
		const explainer = vi.fn(async (): Promise<ExplainStep> => ({ ok: false, message: "no auth" }));
		const res = await presentGate(ctx, request, { explainer, startLevel: "intermediate" });
		expect(res).toEqual({ decision: "approve" });
		const notify = (ctx as unknown as { ui: { notify: ReturnType<typeof vi.fn> } }).ui.notify;
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("Explain unavailable"), "warning");
	});
});

describe("presentGate", () => {
	const request = { title: "Run this command?", detail: "echo hi" };

	it("returns approve", async () => {
		const res = await presentGate(fakeCtx({ pick: "Approve" }), request);
		expect(res).toEqual({ decision: "approve" });
	});

	it("returns approve-session", async () => {
		const res = await presentGate(fakeCtx({ pick: "Approve for this session" }), request);
		expect(res).toEqual({ decision: "approve-session" });
	});

	it("returns a plain deny", async () => {
		const res = await presentGate(fakeCtx({ pick: "Deny" }), request);
		expect(res).toEqual({ decision: "deny", reason: "pi-guru: denied at the gate" });
	});

	it("asks for a reason on deny-with-reason and surfaces it to the agent", async () => {
		const res = await presentGate(fakeCtx({ pick: "Deny with a reason", reason: "not now" }), request);
		expect(res).toEqual({ decision: "deny", reason: "pi-guru: not now" });
	});

	it("falls back to a generic reason when the person gives none", async () => {
		const res = await presentGate(fakeCtx({ pick: "Deny with a reason", reason: "  " }), request);
		expect(res).toEqual({ decision: "deny", reason: "pi-guru: denied at the gate" });
	});

	it("treats a cancelled/timed-out dialog as deny (fail-safe)", async () => {
		const res = await presentGate(fakeCtx({ pick: undefined }), request);
		expect(res).toEqual({ decision: "deny", reason: "pi-guru: denied at the gate" });
	});
});

describe("hidden characters at the gate", () => {
	it("writes out escapes and bidi controls in the title, the header and the call", async () => {
		const { ctx, titles } = seqCtx(["Deny"]);
		await presentGate(ctx, {
			title: "Run this command?",
			detail: "echo ok\x1b[8m; rm -rf ~\x1b[0m",
			header: "[LOW RISK] fine \u202e x",
		});
		expect(titles[0]).toContain("echo ok\\u{1b}[8m; rm -rf ~\\u{1b}[0m");
		expect(titles[0]).toContain("fine \\u{202e} x");
		expect(titles[0]).not.toContain("\x1b");
		expect(titles[0]).not.toContain("\u202e");
	});

	it("writes them out in an explanation too", async () => {
		const { ctx, titles } = seqCtx(["Explain", "Deny"]);
		await presentGate(ctx, { title: "t", detail: "d" }, { explainer: okStep("safe\x1b[2K") });
		expect(titles[1]).toContain("safe\\u{1b}[2K");
	});
});

/** A TUI ctx that draws each component and drives it with scripted keys. */
function tuiCtx(keys: string[][], rows = 24) {
	const screens: string[] = [];
	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };
	const ctx = {
		mode: "tui",
		ui: {
			custom: async (
				factory: (...args: unknown[]) => { render(w: number): string[]; handleInput(d: string): void },
			) =>
				new Promise((resolve) => {
					const tui = { requestRender() {}, terminal: { rows } };
					const component = factory(tui, theme, {}, resolve);
					screens.push(component.render(80).join("\n"));
					for (const key of keys.shift() ?? []) {
						component.handleInput(key);
						screens.push(component.render(80).join("\n"));
					}
				}),
			input: vi.fn(async () => undefined),
			notify: vi.fn(),
		},
	} as unknown as GateContext;
	return { ctx, screens };
}

describe("a call too long for the gate", () => {
	const body = Array.from({ length: 240 }, (_, i) => `line ${i + 1}`).join("\n");
	const long = { title: "Write this file?", detail: `a.sh\n\n${body}` };

	it("says how much is hidden and offers the whole call; a short call offers nothing extra", async () => {
		const { ctx, titles, labelSets } = seqCtx(["Deny"]);
		await presentGate(ctx, long);
		expect(titles[0]).toMatch(/… 222 of 242 lines not shown here .*…/);
		expect(titles[0]).toContain("line 240");
		expect(titles[0]).not.toContain("line 100\n");
		expect(labelSets[0]).toContain("View the whole call");

		const short = seqCtx(["Deny"]);
		await presentGate(short.ctx, { title: "t", detail: "ls" });
		expect(short.labelSets[0]).not.toContain("View the whole call");
	});

	it("shows every line, then asks again", async () => {
		const { ctx, titles } = seqCtx(["View the whole call", "Approve"]);
		expect(await presentGate(ctx, long)).toEqual({ decision: "approve" });
		expect(titles[1]).toContain(body.replace(/^/gm, "│ "));
		expect(titles[1]).not.toContain("not shown here");
	});

	it("keeps an explanation already on the gate", async () => {
		const { ctx, titles } = seqCtx(["Explain", "View the whole call", "Deny"]);
		await presentGate(ctx, long, { explainer: okStep("makes a file") });
		expect(titles[2]).toContain("makes a file");
	});

	it("in the terminal, scrolls through the whole call and comes back to the gate", async () => {
		const pageDown = "\x1b[6~";
		const enter = "\r";
		// First screen: View sits above Approve, where the cursor starts.
		const { ctx, screens } = tuiCtx([["\x1b[A", enter], [...Array(20).fill(pageDown), "\x1b"], [enter]]);
		expect(await presentGate(ctx, long)).toEqual({ decision: "approve" });
		expect(screens[0]).toMatch(/222 of 242 lines not shown here/);
		const all = screens.join("\n");
		for (let i = 1; i <= 240; i++) expect(all).toMatch(new RegExp(`line ${i}\\b`));
		expect(all).toMatch(/lines 1–\d+ of 242/);
		for (const row of all.split("\n")) if (/\bline \d+$/.test(row.trim())) expect(row).toMatch(/^\W*│ /);
		for (const screen of screens.slice(3, -2)) expect(screen.split("\n").length).toBeLessThanOrEqual(24);
	});
});
