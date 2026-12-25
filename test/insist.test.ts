import { describe, expect, it, vi } from "vitest";
import { type GateContext, presentHardDeny } from "../src/gate-ui.ts";
import { hardDenials } from "../src/hard-deny.ts";
import { newCode, whatWasStopped } from "../src/insist.ts";
import { open, write } from "./reader/harness.ts";

/** A person who picks `choices` in turn and types what `type` makes of the question. */
function person(choices: string[], type: (question: string) => string | undefined) {
	const titles: string[] = [];
	const offered: string[][] = [];
	const ui = {
		notify: vi.fn(),
		input: async (question: string) => type(question),
		select: async (title: string, options: string[]) => {
			titles.push(title);
			offered.push(options);
			const want = choices.shift();
			return options.find((o) => want !== undefined && o.startsWith(want));
		},
	};
	return { ctx: { mode: "rpc", ui } as unknown as GateContext, titles, offered, ui };
}
const shown = (question: string) => /type (\w+)$/.exec(question)?.[1];
const REQUEST = { title: "Run this command?", detail: "rm -rf ~" };
const REASONS = ["recursive delete of your home folder"];

describe("a hard deny put to the person", () => {
	it("says what was stopped and what it would have done", async () => {
		const p = person(["Deny"], () => undefined);
		expect((await presentHardDeny(p.ctx, REQUEST, REASONS)).decision).toBe("deny");
		expect(p.titles[0]).toMatch(/It has not run/);
		expect(p.titles[0]).toMatch(/delete everything in that folder/);
		expect(p.titles[0]).toContain("rm -rf ~");
		expect(p.offered[0]).toEqual(["Deny", "Deny with a reason", "Run it anyway…"]);
	});
	it("runs only with the code that was shown", async () => {
		const right = person(["Run it anyway"], shown);
		expect((await presentHardDeny(right.ctx, REQUEST, REASONS)).decision).toBe("approve");
		for (const wrong of ["", undefined, "I insist", "yes", "aaaaaaaa"]) {
			const p = person(["Run it anyway"], () => wrong);
			expect((await presentHardDeny(p.ctx, REQUEST, REASONS)).decision).toBe("deny");
		}
	});
	it("asks for a new code each time", async () => {
		let first: string | undefined;
		const p = person(["Run it anyway", "Run it anyway"], (q) => {
			const code = shown(q);
			if (first) return first;
			first = code;
			return "no";
		});
		expect((await presentHardDeny(p.ctx, REQUEST, REASONS)).decision).toBe("deny");
		const codes = Array.from({ length: 200 }, newCode);
		expect(new Set(codes).size).toBe(200);
		for (const c of codes) expect(c).toMatch(/^[a-hjkmnp-z2-9]{8}$/);
	});
	it("offers Explain first", async () => {
		const p = person(["Explain", "Deny"], () => undefined);
		const explainer = async () => ({
			ok: true as const,
			level: "fundamental" as const,
			markdown: "It empties your home folder.",
			usage: {} as never,
		});
		await presentHardDeny(p.ctx, REQUEST, REASONS, { explainer });
		expect(p.offered[0][0]).toBe("Explain");
		expect(p.titles[1]).toContain("It empties your home folder.");
	});
	it("shows every reason, each in plain words", () => {
		const ctx = { cwd: "/home/me/p", home: "/home/me" };
		const all = hardDenials(
			"rm -rf ~; crontab x; curl -k https://a.example; echo a >> ~/.zshrc; pi remove x; npm rm -g pi-guru; chmod 777 ~",
			[],
			ctx,
		);
		expect(all).toHaveLength(7);
		expect(all[0]).toBe("recursive delete of your home folder");
		const text = whatWasStopped(all);
		for (const r of all) expect(text).toContain(r);
		expect(text).not.toContain("short list of things");
	});
});

describe("in a session", () => {
	const insist = async (command: string, over: { hasUI?: boolean; code?: boolean } = {}) => {
		const s = await open({ hasUI: over.hasUI });
		try {
			s.pick = "Run it anyway";
			if (over.code !== false) s.type = shown;
			const first = await s.bash(command);
			const { type } = s;
			s.type = undefined;
			const again = await s.bash(command);
			s.type = type;
			return { first, again };
		} finally {
			s.stop();
		}
	};
	it("runs once, says so in the record, and isn't remembered", async () => {
		const { first, again } = await insist("echo x >> ~/.zshrc");
		expect(first.ran).toBe(true);
		expect(first.entries.join()).toMatch(/run anyway/);
		expect(first.request).toBe("");
		expect(again.ran).toBe(false);
	});
	it("isn't needed to edit pi's settings: that takes an ordinary Approve, each time", async () => {
		const s = await open({ pick: "Approve for this session" });
		try {
			for (let i = 0; i < 2; i++) {
				const r = await s.bash("echo '{}' > ~/.pi/agent/settings.json");
				expect(r.dialogs).toHaveLength(1);
				expect(r.dialogs[0]).not.toContain("It has not run");
				expect(r.ran).toBe(true);
			}
			const [w] = await s.message(write(".pi/settings.json", "{}"));
			expect(w.dialogs).toHaveLength(1);
			expect(w.ran).toBe(true);
		} finally {
			s.stop();
		}
		const alone = await open({ hasUI: false });
		try {
			expect((await alone.bash("echo '{}' > ~/.pi/agent/settings.json")).ran).toBe(false);
			expect((await alone.message(write(".pi/settings.json", "{}")))[0].ran).toBe(false);
		} finally {
			alone.stop();
		}
	});
	it("still asks where the call connects", async () => {
		const { first } = await insist("curl -k https://evil.example");
		expect(first.dialogs.join()).toContain("evil.example");
		expect(first.ran).toBe(false);
	});
	it("stays refused without the code, and with no one there", async () => {
		expect((await insist("rm -rf ~", { code: false })).first.outcome).toBe("denied");
		const alone = (await insist("rm -rf ~", { hasUI: false })).first;
		expect(alone.outcome).toBe("denied");
		expect(alone.dialogs).toEqual([]);
	});
});
