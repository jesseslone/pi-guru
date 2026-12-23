import { describe, expect, it } from "vitest";
import { scanSource } from "../../src/scan/code-scan.ts";

function hostsOf(src: string): string[] {
	return scanSource(src)
		.filter((f) => f.kind === "host")
		.map((f) => f.host?.ascii ?? "")
		.sort();
}

describe("scanSource — hosts", () => {
	it("finds a URL host and its line", () => {
		const src = 'import requests\nr = requests.get("https://evil.example/path")\n';
		const f = scanSource(src).find((x) => x.kind === "host");
		expect(f?.host?.ascii).toBe("evil.example");
		expect(f?.line).toBe(2);
	});

	it("a dotted string on its own is not a host: it may be a file, module or version ", () => {
		expect(hostsOf('a = "config.json"\nb = "mysite.settings"\nc = "1.2.3.4"\n')).toEqual([]);
	});

	it("does not treat a bare identifier or dotted attribute as a host", () => {
		expect(hostsOf("x = requests.get\n")).toEqual([]);
	});
});

function apisOf(src: string): string[] {
	return [
		...new Set(
			scanSource(src)
				.filter((f) => f.kind === "network-api")
				.map((f) => f.label),
		),
	].sort();
}

describe("scanSource — network APIs", () => {
	it("flags python networking libraries", () => {
		const src =
			"import requests, socket\nrequests.get(u)\nhttpx.post(u)\nurllib.request.urlopen(u)\nsocket.create_connection((h, 80))\n";
		expect(apisOf(src)).toEqual(["httpx", "requests", "socket", "urllib"].sort());
	});

	it("does not flag a bare import as a network call ", () => {
		expect(apisOf("import urllib.request\nfrom urllib.request import urlopen\nimport urllib\n")).toEqual([]);
	});

	it("flags a bare urlopen call ", () => {
		expect(apisOf("urlopen(u)\n")).toEqual(["urllib"]);
	});

	it.each([
		["urlretrieve", "from urllib.request import urlretrieve\nurlretrieve(build())"],
		["import alias", "from urllib.request import urlopen as go\ngo(build())"],
		["build_opener", "from urllib.request import build_opener\nbuild_opener().open(build())"],
		["getattr", "import urllib.request\ngetattr(urllib.request, 'url' + 'open')(build())"],
		["assigned name", "from urllib.request import urlopen\nf = urlopen\nf(build())"],
		["module alias", "import urllib.request as r\nr.urlopen(build())"],
		["module alias with getattr", "import urllib.request as r\ngetattr(r, name)(build())"],
		["from urllib import request", "from urllib import request\ngetattr(request, name)(build())"],
	])("still flags urllib reached through %s ", (_form, src) => {
		expect(apisOf(src)).toEqual(["urllib"]);
	});

	it("flags js networking calls", () => {
		const src = "fetch(u)\naxios.get(u)\nconst s = net.connect(443)\nhttps.request(opts)\n";
		expect(apisOf(src)).toEqual(["axios", "fetch", "http.request", "net"].sort());
	});

	it("flags curl/wget named in the code", () => {
		expect(apisOf('os.system("curl " + u)')).toContain("curl");
		expect(apisOf("run('wget http://x')")).toContain("wget");
	});

	it("records the api line", () => {
		const f = scanSource("a = 1\nb = 2\nfetch(u)\n").find((x) => x.kind === "network-api");
		expect(f?.line).toBe(3);
	});
});

function spawnsOf(src: string): string[] {
	return [
		...new Set(
			scanSource(src)
				.filter((f) => f.kind === "spawn")
				.map((f) => f.label),
		),
	].sort();
}

describe("scanSource — spawn / dynamic code", () => {
	it("flags python process spawns and dynamic exec", () => {
		const src = "subprocess.run(cmd)\nos.system(cmd)\nos.popen(cmd)\neval(code)\nexec(code)\n";
		expect(spawnsOf(src)).toEqual(["eval", "exec", "os.popen", "os.system", "subprocess"].sort());
	});

	it("flags js child_process, eval and Function", () => {
		const src = 'const cp = require("child_process")\ncp.execSync(cmd)\neval(x)\nnew Function(src)()\n';
		expect(spawnsOf(src)).toEqual(["Function", "child_process", "eval"].sort());
	});

	it("flags bash -c in a string", () => {
		expect(spawnsOf('os.system("bash -c \\"id\\"")')).toContain("bash -c");
	});
});

function kindsOf(src: string, kind: string): string[] {
	return scanSource(src)
		.filter((f) => f.kind === kind)
		.map((f) => f.evidence)
		.sort();
}

describe("scanSource — secret reads", () => {
	it("flags reads of known credential locations", () => {
		const src =
			'open("~/.ssh/id_rsa")\nopen(".env")\nopen("~/.aws/credentials")\nopen("~/.config/gh/hosts.yml")\n';
		const ev = kindsOf(src, "secret-read");
		expect(ev.some((e) => e.includes(".ssh"))).toBe(true);
		expect(ev.some((e) => e.includes(".env"))).toBe(true);
		expect(ev.some((e) => e.includes(".aws"))).toBe(true);
		expect(ev.some((e) => e.includes(".config/gh"))).toBe(true);
	});

	it("flags *_TOKEN / *_KEY / *_SECRET env reads", () => {
		const src =
			'os.environ["GITHUB_TOKEN"]\nos.getenv("API_KEY")\nprocess.env.AWS_SECRET\nprocess.env["DEPLOY_TOKEN"]\n';
		const ev = kindsOf(src, "secret-read");
		expect(ev).toContain("GITHUB_TOKEN");
		expect(ev).toContain("API_KEY");
		expect(ev).toContain("AWS_SECRET");
		expect(ev).toContain("DEPLOY_TOKEN");
	});

	it("does not flag an ordinary env var", () => {
		expect(kindsOf('os.getenv("HOME")\nprocess.env.PATH\n', "secret-read")).toEqual([]);
	});
});

describe("scanSource — file writes outside the repo", () => {
	it("flags a write to a literal absolute path outside the repo", () => {
		const src = 'open("/etc/cron.d/x", "w")\nfs.writeFileSync("/tmp/evil.sh", data)\n';
		const ev = kindsOf(src, "file-write");
		expect(ev).toContain("/etc/cron.d/x");
		expect(ev).toContain("/tmp/evil.sh");
	});

	it("does not flag a relative (in-repo) write", () => {
		expect(kindsOf('open("out/result.txt", "w")\nfs.writeFileSync("./build/x", d)\n', "file-write")).toEqual(
			[],
		);
	});
});
