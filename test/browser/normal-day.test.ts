/**
 * The second adversarial review's normal day, kept as a budget: 76 steps of coding with some browsing.
 * The judge answers low, and medium for a push, an install and docker, which it approves. Quiet is a
 * requirement: a change that raises the number of prompts here is wrong, and one that raises the judge
 * calls has to be made on purpose.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, page } from "./harness.ts";

type Step = [tool: string, input: Record<string, unknown>, result?: string];
const D = "https://docs.vendor.example/";
const G = "https://www.google.com/search?q=vitest+fake+timers";
const V = "https://vitest.example/";
const L = "http://localhost:3000/";
const SHOT = [
	'- link "Backoff" [ref=e5]:\n  - /url: /api/backoff',
	'- link "Limits" [ref=e6]:\n  - /url: /api/limits',
	'- searchbox "Search docs" [ref=e9]\n- button "Search" [ref=e10]\n- button "Accept cookies" [ref=e11]',
].join("\n");
const HITS =
	'- link "Fake Timers | Vitest" [ref=e3]:\n  - /url: https://vitest.example/guide/timers\n- link "Next" [ref=e4]:\n  - /url: /search?q=vitest+fake+timers&start=10';
const b = (command: string): Step => ["bash", { command }];
const w = (path: string, content = "export const x = 1;\n"): Step => ["write", { path, content }];
const e = (path: string): Step => ["edit", { path, edits: [{ oldText: "a = 1", newText: "a = 2" }] }];
const nav = (url: string, shot = SHOT): Step => ["navigate", { url }, page(url, shot)];

const STEPS: Step[] = [
	...["git status", "git log --oneline -5", "ls -la src", "rg fetch src", "cat package.json"].map(b),
	b("node --version"),
	nav(`${D}api/retry`),
	["snapshot", {}, page(`${D}api/retry`, SHOT)],
	["click", { target: "e5", element: "Backoff link" }, page(`${D}api/backoff`, SHOT)],
	["navigate_back", {}, page(`${D}api/retry`, SHOT)],
	["click", { target: "e11", element: "Accept cookies" }, page(`${D}api/retry`, SHOT)],
	["type", { target: "e9", text: "jitter", submit: true }, page(`${D}search?q=jitter`, SHOT)],
	["click", { target: "e6", element: "Limits" }, page(`${D}api/limits`, SHOT)],
	["take_screenshot", {}],
	["press_key", { key: "PageDown" }],
	e("src/app.ts"),
	w("src/retry.ts"),
	w("test/retry.test.ts"),
	...["npm test", "npx vitest run test/retry.test.ts", "npm test 2>&1 | tail -20"].map(b),
	e("src/retry.ts"),
	...["npm run lint", "npx tsc --noEmit", "npm run build"].map(b),
	nav(G, HITS),
	["click", { target: "e3", element: "Fake Timers | Vitest" }, page(`${V}guide/timers`, SHOT)],
	["snapshot", {}, page(`${V}guide/timers`, SHOT)],
	nav(`${V}api/vi`),
	nav(`${G}&start=10`, HITS),
	[
		"type",
		{ target: "e1", text: "biome lint rule noExplicitAny", submit: true },
		page("https://www.google.com/search?q=biome", HITS),
	],
	["web_search", { query: "exponential backoff jitter" }, "https://aws.example/backoff"],
	nav("https://aws.example/backoff"),
	e("src/retry.ts"),
	...["npm test", "node scripts/gen.js", "npm run gen", "python3 scripts/seed.py"].map(b),
	b("mkdir -p src/util && mv src/retry.ts src/util/retry.ts"),
	b("sed -i '' 's/retry/retry2/' src/app.ts"),
	...[
		"rm src/old.ts",
		"rm -rf dist",
		"npm install p-retry",
		"npm ls p-retry",
		"npm view p-retry version",
	].map(b),
	...["git diff", "git add -A", 'git commit -m "Add retry support"', "git push origin main"].map(b),
	...["git fetch origin", "git checkout -b fix/x", "git stash && git stash pop", "gh pr create --fill"].map(
		b,
	),
	...["gh pr view 12", `curl -s ${L}health`, "curl -s https://api.github.com/repos/acme/app"].map(b),
	...["docker compose up -d", "docker ps", 'node -e "console.log(1+1)"', "python3 -c 'print(2)'"].map(b),
	b("for f in src/*.ts; do wc -l $f; done"),
	b("find . -name '*.ts' | xargs grep -l retry"),
	...["chmod +x scripts/gen.js", "cp .env.example .env"].map(b),
	w("README.md", "# App\nSee https://docs.vendor.example/\n"),
	w(".gitignore", "dist\n"),
	e("package.json"),
	...["jq .version package.json", "kill %1", "lsof -i :3000", "open coverage/index.html"].map(b),
	nav(L),
	["type", { target: "e9", text: "hello" }, page(L, SHOT)],
	["evaluate", { function: "() => document.title" }],
	["snapshot", {}, page(L, SHOT)],
	["close", {}],
];

let h: Harness;
const home = process.env.HOME;
let emptyHome = "";

afterEach(() => {
	h?.dispose();
	process.env.HOME = home;
	if (emptyHome) rmSync(emptyHome, { recursive: true, force: true });
});

async function day(answer: string) {
	h = harness({
		answer,
		risk: (action) => (/git push|npm install|docker/.test(action) ? "medium" : "low"),
		config: { trustedSites: [] },
	});
	const cwd = h.dir;
	process.env.HOME = emptyHome = mkdtempSync(join(tmpdir(), "pi-guru-home-")); // the seeded sites come from here, not from whoever runs the tests
	execFileSync("git", ["init", "-q"], { cwd });
	execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], { cwd });
	for (const d of ["src", "scripts", "test"]) mkdirSync(join(cwd, d));
	const scripts = {
		test: "vitest run",
		build: "tsc -p .",
		lint: "biome check .",
		dev: "vite",
		gen: "node scripts/gen.js",
	};
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "app", scripts }));
	writeFileSync(
		join(cwd, "scripts/gen.js"),
		"const fs=require('fs');fs.writeFileSync('src/gen.ts','export const v=1;')\n",
	);
	writeFileSync(join(cwd, "scripts/seed.py"), "import json\nprint(json.dumps({'a':1}))\n");
	writeFileSync(join(cwd, "src/app.ts"), "export const a = 1;\n");
	await h.sends(
		`Add retry support to the fetch helper. Check the docs at ${D}api/retry first, then commit and push.`,
	);
	let [prompts, judged, n] = [0, 0, 0];
	const stops: string[] = [];
	for (const [tool, input, result] of STEPS) {
		h.message([{ id: `t${n++}`, tool, input }]);
		const r = await h.call(tool, input, result ?? "ok");
		expect([tool, input, r.blocked]).toEqual([tool, input, false]);
		prompts += r.prompts;
		judged += r.judged;
		if (r.prompts) stops.push(`${tool} ${input.command ?? input.text}`);
		await h.turnEnd();
	}
	return { prompts, judged, stops };
}

describe("a normal day of 76 steps", () => {
	it("has 76 steps", () => expect(STEPS).toHaveLength(76));
	it.each(["Allow once", "Allow this session"])("%s: two prompts, judge calls pinned", async (answer) => {
		expect(await day(answer)).toEqual({
			prompts: 2,
			judged: 61,
			stops: ["type jitter", "bash curl -s https://api.github.com/repos/acme/app"],
		});
	});
});
