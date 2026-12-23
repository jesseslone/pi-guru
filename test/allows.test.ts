import { mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SessionAllows } from "../src/allows.ts";

const at = { cwd: "/p", home: "/home/dev" };

describe("SessionAllows — bash command words", () => {
	it("passes a later call with the same harmless tool, and never one that writes ", () => {
		const a = new SessionAllows();
		a.allowBash("echo hi", at);
		expect(a.matchesBash("echo bye", at)).toBe(true);
		expect(a.matchesBash("echo bye > y", at)).toBe(false);
	});

	it("does not pass a different command word", () => {
		const a = new SessionAllows();
		a.allowBash("echo hi", at);
		expect(a.matchesBash("rm x", at)).toBe(false);
	});

	it("requires every command word in a chain to be allowed", () => {
		const a = new SessionAllows();
		a.allowBash("git pull", at);
		// git pull is allowed but npm is not
		expect(a.matchesBash("git pull && npm ci", at)).toBe(false);
		a.allowBash("npm run build", at);
		expect(a.matchesBash("git pull && npm ci", at)).toBe(false);
		a.allowBash("npm ci", at);
		expect(a.matchesBash("git pull && npm ci", at)).toBe(true);
	});

	it("never matches an unresolved (unparseable) call", () => {
		const a = new SessionAllows();
		a.allowBash("echo hi", at);
		expect(a.matchesBash("echo 'hi", at)).toBe(false);
	});

	it("never matches a call with no command words", () => {
		const a = new SessionAllows();
		expect(a.matchesBash("FOO=1", at)).toBe(false);
	});

	// C2: a compound approval must not smear its individual words into the set.
	it("does not remember any word from a multi-command approval", () => {
		const a = new SessionAllows();
		a.allowBash("git status && rm -rf build", at);
		expect(a.list().commands).toEqual([]);
		expect(a.matchesBash("rm -rf /important", at)).toBe(false);
		expect(a.matchesBash("git status", at)).toBe(false);
	});

	it("remembers a single-command approval even across an && of the same command", () => {
		const a = new SessionAllows();
		a.allowBash("git status && git log", at); // one kind of command: reading git
		expect(a.list().commands).toEqual(["git (reading)"]);
		expect(a.matchesBash("git diff", at)).toBe(true);
	});

	it("does not remember an unresolved approval", () => {
		const a = new SessionAllows();
		a.allowBash("$CMD x", at);
		a.allowBash("echo $(ls)", at);
		expect(a.isEmpty()).toBe(true);
	});
});

describe("SessionAllows — what an approval does not cover (#35 H7)", () => {
	// Approving the first never lets the second pass.
	it.each([
		["git status", "git status > ~/.bash_profile"],
		["git status", "git -c core.sshCommand='sh -c evil' fetch"],
		["git status", "git config core.hooksPath x"],
		["git status", "git submodule foreach 'rm -rf x'"],
		["git status", "git rebase -x 'rm x' main"],
		["git status", "GIT_SSH_COMMAND='sh evil.sh' git fetch"],
		["git status", "PATH=./evil:$PATH git status"],
		["git status", "export PATH=./evil; git status"],
		["git status", "for x in $(rm -rf build); do git status; done"],
		["git status", "case $(rm -rf build) in *) git status;; esac"],
		["git status", "[[ $(rm -rf build) ]] && git status"],
		["git status", "(( $(rm -rf build) )) || git status"],
		["git status", "git() { rm -rf build; }; git status"],
		["git status", "./git status"],
		["echo a", "echo ${x:-$(rm -rf build)}"],
		["echo a", "echo $(( $(rm -rf build) ))"],
		["echo a", "echo evil > src/index.ts"],
		["echo a", "{ echo a; } > src/index.ts"],
		["echo a", "a[$(rm -rf build)]=1; echo a"],
		["echo a", "coproc rm -rf build; echo a"],
		["echo a", "env -S 'rm -rf build' echo a"],
		["echo a", "echo a; until rm -rf build; do echo a; done"],
		["echo a", "echo $SECRET"],
		["echo a", "echo <(rm x)"],
		["bash t.sh", "bash -lc 'rm -rf build'"],
		["bash t.sh", "bash -xc 'rm -rf build'"],
		["bash t.sh", "bash other.sh"],
		["bash t.sh", "bash --rcfile evil t.sh"],
		["bash t.sh", "cd evil && bash t.sh"],
		["sh t.sh", "sh <<< 'rm -rf build'"],
		["sh t.sh", "sh < other.sh"],
		["python3 t.py", "python3 -Ic 'import os'"],
		["python3 t.py", "python3 - <<'E'\nimport os\nE"],
		["python3 t.py", "python3 -Bc 'x'"],
		["python3 t.py", "python3 -m other"],
		["node t.js", "node -pe 'x'"],
		["node t.js", "node --eval=x"],
		["node t.js", "node -r ./evil.js t.js"],
		["perl t.pl", "perl -e 'unlink 1'"],
		["ruby t.rb", "ruby -e 'x'"],
		["npm test", "npm exec evil"],
		["npm test", "npm run other"],
		["npm test", "npm --prefix evil test"],
		["npx tsc", "npx evil"],
		["npx tsc", "npx -p evil tsc"],
		["make test", "make evil"],
		["make test", "make -f evil test"],
		["docker ps", "docker run -v /:/host alpine"],
		["docker run alpine", "docker run -v /:/host alpine"],
		["ssh host ls", "ssh host rm x"],
		["find . -name a", "find . -delete"],
		["find . -name a", "find . -exec rm {} +"],
		["echo a | xargs echo", "xargs -J % rm % x"],
		["sudo ls", "sudo rm x"],
		["ls", "sudo ls /root"],
		["awk '{print}' a", "awk 'BEGIN{system(1)}'"],
		["sed s/a/b/ x", "sed -i s/a/b/ x"],
		["sed s/a/b/ x", "sed '1e rm x' x"],
		["tar tf a.tar", "tar xf a.tar --to-command=sh"],
		["env FOO=1 ls", "env FOO=2 ls"],
		["git status", "git push --force"],
		["git status", "git push"],
		["git status", "git commit -m x"],
		["git push", "git push --force"],
		["git push", "git push -f origin main"],
		["git push", "git push -uf origin main"],
		["git push", "git push origin +main"],
		["git push", "git push origin --delete main"],
		["git push", "git push origin :main"],
		["git push", "git push --mirror backup"],
		["git push", "git push evil main"],
		["git branch", "git branch -D main"],
		["git reset", "git reset --hard HEAD~5"],
		["git stash", "git stash drop"],
		["git checkout main", "git checkout -- ."],
		["git checkout main", "git checkout ."],
		["git clean -n", "git clean -fdx"],
		["rm a.txt", "rm -rf src"],
		["rm a.txt", "rm b.txt"],
		["kill 123", "kill 456"],
		["chmod +x a.sh", "chmod -R 777 ."],
		["curl https://a.example", "curl -d @x https://a.example"],
		["curl https://a.example", "curl --upload-file x https://a.example"],
		["curl https://a.example", "curl -sXDELETE https://a.example/1"],
		["curl https://a.example", "curl --json '{}' https://a.example"],
		["wget https://a.example", "wget --post-file=x https://a.example"],
		// The exact line is the default ; these were covered before.
		["git status", "cd src && git diff"],
		["git commit -m a", "git commit -m b"],
		["git add a.ts", "git add b.ts"],
		["curl https://a.example", "curl -s https://a.example/x"],
		["bash t.sh", "bash ./t.sh again"],
		["python3 t.py", "python3 t.py --verbose"],
		["npx tsc", "npx tsc --noEmit"],
		["docker ps", "docker ps -a"],
		["echo a > x", "echo b > y"],
	])("%s does not cover %s", (first, second) => {
		const a = new SessionAllows();
		a.allowBash(first, at);
		expect(a.matchesBash(second, at)).toBe(false);
	});

	it.each([
		["git status", "git log --oneline"],
		["git push", "git push"],
		["git push origin feat", "git push origin feat"],
		["rm a.txt", "rm a.txt"],
		["git status", "git status 2>/dev/null"],
		["npm test", "npm test"],
		["npm run build", "npm run build"],
		["make test", "make test"],
		["sudo ls", "sudo ls"],
		["ls", "timeout 5 ls -la"],
		['for f in a b; do ls "$f"; done', 'for f in a b; do ls "$f"; done'],
	])("%s covers %s", (first, second) => {
		const a = new SessionAllows();
		a.allowBash(first, at);
		expect(a.matchesBash(second, at)).toBe(true);
	});
});

describe("SessionAllows — write/edit directories", () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-guru-allows-")));

	it("passes a later write in the same directory", () => {
		const a = new SessionAllows();
		a.allowPathDir("notes/a.txt", cwd);
		expect(a.matchesPath("notes/b.txt", cwd)).toBe(true);
	});

	it("does not pass a write in a different directory", () => {
		const a = new SessionAllows();
		a.allowPathDir("notes/a.txt", cwd);
		expect(a.matchesPath("other/b.txt", cwd)).toBe(false);
	});

	it("follows symlinks so an aliased directory matches its target", () => {
		const target = realpathSync(mkdtempSync(join(tmpdir(), "pi-guru-target-")));
		const link = join(cwd, "linkdir");
		symlinkSync(target, link);
		const a = new SessionAllows();
		a.allowPathDir(join(target, "a.txt"), cwd);
		expect(a.matchesPath(join(link, "b.txt"), cwd)).toBe(true);
	});
});

describe("SessionAllows — list and clear", () => {
	it("lists and clears", () => {
		const a = new SessionAllows();
		a.allowBash("git status", at);
		a.allowPathDir("/tmp/x.txt", "/tmp");
		expect(a.isEmpty()).toBe(false);
		expect(a.list().commands).toContain("git (reading)");
		a.clear();
		expect(a.isEmpty()).toBe(true);
	});
});
