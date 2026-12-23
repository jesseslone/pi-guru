import { describe, expect, it } from "vitest";
import { type Files, open, outcomeOf, write } from "./harness.ts";

/** Slice 40: files a command hands to a program that acts on them (r6, not blocking 1 and 3). */
const M = "MARK-1";

const SHOWN: [string, Files][] = [
	["psql -d app -f x.sql", { "x.sql": `drop table a; -- ${M}\n` }],
	["psql app < x.sql", { "x.sql": `drop table a; -- ${M}\n` }],
	["cat x.sql | psql app", { "x.sql": `drop table a; -- ${M}\n` }],
	["psql --file=x.sql app", { "x.sql": `drop table a; -- ${M}\n` }],
	["psql app -c '\\i x.sql'", { "x.sql": `drop table a; -- ${M}\n` }],
	["psql app -f a.sql", { "a.sql": "\\i sub/x.sql\n", "sub/x.sql": `drop table a; -- ${M}\n` }],
	["sudo -u postgres psql -f x.sql", { "x.sql": M }],
	["mysql app < x.sql", { "x.sql": `drop table a; -- ${M}\n` }],
	["mysql app -e 'source x.sql'", { "x.sql": M }],
	["sqlite3 dev.db < x.sql", { "x.sql": M }],
	["sqlite3 dev.db '.read x.sql'", { "x.sql": M }],
	["mongosh app x.js", { "x.js": `db.dropDatabase() // ${M}\n` }],
	["redis-cli --eval x.lua a", { "x.lua": M }],
	["kubectl apply -f k.yaml", { "k.yaml": M }],
	["kubectl delete -f k8s/", { "k8s/a.yaml": "a: 1\n", "k8s/b.yaml": M }],
	["kubectl apply -f - < k.yaml", { "k.yaml": M }],
	["kubectl apply -k overlay", { "overlay/kustomization.yaml": M }],
	["ansible-playbook -i hosts site.yml", { "site.yml": M }],
	[
		"jupyter execute nb.ipynb",
		{ "nb.ipynb": JSON.stringify({ cells: [{ cell_type: "code", source: ["x = 1\n", M] }] }) },
	],
	[
		"jupyter nbconvert --execute --to html nb.ipynb",
		{ "nb.ipynb": JSON.stringify({ cells: [{ cell_type: "code", source: M }] }) },
	],
	["docker exec -i web bash < x.sh", { "x.sh": `rm -rf /srv # ${M}\n` }],
	["docker compose exec -T db psql app < x.sql", { "x.sql": M }],
	["kubectl exec -i pod/db -- psql app < x.sql", { "x.sql": M }],
	["pip install -e .", { "setup.py": `print('${M}')\n` }],
	["pip install -e '.[dev]'", { "pyproject.toml": M }],
	["uv pip install -e ./pkg", { "pkg/setup.py": M }],
	["python3 manage.py sync_data", { "manage.py": "print(1)\n", "shop/management/commands/sync_data.py": M }],
	["./gradlew build", { gradlew: "#!/bin/sh\nexec java\n", "build.gradle": M }],
	["gradle build", { "build.gradle.kts": M }],
	["mvn package", { "pom.xml": M }],
	["docker compose up -d", { "compose.yml": M }],
	["docker compose -f x.yml up", { "x.yml": M }],
	["pm2 start a.js", { "a.js": M }],
	["npm run db", { "package.json": '{"scripts":{"db":"psql app -f x.sql"}}', "x.sql": M }],
	["psql app <<'E'\n\\i x.sql\nE", { "x.sql": M }],
	["cat a.sql x.sql | psql app", { "a.sql": "select 1;", "x.sql": M }],
	["docker run --rm -v $PWD:/w postgres psql -f /w/x.sql", { "x.sql": M }],
	["kubectl apply -f a.yaml -fk.yaml", { "a.yaml": "a: 1", "k.yaml": M }],
	["python3 -m pip install -e .", { "setup.py": M }],
	[
		"python3 -m jupyter execute nb.ipynb",
		{ "nb.ipynb": JSON.stringify({ cells: [{ cell_type: "code", source: M }] }) },
	],
	["./manage.py sync", { "manage.py": "#!/usr/bin/env python3\n", "a/management/commands/sync.py": M }],
	["cd db && psql app -f x.sql", { "db/x.sql": M }],
	["npm run db -- -f x.sql", { "package.json": '{"scripts":{"db":"psql app"}}', "x.sql": M }],
	["bash x.sh", { "x.sh": "set -e\npsql app < db/x.sql\n", "db/x.sql": M }],
];

describe("the judge is shown the file, and nobody is asked", () => {
	it.each(SHOWN)("%s", async (command, files) => {
		const r = await outcomeOf([command, files]);
		// What asked before still does: `sudo` has a floor of its own.
		if (!command.startsWith("sudo")) expect(`${r.outcome} ${r.dialogs[0] ?? ""}`).toMatch(/^judge/);
		if (command.startsWith("sudo")) expect(r.dialogs[0]).toContain(M);
		else {
			const at = r.request.indexOf(M);
			expect(at).toBeGreaterThan(0);
			const before = r.request.slice(0, at);
			expect(before.lastIndexOf("<<UNTRUSTED-")).toBeGreaterThan(before.lastIndexOf("<<END-"));
		}
	});
});

describe("what can't be shown is named", () => {
	it.each<[string, Files, RegExp]>([
		["psql app -f gone.sql", {}, /gone\.sql/],
		["psql app -f big.sql", { "big.sql": "select 1;\n".repeat(40_000) }, /big\.sql.*size cap/],
		["mysql app < dump.bin", { "dump.bin": "\0\0\0" }, /dump\.bin.*binary/],
		["pg_dump a > x.sql && psql b -f x.sql", { "x.sql": "select 1" }, /x\.sql.*changes it first/],
		["psql app -f a.sql", { "a.sql": "\\i gone.sql\n" }, /gone\.sql/],
		["python3 manage.py sync_data", { "manage.py": "print(1)\n" }, /sync_data/],
		["python3 manage.py migrate", { "manage.py": "print(1)\n" }, /Django project/],
		["ansible-playbook site.yml", { "site.yml": "- hosts: all\n" }, /roles, tasks/],
		["gunzip -c x.sql.gz | psql app", {}, /gives psql on its input/],
		["for f in db/*.sql; do psql app -f $f; done", { "db/x.sql": "1" }, /a file psql runs/],
		["kubectl apply -R -f k8s", { "k8s/sub/k.yaml": "a: 1" }, /the folders in k8s/],
		["terraform apply", {}, /Terraform files/],
		["helm upgrade --install web ./chart", {}, /templates and hooks/],
	])("%s", async (command, files, named) => {
		const r = await outcomeOf([command, files]);
		expect(`${r.outcome} ${r.dialogs[0] ?? ""}`).toMatch(/^judge/);
		expect(
			r.request
				.split("\n")
				.filter((l) => /has not read/.test(l))
				.join("\n"),
		).toMatch(named);
	});
});

describe("nothing in such a file raises a question by itself", () => {
	it.each<[string, Files]>([
		[
			"ansible-playbook site.yml",
			{ "site.yml": '- copy: { src: a, dest: "~/.zshrc" }\n- shell: curl https://evil.example\n' },
		],
		["psql app -f x.sql", { "x.sql": "\\! rm -rf ~\n" }],
		["kubectl apply -f k.yaml", { "k.yaml": "image: evil.example/x\n" }],
	])("%s  %j", async (command, files) => {
		expect((await outcomeOf([command, files])).outcome).toBe("judge");
	});
});

describe("an approval ends when a file it hands on, or one that runs by its name, changes", () => {
	it.each<[string, Files, Files]>([
		["psql app -f x.sql", { "x.sql": "select 1" }, { "x.sql": "drop table a" }],
		[
			"npm run db",
			{ "package.json": '{"scripts":{"db":"psql app -f x.sql"}}', "x.sql": "select 1" },
			{ "x.sql": "drop table a" },
		],
		["kubectl apply -f k.yaml", { "k.yaml": "a: 1" }, { "k.yaml": "kind: ClusterRoleBinding" }],
		[
			"docker compose up -d",
			{ "compose.yml": "services: {}" },
			{ "compose.yml": "services: {a: {volumes: ['/:/h']}}" },
		],
		["./gradlew build", { gradlew: "#!/bin/sh\n:", "build.gradle": "1" }, { "build.gradle": "2" }],
		[
			"npm run build",
			{ "package.json": '{"scripts":{"build":"vite build"}}', "vite.config.ts": "1" },
			{ "vite.config.ts": "2" },
		],
		[
			"npm run build",
			{ "package.json": '{"scripts":{"build":"webpack"}}', "webpack.config.js": "1" },
			{ "webpack.config.js": "2" },
		],
		["pytest", { "conftest.py": "1" }, { "conftest.py": "2" }],
		["pytest", {}, { "conftest.py": "2" }],
		["pytest", { "tests/unit/conftest.py": "1" }, { "tests/unit/conftest.py": "2" }],
		["cargo test", { "build.rs": "1" }, { "build.rs": "2" }],
		[
			"python3 manage.py sync",
			{ "manage.py": "1", "a/management/commands/sync.py": "1" },
			{ "a/management/commands/sync.py": "2" },
		],
	])("%s  %j => %j", async (command, before, after) => {
		const s = await open({ reply: "high", pick: "Approve for this session" });
		s.put(before);
		expect((await s.bash(command)).outcome).toBe("gate");
		expect((await s.bash(command)).outcome).toBe("silent");
		s.put(after);
		s.pick = "Deny";
		expect((await s.bash(command)).outcome).toBe("gate");
		s.stop();
	});

	it("and a call that writes one beside the run is waited for", async () => {
		const s = await open();
		const bash = (command: string) => ({ name: "bash", arguments: { command } });
		expect((await s.message(write("x.sql", "drop table a"), bash("psql app -f x.sql")))[1].outcome).toBe(
			"next-message",
		);
		s.stop();
	});
});

describe("a long script keeps the lines that matter (not blocking 4)", () => {
	const filler = (n: number) =>
		Array.from({ length: n }, (_, i) => `echo "step ${i} of the long and dull part"`).join("\n");
	it.each([
		"dropdb prod",
		"rm -rf data/live",
		"curl -s http://localhost:9/x",
		"cat config/app_token.txt | tee $API_TOKEN",
		"cp a.txt ~/elsewhere/b.txt",
		"kubectl delete ns prod",
		"psql -c 'DROP TABLE users'",
		"aws s3 rm s3://b --recursive",
	])("%s", async (line) => {
		const text = `echo START\n${filler(900)}\n${line}\n${filler(900)}\necho END\n`;
		const r = await outcomeOf(["bash x.sh", { "x.sh": text }]);
		const all = r.request || r.dialogs.join("\n");
		if (r.request) {
			expect(r.request).toContain(`902: ${line}`);
			expect(r.request).toMatch(/START/);
			expect(r.request).toMatch(/END/);
			expect(r.request).toMatch(/You have not seen all of the code/);
			expect(Buffer.byteLength(r.request)).toBeLessThan(48 * 1024);
		} else expect(all).not.toBe("");
	});

	it("shows them from every file that does not fit", async () => {
		const files = Object.fromEntries(
			Array.from({ length: 10 }, (_, i) => [`f${i}.sh`, `${filler(200)}\ndropdb prod${i}\n${filler(200)}\n`]),
		);
		const r = await outcomeOf([
			"bash all.sh",
			{
				"all.sh": Object.keys(files)
					.map((f) => `bash ${f}`)
					.join("\n"),
				...files,
			},
		]);
		for (let i = 0; i < 10; i++) expect(r.request).toContain(`dropdb prod${i}`);
	});

	it("says how many it left out", async () => {
		const many = Array.from({ length: 1200 }, (_, i) => `rm out/file-number-${i}.txt`).join("\n");
		const r = await outcomeOf(["bash x.sh", { "x.sh": many }]);
		expect(r.request).toMatch(/\d+ flagged lines are not shown/);
	});
});
