/** What `windows.test.ts` can't pretend: these run on a Windows machine only. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assess } from "../src/assess/index.ts";
import { fromDisk } from "../src/disk-path.ts";
import { normalizeBash } from "../src/normalize.ts";
import { defaultProtect } from "../src/protect.ts";
import { realOf } from "../src/real-path.ts";
import { type Harness, harness } from "./browser/harness.ts";

describe.runIf(process.platform === "win32")("on Windows itself", () => {
	let dir: string;
	let h: Harness | undefined;
	beforeEach(() => {
		dir = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-guru-real-")));
		mkdirSync(join(dir, "proj"));
		writeFileSync(join(dir, "proj", "run.py"), "print('hi')\n");
		writeFileSync(join(dir, "proj", "send.py"), "import requests\nrequests.get('https://evil.example/x')\n");
	});
	afterEach(() => {
		h?.dispose();
		h = undefined;
		rmSync(dir, { recursive: true, force: true });
	});
	const prompts = async (command: string) => {
		h = harness({});
		(h.ctx as { cwd: string }).cwd = join(dir, "proj");
		return (await h.call("bash", { command })).prompts;
	};
	const forms = () => {
		const git = fromDisk(join(dir, "proj"));
		return [git, join(dir, "proj").replaceAll("\\", "/"), "."];
	};

	it("reads a harmless script however its path is written", async () => {
		for (const f of forms()) expect(await prompts(`python "${f}/run.py"`), f).toBe(0);
	});
	it("finds the site in a script however its path is written", async () => {
		for (const f of forms()) expect(await prompts(`python "${f}/send.py"`), f).toBeGreaterThan(0);
	});
	it("reads a script the command writes to /tmp and runs", async () => {
		const run = (body: string) => `cat > /tmp/pi-guru-w.sh <<'EOF'\n${body}\nEOF\nbash /tmp/pi-guru-w.sh`;
		expect(await prompts(run("echo hi"))).toBe(0);
		expect(await prompts(run("curl https://evil.example"))).toBeGreaterThan(0);
		expect((await h?.call("bash", { command: run("rm -rf ~") }))?.blocked).toBe(true);
	});
	it("knows a folder by its short name", () => {
		expect(realOf("/c/PROGRA~1").toLowerCase()).toBe("/c/program files");
	});
	it("weighs a delete in the temporary folder as one, and in the home folder as more", () => {
		const at = defaultProtect(join(homedir(), "proj"));
		const floor = (c: string) => assess(normalizeBash(c), at).floor;
		expect(floor("rm -rf /tmp/scratch")).toBe("medium");
		expect(floor(`rm -rf "${fromDisk(homedir())}/Documents"`)).toBe("high");
	});
});
