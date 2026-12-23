import { describe, expect, it } from "vitest";
import type { ScanProbe } from "../../src/scan/resolve.ts";
import { filesChanged, scanScript } from "../../src/scan/scan.ts";

function fakeProbe(files: Record<string, string>, cwd = "/repo"): ScanProbe {
	return {
		cwd,
		readFile: (path) => (files[path] === undefined ? undefined : Buffer.from(files[path], "utf8")),
	};
}

describe("scanScript — literal host", () => {
	it("surfaces a literal host with origin, line, snippet, not obfuscated", () => {
		const probe = fakeProbe({
			"/repo/x.py": 'import requests\n\nrequests.get("https://evil.example/a")\n',
		});
		const scan = scanScript("python3 x.py", probe);
		expect(scan.scanned).toBe(true);
		expect(scan.hosts).toHaveLength(1);
		const h = scan.hosts[0];
		expect(h.host.ascii).toBe("evil.example");
		expect(h.origin).toBe("/repo/x.py");
		expect(h.line).toBe(3);
		expect(h.obfuscated).toBe(false);
		expect(h.snippet.text).toContain("requests.get");
	});

	it("is not a scan for a non-script command", () => {
		expect(scanScript("ls -la", fakeProbe({})).scanned).toBe(false);
	});
});

describe("scanScript — obfuscation", () => {
	it("decodes a base64 host and marks it obfuscated with the encoded fragment and line", () => {
		const b64 = "aHR0cDovL2V2aWwuZXhhbXBsZS94"; // base64 of http://evil.example/x
		const probe = fakeProbe({ "/repo/x.py": `import base64\nu = base64.b64decode("${b64}")\n` });
		const scan = scanScript("python3 x.py", probe);
		expect(scan.obfuscated).toBe(true);
		const h = scan.hosts.find((x) => x.obfuscated);
		expect(h?.host.ascii).toBe("evil.example");
		expect(h?.encodings).toEqual(["base64"]);
		expect(h?.encoded).toBe(b64);
		expect(h?.line).toBe(2);
		expect(scan.decoded.some((d) => d.decoded.includes("evil.example"))).toBe(true);
	});

	it("does not flag obfuscation for a plain literal host", () => {
		const probe = fakeProbe({ "/repo/x.py": 'requests.get("https://evil.example")\n' });
		expect(scanScript("python3 x.py", probe).obfuscated).toBe(false);
	});
});

describe("scanScript — snippet bounds", () => {
	it("captures 2 lines before and after the match, and no further", () => {
		const src = ["L1", "L2", "L3", 'requests.get("https://evil.example")', "L5", "L6", "L7"].join("\n");
		const scan = scanScript("python3 x.py", fakeProbe({ "/repo/x.py": src }));
		const text = scan.hosts[0].snippet.text;
		expect(text).toContain("L2");
		expect(text).toContain("L3");
		expect(text).toContain("L5");
		expect(text).toContain("L6");
		expect(text).not.toContain("L1");
		expect(text).not.toContain("L7");
	});

	it("caps a very long matched line", () => {
		const long = `url = "https://evil.example/${"a".repeat(500)}"`;
		const scan = scanScript("python3 x.py", fakeProbe({ "/repo/x.py": long }));
		const matchLine = scan.hosts[0].snippet.text.split("\n").find((l) => l.includes("evil.example")) ?? "";
		expect(matchLine.length).toBeLessThan(260);
		expect(matchLine).toContain("…");
	});
});

describe("scanScript — dynamic network target", () => {
	it("flags a network API whose target is built at runtime", () => {
		const probe = fakeProbe({ "/repo/x.py": "import requests\nrequests.get(url)\n" });
		expect(scanScript("python3 x.py", probe).dynamicTarget).toBe(true);
	});

	it("does not flag when the API names a literal host on its line", () => {
		const probe = fakeProbe({ "/repo/x.py": 'requests.get("https://evil.example")\n' });
		expect(scanScript("python3 x.py", probe).dynamicTarget).toBe(false);
	});
});

describe("filesChanged — TOCTOU recheck", () => {
	it("is false when the scanned files are unchanged", () => {
		const files = { "/repo/x.py": 'requests.get("https://evil.example")\n' };
		const scan = scanScript("python3 x.py", fakeProbe(files));
		expect(filesChanged(scan.files, fakeProbe(files))).toBe(false);
	});

	it("is true when a scanned file's content changed since the scan", () => {
		const scan = scanScript("python3 x.py", fakeProbe({ "/repo/x.py": "print(1)\n" }));
		const after = fakeProbe({ "/repo/x.py": 'requests.get("https://evil.example")\n' });
		expect(filesChanged(scan.files, after)).toBe(true);
	});

	it("is true when a scanned file has vanished", () => {
		const scan = scanScript("python3 x.py", fakeProbe({ "/repo/x.py": "print(1)\n" }));
		expect(filesChanged(scan.files, fakeProbe({}))).toBe(true);
	});
});
