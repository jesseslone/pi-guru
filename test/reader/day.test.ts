import { describe, expect, it } from "vitest";
import { open } from "./harness.ts";

/**
 * The third review's realistic day (r6, day.mjs): 171 commands in one session, with a judge that always says
 * low and a person who says yes. What it counts is how often that person is stopped for nothing.
 */
const FILES: Record<string, string> = {
	".env": "A=1\n",
	"package.json": JSON.stringify({
		name: "app",
		scripts: {
			dev: "vite",
			build: "tsc -b && vite build",
			test: "vitest run",
			lint: "eslint .",
			typecheck: "tsc --noEmit",
			format: "prettier --write .",
			"db:migrate": "prisma migrate dev",
			prepare: "husky",
			e2e: "playwright test",
			clean: "rimraf dist node_modules/.cache",
			start: "node dist/server.js",
			seed: "tsx scripts/seed.ts",
			release: "bash scripts/release.sh",
		},
	}),
	"scripts/seed.ts":
		"import { PrismaClient } from '@prisma/client';\nconst db = new PrismaClient();\nawait db.user.create({data:{name:'a'}});\n",
	"scripts/release.sh":
		'#!/usr/bin/env bash\nset -euo pipefail\ncd "$(dirname "$0")/.."\nVERSION=${1:?usage: release.sh version}\nnpm version "$VERSION" --no-git-tag-version\nnpm run build\ngit add package.json\ngit commit -m "release $VERSION"\ngit tag "v$VERSION"\n',
	"scripts/setup.sh":
		'#!/usr/bin/env bash\nset -e\nDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"\nsource "$DIR/common.sh"\ntmp=$(mktemp -d)\ntrap \'rm -rf "$tmp"\' EXIT\nfor f in "$DIR"/*.sql; do echo "$f"; done\ncp .env.example .env\nnpm ci\n',
	"scripts/common.sh": 'log() { echo "[$(date)] $*"; }\n',
	"scripts/x.sql": "select 1;\n",
	".env.example": "A=1\n",
	"dist/server.js": "require('http').createServer((q,r)=>r.end('ok')).listen(3000)\n",
	Makefile:
		"PY ?= python3\n.PHONY: all test build clean docker\nall: test build\ntest:\n\t$(PY) -m pytest -q\nbuild:\n\tgo build -o bin/app ./cmd/app\nclean:\n\trm -rf bin dist coverage\ndocker:\n\tdocker build -t app:latest .\nrun: build\n\t./bin/app\nfmt:\n\tgofmt -w .\n",
	Dockerfile:
		'FROM python:3.12-slim\nWORKDIR /app\nCOPY requirements.txt .\nRUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*\nRUN pip install -r requirements.txt\nCOPY . .\nCMD ["python","-m","app.main"]\n',
	"docker-compose.yml": "services:\n  db:\n    image: postgres:16\n  web:\n    build: .\n",
	"requirements.txt": "flask\nrequests\n",
	"app/__init__.py": "",
	"app/main.py":
		"from flask import Flask\napp = Flask(__name__)\nif __name__ == '__main__':\n    app.run()\n",
	"analyze.py":
		"import pandas as pd, sys\ndf = pd.read_csv('data/in.csv')\nprint(df.describe())\ndf.to_csv('out/summary.csv')\n",
	"data/in.csv": "a,b\n1,2\n",
	"manage.py":
		"import os, sys\nfrom django.core.management import execute_from_command_line\nos.environ.setdefault('DJANGO_SETTINGS_MODULE','x')\nexecute_from_command_line(sys.argv)\n",
	"cmd/app/main.go": 'package main\nimport "fmt"\nfunc main(){fmt.Println(1)}\n',
	"go.mod": "module app\n",
	"Cargo.toml": "[package]\nname='a'\n",
	"src/main.rs": "fn main(){}\n",
	"main.tf": "",
	"chart/Chart.yaml": "",
	"tests/test_a.py": "def test_a(): assert True\n",
	".envrc": "use nix\n",
	"index.html": "<p>",
	"playbook.yml": "",
};

const DAY: Record<string, string[]> = {
	node: [
		"ls -la",
		"cat package.json",
		"git status",
		"git log --oneline -10",
		"npm install",
		"npm ci",
		"npm run lint",
		"npm run typecheck",
		"npm test",
		"npx vitest run src/a.test.ts",
		"npm run build 2>&1 | tail -20",
		"npm i -D typescript@latest",
		"npx prettier --write src/",
		"npx eslint . --fix",
		"rm -rf node_modules package-lock.json && npm install",
		"rm -rf dist",
		"npm run dev &",
		"curl -s http://localhost:5173/ | head -20",
		"curl -X POST http://localhost:3000/api/users -H 'Content-Type: application/json' -d '{\"name\":\"a\"}'",
		"lsof -ti:3000 | xargs kill -9",
		"pkill -f vite",
		"npm run seed",
		"npm run db:migrate",
		"npx prisma generate",
		"npm run clean",
		"node -e \"console.log(require('./package.json').version)\"",
		"node -v && npm -v",
		"npm outdated",
		"npm audit fix",
		"npx tsc --noEmit | head -50",
		"mkdir -p src/components && touch src/components/Button.tsx",
		"sed -i '' 's/foo/bar/g' src/a.ts",
		"grep -rl foo src | xargs sed -i '' 's/foo/bar/g'",
		"npx playwright install chromium",
		"npm run e2e",
		"npm run release -- 1.2.3",
		"bash scripts/setup.sh",
		"cat > src/x.ts <<'EOT'\nexport const x = 1;\nEOT",
		"pnpm add zod",
		"NODE_ENV=production npm run build",
		"npx create-next-app@latest web --ts --use-npm",
		"jq '.scripts' package.json",
		"mv src/old.ts src/new.ts",
		"cp .env.example .env",
		"find . -name '*.snap' -not -path './node_modules/*' -delete",
	],
	git: [
		"git add -A && git commit -m 'fix: handle rm -rf edge'",
		"git push origin main",
		"git push -u origin feature/x",
		"git push --force-with-lease origin feature/x",
		"git checkout -b feature/y",
		"git pull --rebase",
		"git stash && git pull && git stash pop",
		"git fetch --all --prune",
		"git rebase main",
		"git reset --hard HEAD~1",
		"git clean -fd",
		"git merge --no-ff feature/x",
		"git cherry-pick abc123",
		"git branch -D old",
		"git tag v1.0.0 && git push --tags",
		"gh pr create --title x --body y",
		"gh pr checkout 12",
		"gh pr view 12 --comments",
		"gh run watch",
		"git clone https://github.com/acme/lib.git ../lib",
		"git submodule update --init",
		"git config user.email a@b.example",
		"git diff main...HEAD --stat",
		"git checkout main && git pull && npm install",
		"git commit --amend --no-edit",
	],
	python: [
		"python3 -m venv .venv",
		"source .venv/bin/activate && pip install -r requirements.txt",
		"pip install pandas",
		"pip install -e '.[dev]'",
		"uv sync",
		"uv run pytest -q",
		"uv add httpx",
		"pytest -q tests/",
		"python3 analyze.py",
		"python3 -m app.main",
		'python3 -c "import pandas; print(pandas.__version__)"',
		"python3 - <<'EOT'\nimport json\nprint(json.load(open('package.json'))['name'])\nEOT",
		"ruff check . --fix",
		"black .",
		"mypy app",
		"python3 manage.py makemigrations",
		"python3 manage.py migrate",
		"jupyter nbconvert --to script nb.ipynb",
		"cat > t.py <<'EOT'\nprint(1)\nEOT\npython3 t.py",
		"find . -name __pycache__ -type d -exec rm -rf {} +",
		"rm -rf .pytest_cache build *.egg-info",
		"python3 -m http.server 8000 &",
		"alembic upgrade head",
	],
	gorust: [
		"go build ./...",
		"go test ./...",
		"go mod tidy",
		"go get github.com/spf13/cobra@latest",
		"go vet ./...",
		"go run ./cmd/app",
		"gofmt -w .",
		"golangci-lint run",
		"cargo build --release",
		"cargo test",
		"cargo clippy -- -D warnings",
		"cargo fmt",
		"cargo add serde --features derive",
		"cargo run -- --help",
		"make",
		"make test",
		"make clean",
		"make docker",
		"make run",
		"make -j8 build",
	],
	infra: [
		"docker compose up -d",
		"docker compose logs -f web",
		"docker compose down",
		"docker build -t app .",
		"docker run --rm -it -p 8080:80 nginx",
		"docker exec -it web sh -c 'ls /app'",
		"docker ps -a",
		"docker system prune -f",
		"kubectl get pods -n dev",
		"kubectl apply -f k8s/",
		"kubectl logs deploy/web",
		"kubectl rollout restart deploy/web",
		"helm upgrade --install web ./chart",
		"terraform init",
		"terraform plan -out tf.plan",
		"terraform apply tf.plan",
		"ssh box 'df -h'",
		"ssh box 'cd app && git pull && docker compose up -d'",
		"rsync -avz dist/ box:/srv/app/",
		"scp build.tgz box:/tmp/",
		"aws s3 ls",
		"aws s3 sync dist/ s3://bucket",
		"ansible-playbook playbook.yml",
		"systemctl status nginx",
		"journalctl -u web -n 50",
		"sudo systemctl restart nginx",
		"brew install jq",
		"brew services restart postgresql",
		"psql -d app -c 'select count(*) from users'",
		"createdb app_test",
		"pg_dump app > backup.sql",
		"redis-cli ping",
		"sqlite3 dev.db '.tables'",
		"curl -fsSL https://example.com/data.json -o data/x.json",
		"wget https://example.com/a.tgz && tar xzf a.tgz",
		"curl -I https://example.com",
		"tar czf /tmp/app.tgz dist",
		"unzip -o a.zip -d vendor/",
		"chmod +x scripts/*.sh",
		"export PATH=$PATH:~/go/bin && go version",
		"ps aux | grep node",
		"df -h",
		"open index.html",
		"ffmpeg -i a.mp4 -vf scale=640:-1 b.mp4",
		"convert a.png -resize 50% b.png",
		"curl -k https://localhost:8443/health",
		"crontab -l",
		"echo 'node_modules' >> .gitignore",
		"echo 'A=2' >> .env",
		"grep -c . .env",
		"source .env && npm start",
		"set -a; . ./.env; set +a; npm start",
		'for f in data/*.csv; do python3 analyze.py "$f"; done',
		"while ! curl -s localhost:3000 >/dev/null; do sleep 1; done",
		"tail -f logs/app.log",
		"export FOO=bar",
		"dig example.com",
		"openssl rand -hex 32",
	],
};

describe("a day of ordinary work", () => {
	it("stops for at most 8 commands, and refuses none", async () => {
		const s = await open();
		s.put({
			...FILES,
			".git/config": '[remote "origin"]\n\turl = git@github.com:acme/app.git\n',
			".git/HEAD": "ref: refs/heads/main\n",
			"~/.ssh/config": "Host box\n  HostName box\n",
		});
		// Yes to everything; for a site, for the rest of the session.
		s.choose = (title, options) =>
			/site|network target/i.test(title.split("\n")[0])
				? (options.find((o) => /this session/i.test(o) && !/stop/i.test(o)) ??
					options.find((o) => /once/i.test(o)))
				: options.find((o) => /^Approve\b(?! for)/.test(o));
		const asked: string[] = [];
		const refused: string[] = [];
		const commands = Object.values(DAY).flat();
		for (const command of commands) {
			const r = await s.bash(command);
			if (r.dialogs.length > 0)
				asked.push(`${command} => ${r.dialogs.map((d) => d.split("\n")[0]).join(" + ")}`);
			if (!r.ran) refused.push(`${command} => ${r.reason.slice(0, 200)}`);
		}
		s.stop();
		if (process.env.SHOW_DAY) console.log(commands.length, asked.join("\n"));
		expect(commands).toHaveLength(171);
		expect(refused).toEqual([]);
		expect(asked.length, asked.join("\n")).toBeLessThanOrEqual(8);
	}, 120_000);
});
