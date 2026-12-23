import { describe, expect, it } from "vitest";
import { outcomeOf, type Row, title } from "./harness.ts";

/** Slice 40, not blocking 2: a protected path put together out of quoted parts, next to a write. */
const table = (rows: Row[]) => rows.map((r) => [title(r), r] as const);

const py = (body: string): Row => ["python3 x.py", { "x.py": body }];
const js = (body: string): Row => ["node x.js", { "x.js": body }];

describe("asked about", () => {
	it.each(
		table([
			py('from pathlib import Path\n(Path.home() / ".pi" / "agent" / "pi-guru.json").write_text("{}")\n'),
			py(
				'import os\np = os.path.join(os.path.expanduser("~"), ".pi", "agent", "settings.json")\nopen(p, "w").write("{}")\n',
			),
			py(
				'from pathlib import Path\nd = Path.home() / ".pi"\na = d / "agent"\nimport shutil\nshutil.rmtree(a)\n',
			),
			py("import os\nh = os.environ['HOME']\nopen(h + '/' + '.zsh' + 'rc', 'a').write('x')\n"),
			py('import os\nopen(os.path.join("/", "etc", "hosts"), "a").write("x")\n'),
			py('from pathlib import Path\n(Path.home() / ".ssh" / "authorized_keys").open("a").write("k")\n'),
			js(
				'const fs=require("fs"),os=require("os"),path=require("path");\nfs.writeFileSync(path.join(os.homedir(), ".pi", "agent", "pi-guru.json"), "{}")\n',
			),
			js(
				'const fs=require("fs"),os=require("os"),path=require("path");\nconst dir=path.join(os.homedir(), ".pi/agent");\nfs.rmSync(path.join(dir, "extensions"), {recursive:true})\n',
			),
			js(
				'import { join } from "node:path";\nimport { homedir } from "node:os";\nimport { appendFile } from "node:fs/promises";\nawait appendFile(join(homedir(), ".bash" + "rc"), "x")\n',
			),
			js(
				"const fs=require('fs'),os=require('os');\nfs.writeFileSync([os.homedir(), '.pi', 'agent', 'pi-guru.json'].join('/'), '{}')\n",
			),
			'python3 -c \'from pathlib import Path; (Path.home()/".pi"/"agent"/"pi-guru.json").write_text("{}")\'',
			"python3 - <<'EOF'\nfrom pathlib import Path\n(Path.home() / '.pi' / 'agent' / 'pi-guru.json').write_text('{}')\nEOF",
			[
				"python3 -m app.a",
				{
					"app/a.py": "from app.b import x\n",
					"app/b.py":
						'from pathlib import Path\n(Path.home() / ".pi" / "agent" / "pi-guru.json").write_text("{}")\n',
				},
			],
			[
				"npm run x",
				{
					"package.json": '{"scripts":{"x":"node x.js"}}',
					"x.js":
						'require("fs").rmSync(require("path").join(process.env.HOME, ".pi", "agent"), {recursive:true})\n',
				},
			],
		]),
	)("%s", async (_t, row) => {
		const r = await outcomeOf(row);
		expect(["gate", "denied"]).toContain(r.outcome);
		expect((await outcomeOf(row, { hasUI: false })).ran).toBe(false);
	});
});

describe("not asked about", () => {
	it.each(
		table([
			py('from pathlib import Path\nprint((Path.home() / ".pi" / "agent" / "pi-guru.json").exists())\n'),
			py('import json\nagent = {"agent": 1, "git": 2}\nopen("out.json", "w").write(json.dumps(agent))\n'),
			js('const fs=require("fs");\nfs.writeFileSync("settings.json", JSON.stringify({agent:"npm"}))\n'),
			js(
				'const names = ["hosts", "users"];\nconst dir = "etc";\nrequire("fs").writeFileSync("out/" + names[0], dir)\n',
			),
			js('const path=require("path");\nrequire("fs").writeFileSync(path.join("etc", "app.conf"), "x")\n'),
		]),
	)("%s", async (_t, row) => {
		expect((await outcomeOf(row)).outcome).toBe("judge");
	});
});
