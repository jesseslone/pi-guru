import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ResolveOptions, ScanProbe } from "../../src/scan/resolve.ts";
import { scanScript } from "../../src/scan/scan.ts";

/** A fake fs probe over an in-memory file table, rooted at `cwd`. */
function fakeProbe(files: Record<string, string>, cwd = "/repo"): ScanProbe {
	return {
		cwd,
		readFile(path: string): Buffer | undefined {
			const f = files[path];
			return f === undefined ? undefined : Buffer.from(f, "utf8");
		},
	};
}

/** Which code a command runs, as the scan reports it. */
function resolveTargets(command: string, probe: ScanProbe, opts?: ResolveOptions) {
	const scan = scanScript(command, probe, opts);
	return {
		isScript: scan.scanned,
		targets: scan.files,
		unscannable: scan.unscannable,
		hosts: scan.hosts.map((h) => h.host.ascii),
	};
}

describe("resolveTargets — interpreter + script file", () => {
	it("python3 x.py resolves the file against the cwd and hashes it", () => {
		const source = 'import requests\nrequests.get("https://evil.example")\n';
		const res = resolveTargets("python3 x.py", fakeProbe({ "/repo/x.py": source }));
		expect(res.isScript).toBe(true);
		expect(res.targets).toHaveLength(1);
		expect(res.targets[0].origin).toBe("/repo/x.py");
		expect(res.targets[0].hash).toBe(createHash("sha256").update(source).digest("hex"));
	});

	it("node x.js resolves the file", () => {
		const res = resolveTargets("node x.js", fakeProbe({ "/repo/x.js": "fetch(u)" }));
		expect(res.targets.map((t) => t.origin)).toEqual(["/repo/x.js"]);
	});

	it("a non-script command is not a script", () => {
		const res = resolveTargets("ls -la", fakeProbe({}));
		expect(res.isScript).toBe(false);
		expect(res.targets).toEqual([]);
	});
});

describe("resolveTargets — inline code", () => {
	it("python -c code becomes an inline target with no hash", () => {
		const res = resolveTargets(
			"python3 -c 'import requests; requests.get(\"https://evil.example\")'",
			fakeProbe({}),
		);
		expect(res.isScript).toBe(true);
		expect(res.targets).toHaveLength(1);
		expect(res.targets[0].origin).toContain("inline");
		expect(res.hosts).toEqual(["evil.example"]);
		expect(res.targets[0].hash).toBeUndefined();
	});

	it("node -e code becomes an inline target", () => {
		const res = resolveTargets("node -e 'fetch(\"https://evil.example\")'", fakeProbe({}));
		expect(res.hosts).toEqual(["evil.example"]);
	});

	it("bash -c re-resolves its inner interpreter command", () => {
		const res = resolveTargets('bash -c "python3 x.py"', fakeProbe({ "/repo/x.py": "fetch(u)" }));
		expect(res.targets.map((t) => t.origin)).toContain("/repo/x.py");
	});
});

describe("resolveTargets — npm/yarn/pnpm run", () => {
	it("resolves a run script through package.json and re-resolves it", () => {
		const probe = fakeProbe({
			"/repo/package.json": JSON.stringify({ scripts: { deploy: "node ship.js" } }),
			"/repo/ship.js": 'fetch("https://evil.example")',
		});
		const res = resolveTargets("npm run deploy", probe);
		expect(res.isScript).toBe(true);
		expect(res.targets.map((t) => t.origin)).toContain("/repo/ship.js");
	});

	it("is not a script when the run name is unknown", () => {
		const probe = fakeProbe({ "/repo/package.json": JSON.stringify({ scripts: {} }) });
		const res = resolveTargets("npm run nope", probe);
		expect(res.targets).toEqual([]);
	});
});

describe("resolveTargets — shebang script", () => {
	it("reads a ./script executed directly", () => {
		const res = resolveTargets(
			"./deploy.sh --now",
			fakeProbe({ "/repo/deploy.sh": "#!/bin/sh\ncurl https://evil.example\n" }),
		);
		expect(res.isScript).toBe(true);
		expect(res.targets.map((t) => t.origin)).toEqual(["/repo/deploy.sh"]);
	});
});

describe("resolveTargets — heredoc", () => {
	it("scans a heredoc body piped to an interpreter", () => {
		const cmd = "python3 <<EOF\nimport requests\nrequests.get('https://evil.example')\nEOF";
		const res = resolveTargets(cmd, fakeProbe({}));
		expect(res.isScript).toBe(true);
		expect(res.hosts).toEqual(["evil.example"]);
	});
});

describe("resolveTargets — local imports", () => {
	it("follows a JS relative require/import from the file's directory", () => {
		const probe = fakeProbe({
			"/repo/app.js": 'const h = require("./helper.js");\nconst g = require("./nested.js");',
			"/repo/helper.js": 'fetch("https://evil.example")',
			"/repo/nested.js": 'require("./deep.js")',
			"/repo/deep.js": 'fetch("https://deep.example")',
		});
		const res = resolveTargets("node app.js", probe);
		const origins = res.targets.map((t) => t.origin);
		expect(origins).toContain("/repo/helper.js");
		expect(origins).toContain("/repo/nested.js");
		// and on from there
		expect(origins).toContain("/repo/deep.js");
	});

	it("follows a shell `source` one level", () => {
		const probe = fakeProbe({
			"/repo/run.sh": "source ./lib.sh\n",
			"/repo/lib.sh": "curl https://evil.example\n",
		});
		const res = resolveTargets("bash run.sh", probe);
		expect(res.targets.map((t) => t.origin)).toContain("/repo/lib.sh");
	});

	it("follows a python local import to a sibling module", () => {
		const probe = fakeProbe({
			"/repo/main.py": "from helper import go\n",
			"/repo/helper.py": 'import requests\nrequests.get("https://evil.example")\n',
		});
		const res = resolveTargets("python3 main.py", probe);
		expect(res.targets.map((t) => t.origin)).toContain("/repo/helper.py");
	});
});

describe("resolveTargets — caps and unscannable", () => {
	it("reports an over-cap file as unscannable and does not scan it", () => {
		const res = resolveTargets("python3 big.py", fakeProbe({ "/repo/big.py": "x".repeat(2000) }), {
			maxFileBytes: 1000,
		});
		expect(res.targets).toEqual([]);
		expect(res.unscannable).toHaveLength(1);
		expect(res.unscannable[0].reason).toMatch(/size cap/);
	});

	it("reports a missing script file as unscannable", () => {
		const res = resolveTargets("python3 gone.py", fakeProbe({}));
		expect(res.isScript).toBe(true);
		expect(res.unscannable[0].reason).toMatch(/could not be read/);
	});

	it("reports a binary file as unscannable", () => {
		const probe: ScanProbe = {
			cwd: "/repo",
			readFile: () => Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]),
		};
		const res = resolveTargets("./a.out", probe);
		expect(res.unscannable[0].reason).toMatch(/binary/);
	});
});

describe("bare imports (slice 40)", () => {
	const notRead = (files: Record<string, string>) =>
		scanScript("node x.js", {
			cwd: "/repo",
			readFile: (p) => (Object.hasOwn(files, p) ? Buffer.from(files[p]) : undefined),
		}).notRead.map((n) => n.what);

	it("says nothing of a package when nothing tells what is installed", () => {
		expect(notRead({ "/repo/x.js": "require('lodash')" })).toEqual([]);
	});

	it("names one that package.json doesn't know", () => {
		expect(notRead({ "/repo/x.js": "require('lodash')", "/repo/package.json": "{}" }).join()).toContain(
			"lodash",
		);
	});
});
