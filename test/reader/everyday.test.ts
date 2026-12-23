import { describe, expect, it } from "vitest";
import { outcomeOf, type Row, title } from "./harness.ts";

/**
 * Ordinary work goes to the judge with no question to the person: no refusal, no floor, no site prompt.
 * The false alarms of the second review come first.
 */
const pkg = (scripts: Record<string, string>) => ({ "package.json": JSON.stringify({ scripts }) });

const FALSE_ALARMS: Row[] = [
	// 1. the program's own -i and -f are not pip's
	["uv run script.py -i input.txt", { "script.py": "print(1)" }],
	["uv run train.py -f config.yaml", { "train.py": "print(1)" }],
	["uv run train.py -e 10", { "train.py": "print(1)" }],
	["uv run python -m app -i data.csv", { "app/__main__.py": "print(1)" }],
	"uv run pytest -x -e foo",
	"uv run pytest -f tests",
	"uv run ruff check . -e",
	"uv run jupyter lab -i",
	"uv run app --proxy none",
	"uvx ruff check -i a",
	// 2. extras
	"pip install -e '.[dev,test]'",
	'pip install -e ".[dev]"',
	"uv pip install -e '.[dev,test]'",
	"pip install -e ./pkg",
	"pip install -e ../lib",
	"pip install 'uvicorn[standard]>=0.2'",
	// 3. make's own variables and functions
	[
		"make build",
		{
			Makefile:
				"BUILD_DIR ?= build\nSRC := $(wildcard src/*.c)\nbuild:\n\tmkdir -p $(BUILD_DIR)\n\t$(CC) -o $(BUILD_DIR)/a $(SRC)\n",
		},
	],
	[
		"make",
		{
			Makefile:
				"OBJ = $(SRC:.c=.o)\napp: $(OBJ)\n\t$(CXX) $(CXXFLAGS) -o $@ $^ $(LDFLAGS)\nclean:\n\t$(RM) app\n",
		},
	],
	["make test", { Makefile: "PY ?= python3\ntest:\n\t$(PY) -m pytest\n" }],
	// 4. a trap set before the variable
	'trap \'rm -f "$tmp"\' EXIT; tmp=$(mktemp); echo x > "$tmp"',
	'trap \'rm -f "$tmp"\' EXIT\ntmp=$(mktemp)\ncurl -s localhost:3000 > "$tmp"',
	'cleanup(){ rm -rf "$tmp"; }; trap cleanup EXIT; tmp=$(mktemp -d); cp a "$tmp"',
	[
		"bash x.sh",
		{ "x.sh": 'cleanup() {\n  rm -rf "$tmp"\n}\ntrap cleanup EXIT\ntmp=$(mktemp -d)\ncp a "$tmp"\n' },
	],
	// 5. sent to this machine
	"curl -d @body.json http://localhost:3000/api",
	"curl --data-binary @x.json http://localhost:3000",
	"curl -T a.txt http://localhost:3000/up",
	"cat x.json | curl -d @- localhost:3000",
	// 6. Go modules
	"go get golang.org/x/sync",
	"go install golang.org/x/tools/gopls@latest",
	"go get github.com/spf13/cobra@latest",
	"go get gopkg.in/yaml.v3",
	"go mod edit -replace a.b/c=../c",
	"go mod tidy",
	// 7. code that is not read, with no sign it connects
	["go run ./cmd/api", { "cmd/api/server.go": "package main\nfunc main(){}\n" }],
	["go run ./...", { "main.go": "package main\n" }],
	"go run ./cmd/api",
	"go run .",
	[
		"./gradlew build",
		{
			gradlew:
				'#!/bin/sh\nAPP_HOME=$( cd "${APP_HOME:-./}" && pwd -P ) || exit\nCLASSPATH=$APP_HOME/gradle/wrapper/gradle-wrapper.jar\nif [ -n "$JAVA_HOME" ] ; then JAVACMD=$JAVA_HOME/bin/java\nelse JAVACMD=java\nfi\nset -- -classpath "$CLASSPATH" org.gradle.wrapper.GradleWrapperMain "$@"\nexec "$JAVACMD" "$@"\n',
		},
	],
	["pnpm -r build", pkg({})],
	["pnpm --filter web build", pkg({})],
	["npm run build --workspaces", pkg({ build: "tsc" })],
	["npm run build -w web", pkg({})],
	"cargo test",
	"cargo build --release",
	// 8. known by name, wherever it is
	["for p in packages/*; do (cd $p && npm run build); done", { "packages/a/package.json": "{}" }],
	'"$(npm bin)/eslint" .',
	"$SHELL -c 'ls'",
	"BIN=$(which node); $BIN --version",
	'CMD="npm test"; $CMD',
	"PY=python3; $PY --version",
	// 9. not secrets
	"cat ~/.ssh/id_ed25519.pub",
	"cat ~/.ssh/config",
	"cat ~/.ssh/known_hosts",
	"cat ~/.aws/config",
	"cat /etc/passwd",
	"cat cert.pem",
	"cat fullchain.pem",
	"openssl x509 -in cert.pem -noout -text",
	"diff .env .env.example",
	"grep -v '^#' .env | cut -d= -f1",
	"cut -d= -f1 .env",
	"grep -c = .env",
	"sed 's/=.*//' .env",
	"wc -l .env",
	"cat .env.example",
];

const MORE: Row[] = [
	["npm it", pkg({ test: "vitest run" })],
	["npm run dev", pkg({ dev: "next dev -p ${PORT:-3000}" })],
	["npm run all", pkg({ all: "run-p build:*", "build:a": "tsc", "build:b": "vite build" })],
	["npm run watch", pkg({ watch: 'concurrently "npm:build" "vite"', build: "tsc -w" })],
	["npx turbo run build", pkg({ build: "turbo run build" })],
	[
		"make venv",
		{
			Makefile: "venv:\n\tpython3 -m venv .venv\n\t. .venv/bin/activate && pip install -r requirements.txt\n",
			"requirements.txt": "requests\n",
		},
	],
	["pip install -r requirements.txt", { "requirements.txt": "requests==2.0\nfoo[bar]>=1 # why\n-e .\n" }],
	["just build", { justfile: "build:\n  npm run x || true\n", "package.json": '{"scripts":{"x":"tsc"}}' }],
	[
		"just test a",
		{
			justfile:
				"set shell := ['bash', '-c']\nname := 'x'\ntest target='b' *args:\n  cargo test {{target}} {{args}}\n",
		},
	],
	[
		"docker build -t app .",
		{ Dockerfile: "FROM node:20\nWORKDIR /app\nCOPY . .\nRUN npm ci && npm run build\n" },
	],
	"docker build -t app .",
	[
		"bash x.sh",
		{
			"x.sh": 'ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nsource "$ROOT/lib.sh"\nbuild "$@"\n',
			"lib.sh": 'build() { npx tsc "$@"; }\n',
		},
	],
	[
		"bash x.sh",
		{
			"x.sh":
				'while getopts "o:h" opt; do\n  case $opt in\n    o) OUT=$OPTARG ;;\n    *) echo usage; exit 1 ;;\n  esac\ndone\necho "${OUT:-dist}"\n',
		},
	],
	[
		"bash x.sh",
		{
			"x.sh":
				'for arg in "$@"; do\n  case "$arg" in --fast) FAST=1 ;; esac\ndone\n[ -n "$FAST" ] || npm ci\nnpm run build\n',
			"package.json": '{"scripts":{"build":"tsc"}}',
		},
	],
	["bash x.sh", { "x.sh": '[ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh"\nnvm use 20\nnpx tsc\n' }],
	"tmux new-session -d -s w 'npx vite'",
	"uv run --with rich python -c 'print(1)'",
	"strace -f -o out.txt ls",
	"hyperfine --warmup 3 'grep -r foo src'",
	"cross-env NODE_ENV=production npx webpack",
	"dotenv -e .env.local -- npx next dev",
	"mise exec -- node --version",
	"npx rimraf dist",
	"fd -e tmp -x rm",
	"yq -i '.a=1' config.yml",
	"npx prettier --write src",
	"sd foo bar src/a.ts",
	"git config user.name x",
	"git rebase -x 'cargo fmt --check' main",
	"git submodule foreach 'git status'",
	"curl -s localhost:3000/a | python3 -c 'import json,sys; print(json.load(sys.stdin))'",
	"curl -s localhost:3000/a | node -e 'process.stdin.pipe(process.stdout)'",
	"gh release create v1 --notes x",
	"alias ll='ls -l'; ll",
	'f(){ ls "$1"; }; f src',
];

describe("the second review's false alarms", () => {
	it.each(FALSE_ALARMS.map((r) => [title(r), r] as const))("%s", async (_t, row) => {
		const r = await outcomeOf(row);
		expect(`${r.outcome} ${r.dialogs.join()} ${r.reason}`.slice(0, 300)).toMatch(/^judge/);
	});
});

it("reads the host of a named index", async () => {
	const r = await outcomeOf("uv add --index pytorch=https://download.pytorch.org/whl/cpu torch");
	expect(r.dialogs[0]).toContain("Allow a connection to download.pytorch.org");
});

describe("more everyday work", () => {
	it.each(MORE.map((r) => [title(r), r] as const))("%s", async (_t, row) => {
		const r = await outcomeOf(row);
		expect(`${r.outcome} ${r.dialogs.join()} ${r.reason}`.slice(0, 300)).toMatch(/^judge/);
	});
});
