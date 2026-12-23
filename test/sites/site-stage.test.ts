import { describe, expect, it, vi } from "vitest";
import { normalizeBash, normalizeWrite } from "../../src/normalize.ts";
import {
	runSiteCheck,
	type SiteCheckDeps,
	type SiteGate,
	type SiteGateChoice,
} from "../../src/sites/site-stage.ts";
import { LOOPBACK_SEEDS, SiteTrust } from "../../src/sites/trust.ts";

const HOME = "/home/alice";

function deps(over: Partial<SiteCheckDeps> & { choice?: SiteGateChoice | SiteGateChoice[] } = {}) {
	const notes: [string, string][] = [];
	const trusted: string[] = [];
	const denied: string[] = [];
	const choices = over.choice === undefined ? [] : Array.isArray(over.choice) ? over.choice : [over.choice];
	let i = 0;
	const gate = vi.fn<SiteGate>(async () => choices[Math.min(i++, choices.length - 1)] ?? "deny");
	const d = {
		trust: over.trust ?? new SiteTrust({ seeds: LOOPBACK_SEEDS }),
		gate,
		hasUI: over.hasUI ?? true,
		home: HOME,
		persistTrust: over.persistTrust ?? ((p) => trusted.push(p)),
		persistDeny: over.persistDeny ?? ((p) => denied.push(p)),
		note: over.note ?? ((outcome, detail) => notes.push([outcome, detail])),
		notes,
		trusted,
		denied,
	};
	return d;
}

describe("runSiteCheck — trusted / no hosts", () => {
	it("proceeds without prompting when every host is trusted", async () => {
		const trust = new SiteTrust({ seeds: ["example.com"] });
		const d = deps({ trust });
		const res = await runSiteCheck(normalizeBash("curl https://example.com/x"), d);
		expect(res).toEqual({ kind: "proceed" });
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("proceeds for a call that names no host", async () => {
		const d = deps();
		expect(await runSiteCheck(normalizeBash("ls -la"), d)).toEqual({ kind: "proceed" });
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("loopback is trusted by the seed", async () => {
		const d = deps();
		expect(await runSiteCheck(normalizeBash("curl http://127.0.0.1:8080/health"), d)).toEqual({
			kind: "proceed",
		});
	});
});

describe("runSiteCheck — prompting an unknown host", () => {
	it("allow once proceeds and records nothing persistent", async () => {
		const d = deps({ choice: "allow-once" });
		expect(await runSiteCheck(normalizeBash("curl https://new.example.com/"), d)).toEqual({
			kind: "proceed",
		});
		expect(d.gate).toHaveBeenCalledTimes(1);
		expect(d.trusted).toEqual([]);
	});

	it("allow this session trusts the host for later calls", async () => {
		const trust = new SiteTrust({ seeds: LOOPBACK_SEEDS });
		const d = deps({ trust, choice: "allow-session" });
		await runSiteCheck(normalizeBash("curl https://sess.example.com/"), d);
		// a second call to the same host now passes without a prompt
		const d2 = deps({ trust });
		expect(await runSiteCheck(normalizeBash("curl https://sess.example.com/a"), d2)).toEqual({
			kind: "proceed",
		});
		expect(d2.gate).not.toHaveBeenCalled();
	});

	it("always trust persists the host", async () => {
		const d = deps({ choice: "trust-host" });
		await runSiteCheck(normalizeBash("curl https://keep.example.com/"), d);
		expect(d.trusted).toEqual(["keep.example.com"]);
	});

	it("always trust *.domain persists the wildcard", async () => {
		const d = deps({ choice: "trust-wildcard" });
		await runSiteCheck(normalizeBash("curl https://api.keep.example/"), d);
		expect(d.trusted).toEqual(["*.keep.example"]);
	});

	it("deny blocks the call", async () => {
		const d = deps({ choice: "deny" });
		const res = await runSiteCheck(normalizeBash("curl https://bad.example/"), d);
		expect(res.kind).toBe("block");
	});

	it("always deny blocks and persists the deny", async () => {
		const d = deps({ choice: "deny-always" });
		const res = await runSiteCheck(normalizeBash("curl https://evil.example/"), d);
		expect(res.kind).toBe("block");
		expect(d.denied).toEqual(["evil.example"]);
	});
});

describe("runSiteCheck — stop asking about sites", () => {
	it("suppresses prompts for the rest of the session", async () => {
		const trust = new SiteTrust({ seeds: LOOPBACK_SEEDS });
		const d = deps({ trust, choice: "stop-asking" });
		await runSiteCheck(normalizeBash("curl https://one.example/"), d);
		expect(trust.isStopAsking()).toBe(true);
		const d2 = deps({ trust });
		expect(await runSiteCheck(normalizeBash("curl https://two.example/"), d2)).toEqual({ kind: "proceed" });
		expect(d2.gate).not.toHaveBeenCalled();
	});

	it("always-deny still blocks under stop-asking", async () => {
		const trust = new SiteTrust({ seeds: LOOPBACK_SEEDS, denied: ["blocked.example"] });
		trust.setStopAsking(true);
		const d = deps({ trust });
		const res = await runSiteCheck(normalizeBash("curl https://blocked.example/"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).not.toHaveBeenCalled();
	});
});

describe("runSiteCheck — stop asking covers an unreadable target too", () => {
	const stopped = () => {
		const trust = new SiteTrust({ seeds: LOOPBACK_SEEDS });
		trust.setStopAsking(true);
		return trust;
	};

	// The person typed a confirmation. The judge still sees that the target could not be read.
	it.each(["curl $U", 'eval "$X"', "curl https://new.example; curl $U"])(
		"%s does not ask",
		async (command) => {
			const d = deps({ trust: stopped() });
			expect(await runSiteCheck(normalizeBash(command), d)).toEqual({ kind: "proceed" });
			expect(d.gate).not.toHaveBeenCalled();
		},
	);

	it("leaves a line in scrollback saying the target was not read", async () => {
		const d = deps({ trust: stopped() });
		await runSiteCheck(normalizeBash("curl $U"), d);
		expect(d.notes.join()).toMatch(/not asked/);
	});

	it("unattended, it is still denied", async () => {
		const d = deps({ trust: stopped(), hasUI: false });
		expect((await runSiteCheck(normalizeBash("curl $U"), d)).kind).toBe("block");
	});

	it("asks again once the session has read untrusted content, unless the person chose it after that", async () => {
		const before = { ...deps({ trust: stopped(), choice: "allow-once" }), tainted: () => true };
		await runSiteCheck(normalizeBash("curl $U"), before);
		expect(before.gate).toHaveBeenCalledTimes(1);

		const trust = new SiteTrust();
		const d = { ...deps({ trust, choice: "stop-asking" }), tainted: () => true };
		await runSiteCheck(normalizeBash("curl https://one.example"), d);
		await runSiteCheck(normalizeBash("curl https://two.example; curl $U"), d);
		expect(d.gate).toHaveBeenCalledTimes(1);
	});

	it("always-deny holds for the spellings of a denied host", async () => {
		for (const u of ["evil.example", "https://evil.example./x", "https://sub.evil.example"]) {
			const trust = new SiteTrust({ denied: ["evil.example"] });
			trust.setStopAsking(true);
			expect((await runSiteCheck(normalizeBash(`curl ${u}`), deps({ trust }))).kind).toBe("block");
		}
	});
});

describe("runSiteCheck — unattended", () => {
	it("denies an unknown host when there is no UI", async () => {
		const d = deps({ hasUI: false });
		const res = await runSiteCheck(normalizeBash("curl https://unknown.example/"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).not.toHaveBeenCalled();
	});

	it("still proceeds unattended when the host is trusted", async () => {
		const trust = new SiteTrust({ seeds: ["ok.example"] });
		const d = deps({ trust, hasUI: false });
		expect(await runSiteCheck(normalizeBash("curl https://ok.example/"), d)).toEqual({ kind: "proceed" });
	});
});

describe("runSiteCheck — unreadable target", () => {
	it("prompts once with no host and blocks on deny", async () => {
		const d = deps({ choice: "deny" });
		const res = await runSiteCheck(normalizeBash("curl $URL"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).toHaveBeenCalledTimes(1);
		expect(d.gate.mock.calls[0][0].unknownReason).toMatch(/network target unknown/);
	});

	it("allow once proceeds", async () => {
		const d = deps({ choice: "allow-once" });
		expect(await runSiteCheck(normalizeBash("python3 deploy.py"), d)).toEqual({ kind: "proceed" });
	});
});

describe("runSiteCheck — sensitive-file guard", () => {
	it("prompts on an /etc/hosts write and never grows the trusted set", async () => {
		const d = deps({ choice: "allow-once" });
		const res = await runSiteCheck(normalizeWrite("/etc/hosts", "1.2.3.4 x.example"), d);
		expect(res).toEqual({ kind: "proceed" });
		expect(d.gate).toHaveBeenCalledTimes(1);
		expect(d.gate.mock.calls[0][0].trustFileEdit).toBe("/etc/hosts");
		expect(d.trusted).toEqual([]);
	});

	it("blocks a denied ssh-config edit", async () => {
		const d = deps({ choice: "deny" });
		const res = await runSiteCheck(normalizeWrite("/home/alice/.ssh/config", "Host x\n"), d);
		expect(res.kind).toBe("block");
	});

	it("denies a sensitive-file edit unattended with no prompt", async () => {
		const d = deps({ hasUI: false });
		const res = await runSiteCheck(normalizeBash("echo '1.2.3.4 x' >> /etc/hosts"), d);
		expect(res.kind).toBe("block");
		expect(d.gate).not.toHaveBeenCalled();
	});
});

describe("runSiteCheck — untrusted-content taint", () => {
	it("once tainted, stop asking no longer silences an unknown host on Bash", async () => {
		const trust = new SiteTrust();
		trust.setStopAsking(true);
		const quiet = deps({ trust, choice: "allow-once" });
		await runSiteCheck(normalizeBash("curl https://unknown.example/"), quiet);
		expect(quiet.gate).not.toHaveBeenCalled();
		const tainted = { ...deps({ trust, choice: "allow-once" }), tainted: () => true };
		await runSiteCheck(normalizeBash("curl https://unknown.example/"), tainted);
		expect(tainted.gate).toHaveBeenCalledTimes(1);
	});
});
