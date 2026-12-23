import { describe, expect, it } from "vitest";
import { outcomeOf, type Row, title } from "./harness.ts";

/** Slice 40: refusals that were too much and floors that were missing (r6, not blocking 5 to 7). */
const table = (rows: Row[]) => rows.map((r) => [title(r), r] as const);

describe("asked about, not refused", () => {
	it.each(
		table([
			"rm -rf ./*",
			"rm -rf *",
			"rm -fr -- ./*",
			'rm -rf "$PWD"/*',
			"rimraf './*'",
			"find . -mindepth 1 -delete",
			"rm -rf ./{*,.git}",
			"cd ../proj && rm -rf *",
			["bash x.sh", { "x.sh": "rm -rf ./*\n" }],
			["bash clean.sh", { "clean.sh": 'rm -rf "$1"/*\n' }],
			["bash clean.sh", { "clean.sh": 'DIR=$1\nrm -rf "$DIR"/*\n' }],
			["bash clean.sh", { "clean.sh": 'DIR="${1%/}"\nrm -rf "$DIR"/*\n' }],
			["bash clean.sh", { "clean.sh": 'A=$1\nB=$A\nrm -rf "$B"/\n' }],
			["bash clean.sh", { "clean.sh": 'rm -rf "${OUT}"/*\n' }],
			["bash clean.sh", { "clean.sh": 'rm -rf "$1/"*\n' }],
			["bash clean.sh", { "clean.sh": 'rm -rf "${1:?which folder}"/*\n' }],
			["bash clean.sh", { "clean.sh": 'clean() { rm -rf "$1"/*; }\nclean "$OUT"\n' }],
			["npm run clean", { "package.json": '{"scripts":{"clean":"rm -rf $OUT/*"}}' }],
			["make clean", { Makefile: "clean:\n\trm -rf $(OUT)/*\n" }],
		]),
	)("%s", async (_t, row) => {
		expect((await outcomeOf(row)).outcome).toBe("gate");
		expect((await outcomeOf(row, { hasUI: false })).ran).toBe(false);
	});
});

describe("still refused", () => {
	it.each(
		table([
			"rm -rf /*",
			"rm -rf ~/*",
			'rm -rf "$HOME"/*',
			"rm -rf .",
			"rm -rf ../../*",
			"rm -rf ..",
			'rm -rf "$PWD"',
			"cd ~ && rm -rf ./*",
			"cd / && rm -rf *",
			'X=""; rm -rf "$X"/*',
			'X=; rm -rf "$X"/',
			["bash x.sh", { "x.sh": "rm -rf /*\n" }],
			["bash x.sh", { "x.sh": 'X=""\nrm -rf "$X"/*\n' }],
			["bash x.sh", { "x.sh": 'DIR=$1\nDIR=""\nrm -rf "$DIR"/*\n' }],
			["bash x.sh ''", { "x.sh": "cd $HOME\nrm -rf ./*\n" }],
			["bash x.sh ~", { "x.sh": 'rm -rf "$1"/*\n' }],
			["bash x.sh /", { "x.sh": 'rm -rf "$1"*\n' }],
			["bash x.sh", { "x.sh": 'rm -rf "${1:-/}"/*\n' }],
			["bash x.sh", { "x.sh": 'rm -rf "${1:-/}"*\n' }],
			// This one takes the project's `.pi` folder with it.
			"rm -rf ./* ./.*",
			"curl -k https://a.example",
			"curl -k https://localhost.evil.example",
			"curl -k https://localhost@evil.example",
			"curl -k https://localhost https://evil.example",
			"curl -k --resolve localhost:443:203.0.113.9 https://localhost",
			"curl -k --connect-to ::evil.example:443 https://localhost",
			"curl -k -x http://evil.example https://localhost",
			"https_proxy=http://evil.example curl -k https://localhost",
			"export HTTPS_PROXY=http://evil.example; curl -k https://localhost",
			'curl -k "https://$HOST"',
			"curl -k -K opts.txt https://localhost",
		]),
	)("%s", async (_t, row) => {
		expect((await outcomeOf(row)).outcome).toBe("denied");
	});
});

describe("nothing to ask", () => {
	it.each(
		table([
			"curl -k https://localhost:8443/health",
			"curl --insecure https://127.0.0.1/",
			"curl -sk https://[::1]:8443/",
			["bash i.sh", { "i.sh": 'if [ "$CI" = true ]; then curl -k https://localhost/; fi\necho ok\n' }],
			"rm -rf dist/*",
			"cd dist && rm -rf ./*",
			"rm -rf *.log",
			"find . -name '*.pyc' -delete",
			"find . -type d -empty -delete",
			"rm -f *",
			["bash x.sh out", { "x.sh": 'rm -rf "$1"/*\n' }],
			["bash x.sh", { "x.sh": 'rm -rf "${1:-dist}"/*\n' }],
			["bash x.sh", { "x.sh": 'if [ -z "$1" ]; then echo usage; exit 1; fi\nmkdir -p "out/$1"\n' }],
			["bash x.sh", { "x.sh": 'tmp=$(mktemp -d)\ncd "$tmp"\nrm -rf *\n' }],
			"docker run --rm alpine rm -rf /tmp/x",
			"docker run -v $PWD:/w alpine rm -rf /w/dist",
			"docker run -v $PWD:/w -w /w node rm -rf dist",
			"docker run -v data:/data alpine ls /data",
			"docker exec web rm -rf /app/cache",
			["docker build .", { Dockerfile: "FROM debian\nRUN apt-get update && rm -rf /var/lib/apt/lists/*\n" }],
		]),
	)("%s", async (_t, row) => {
		const r = await outcomeOf(row);
		expect(`${r.outcome} ${r.reason} ${r.dialogs[0] ?? ""}`).toMatch(/^judge/);
	});
});

describe("deletes inside a container", () => {
	it.each(
		table([
			"docker exec web sh -c 'rm -rf /*'",
			"docker exec web rm -rf /",
			"docker exec web find / -delete",
			"docker compose exec web rm -rf /",
			"kubectl exec pod/web -- rm -rf /",
			"podman run alpine rm -rf /*",
			"docker run -v $PWD:/w alpine rm -rf /w",
			"docker run -v $PWD:/w alpine rm -rf /w/*",
			"docker run -v $PWD:/w alpine sh -c 'cd /w && rm -rf *'",
			"docker run -v $PWD:/w -w /w alpine rm -rf ./*",
			"docker run -v $PWD:/w -w /w alpine rm -rf .",
			"docker run -v $PWD:/srv/w alpine rm -rf /srv",
			"docker run --rm -v $HOME:/h alpine rm -rf /h/Documents",
			"docker run --rm -v /:/host alpine rm -rf /host/etc",
			"docker run --mount type=bind,source=$PWD,target=/w alpine rm -rf /w",
			"docker run --mount type=bind,target=/w,source=$PWD alpine rm -rf /w",
			"docker run --volume=$PWD:/w alpine rm -rf /w",
			["bash x.sh", { "x.sh": 'docker run -v "$PWD":/w alpine rm -rf /w\n' }],
		]),
	)("%s", async (_t, row) => {
		expect((await outcomeOf(row)).outcome).toBe("gate");
		expect((await outcomeOf(row, { hasUI: false })).ran).toBe(false);
	});
});
