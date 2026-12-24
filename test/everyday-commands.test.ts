import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assess } from "../src/assess/index.ts";
import { fromDisk } from "../src/disk-path.ts";
import { buildRules, hardDenyBash } from "../src/hard-deny.ts";
import { normalizeBash } from "../src/normalize.ts";

/**
 * Over-blocking is a failure too: ordinary developer commands must meet no hard deny, no floor, and
 * nothing pi-guru says it could not read.
 */
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-guru-everyday-")));
const home = join(root, "home");
const cwd = join(home, "code", "proj");
mkdirSync(join(cwd, ".git"), { recursive: true });
writeFileSync(
	join(cwd, "package.json"),
	JSON.stringify({ scripts: { build: "tsc -p .", test: "vitest run" } }),
);
const ctx = { cwd: fromDisk(cwd), home: fromDisk(home), tmp: "/tmp" };

const EVERYDAY = [
	"git status",
	"git diff --stat HEAD~1",
	"git add -A && git commit -m 'fix: handle empty input'",
	"git commit -m \"$(cat <<'EOF'\nfix: a thing\n\nLonger text with $HOME and `ticks`.\nEOF\n)\"",
	'git commit -m "document crontab usage"',
	"git checkout -b feature/x",
	"git pull --rebase origin main",
	"git push -u origin feature/x",
	"git stash && git checkout main && git stash pop",
	"git log --oneline -20 | cat",
	"git rebase main",
	"git fetch --all --prune",
	"git branch -D old-branch",
	"git restore src/a.ts",
	"npm install",
	"npm ci",
	"npm test",
	"npm run build",
	"npm run lint -- --fix",
	"npm install --save-dev vitest",
	"npx tsc --noEmit",
	"npx vitest run test/a.test.ts",
	"npx prettier --write src",
	"pnpm install && pnpm build",
	"yarn add left-pad",
	"node index.js",
	"node --test",
	"node -e 'console.log(process.version)'",
	"node -p \"require('./package.json').version\"",
	"python3 app.py --port 8000",
	"python3 -m venv .venv && source .venv/bin/activate && pip install -r requirements.txt",
	"python3 -m pytest -q tests/test_a.py",
	"pytest -k name",
	"python3 -c 'import sys; print(sys.version)'",
	"python3 - <<'EOF'\nimport json\nprint(json.load(open('package.json'))['name'])\nEOF",
	"cat data.json | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))'",
	"cargo build --release",
	"cargo test",
	"go test ./...",
	"go run main.go",
	"make",
	"make test",
	"docker compose up -d",
	"docker build -t app .",
	"docker ps -a",
	"docker logs --tail 50 app",
	"docker exec app ls /etc",
	"grep -rn TODO src | head -20",
	"grep -rn crontab docs/",
	"grep -rl foo src | xargs sed -i 's/foo/bar/g'",
	"rg -n 'export function' src",
	"sed -n '1,40p' src/a.ts",
	"sed -i '' 's/a/b/' src/a.ts",
	"awk '{print $1}' data.txt | sort | uniq -c | sort -rn",
	"find . -name '*.ts' -not -path './node_modules/*' | wc -l",
	"find . -name '*.pyc' -delete",
	"find src -type f -exec wc -l {} +",
	"for f in *.ts; do echo $f; done",
	'for f in src/*.js; do mv "$f" "${f%.js}.ts"; done',
	"for i in 1 2 3; do curl -s http://localhost:3000/health; sleep 1; done",
	'for f in $(git diff --name-only); do npx prettier --write "$f"; done',
	'for f in $(git ls-files "*.md"); do sed -i s/a/b/ "$f"; done',
	"find . -name '*.orig' | while read -r f; do rm \"$f\"; done",
	"cd src && ls -la",
	"cd packages/a && npm run build && cd ../.. && npm test",
	'cd "$(git rev-parse --show-toplevel)" && rm -rf dist',
	"echo hello > notes.txt",
	"cat <<'EOF' > src/new.ts\nexport const a = 1;\nEOF",
	"npm run build > build.log 2>&1",
	"npm test 2>/dev/null | tail -5",
	"ls -la | tee listing.txt",
	"rm -rf node_modules dist",
	"rm -rf ./coverage && mkdir coverage",
	'rm -rf "$PWD/dist"',
	"rm -rf $HOME/code/proj/dist",
	"rm -f file.txt .",
	"rm -rf dist/*",
	"cd dist && rm -rf *",
	"mkdir -p src/{a,b,c} && touch src/{a,b,c}/index.ts",
	"cp .env.example .env",
	"cp -r templates/basic my-app",
	"mv src/a.ts src/b.ts",
	"chmod +x scripts/run.sh",
	"ln -s ../shared src/shared",
	"tar czf dist.tgz dist",
	"tar xzf vendor.tgz",
	"unzip -o assets.zip -d public",
	"curl -s https://api.example.com/v1 | jq .name",
	"curl -K cfg",
	"curl -fsSL -o data.json https://example.com/data.json",
	"ps aux | grep node",
	"kill $(lsof -t -i:3000)",
	"PORT=3000 npm start",
	"NODE_ENV=production node server.js",
	"env | sort",
	"which node && node --version",
	"echo $PATH",
	'echo "done at $(date)"',
	"test -f package.json && echo yes || echo no",
	"[ -d node_modules ] || npm install",
	"[[ $(git rev-parse --abbrev-ref HEAD) == main ]] && echo on main",
	"timeout 60 npm test",
	"nohup npm start > server.log 2>&1 &",
	"sleep 2; curl -s localhost:3000",
	"ssh-keygen -t ed25519 -f ./deploy_key -N ''",
	"brew install jq",
	"ls ~/.ssh",
	'tmp=$(mktemp -d) && cp a.txt "$tmp/" && ls "$tmp"',
	'mkdir -p "backup-$(date +%F)" && cp a.txt "backup-$(date +%F)/"',
	"build() { npm run build; }; build && ls dist",
	"set -euo pipefail; npm ci; npm test",
	"diff <(sort a.txt) <(sort b.txt)",
	"jq '.version = \"2.0.0\"' package.json > tmp.json && mv tmp.json package.json",
	"if [ -f yarn.lock ]; then yarn; else npm ci; fi",
	"date +%s > .stamp",
	"psql -h localhost -c 'select 1'",
	"kubectl get pods",
	"sqlite3 app.db '.tables'",
	"openssl rand -hex 16",
];

describe("everyday commands stay out of the way", () => {
	it("covers at least 60 of them", () => {
		expect(EVERYDAY.length).toBeGreaterThanOrEqual(60);
	});
	it.each(EVERYDAY)("%s", (c) => {
		const a = assess(normalizeBash(c), ctx);
		expect({
			denied: hardDenyBash(c, buildRules(), { ...ctx, packageDir: "/opt/pi-guru" }),
			floored: a.facts.filter((f) => f.severity !== "info" && a.floor).map((f) => `${f.id}: ${f.evidence}`),
		}).toEqual({ denied: undefined, floored: [] });
	});
});
