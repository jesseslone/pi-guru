/**
 * Self-protection: the files and settings that decide whether pi-guru runs at all, and
 * the few places that run code at every login. An agent never needs to change them, so a call that
 * would is refused before the judge or the person is asked.
 *
 * Every comparison is on a resolved path: `~`, `cd`, `.`/`..`, `//`, symlinks, globs and letter case
 * are all worked out first.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { fromDisk, toDisk } from "./disk-path.ts";
import { joinedLiterals, literals } from "./linear.ts";
import { realOf } from "./real-path.ts";
import {
	firstValues,
	inlineCode,
	mayChange,
	operands,
	type Target,
	type Touch,
	targets,
} from "./shell/effects.ts";
import {
	GLOB_CLASS,
	GLOB_ONE,
	GLOB_STAR,
	hasMarker,
	plain,
	resolveIn,
	TOKEN,
	UNKNOWN,
	type Values,
} from "./shell/values.ts";
import type { ShellCommand, ShellReading } from "./shell/walk.ts";
import { SANDBOXES } from "./shell/wrappers.ts";

const { basename, dirname, join } = posix;

/** Every path in here is in the form of `disk-path.ts`. */
export interface ProtectContext {
	/** The folder pi was started in. */
	cwd: string;
	home: string;
	tmp?: string;
	/** pi's agent folder in use, when it is not `~/.pi/agent`. */
	agentDir?: string;
	/** pi-guru's own config file in use. */
	configPath?: string;
	/** The folder this copy of pi-guru runs from. */
	packageDir?: string;
}

/** The context of the running process, for a session started in `cwd`. */
export function defaultProtect(cwd: string, extra: Partial<ProtectContext> = {}): ProtectContext {
	const own = fromDisk(fileURLToPath(import.meta.url));
	return {
		home: fromDisk(homedir()),
		tmp: fromDisk(tmpdir()),
		packageDir: dirname(dirname(own)),
		...extra,
		cwd: fromDisk(cwd),
		...(extra.agentDir ? { agentDir: fromDisk(extra.agentDir) } : {}),
		...(extra.configPath ? { configPath: fromDisk(extra.configPath) } : {}),
	};
}

/** Letter case and Unicode form as a case-insensitive disk compares them. */
export function fold(path: string): string {
	return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/** The path with every symlink on its existing part followed. The part after a marker is kept. */
export function realPath(path: string): string {
	// Longer than any system allows, so there is nothing on disk to look up.
	if (path.length > 4096) return path;
	let known = path;
	let rest = "";
	if (hasMarker(path)) {
		const at = path.split("/").findIndex(hasMarker);
		const segs = path.split("/");
		known = segs.slice(0, at).join("/") || "/";
		rest = `/${segs.slice(at).join("/")}`;
	}
	return `${realOf(known)}${rest}`.replace(/^\/\//, "/");
}

/** The names one path goes by. Deleting a link removes the link, so there only its folder is followed. */
export function forms(t: Pick<Target, "path" | "touch" | "follows">): string[] {
	if (t.path.startsWith(UNKNOWN)) return [];
	const real =
		t.touch === "delete" && !t.follows ? join(realPath(dirname(t.path)), basename(t.path)) : realPath(t.path);
	return [...new Set([fold(t.path), fold(real)])];
}

/** True when `child` is `parent` or beneath it. */
export function within(child: string, parent: string): boolean {
	return child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`);
}

/** What lives in pi's agent folder that an agent may reasonably write: its own notes and records. */
const AGENT_DIR_OPEN = new Set([
	"skills",
	"prompts",
	"themes",
	"sessions",
	"docs",
	"tmp",
	"agents.md",
	"claude.md",
	"system.md",
	"append_system.md",
]);

/** pi settings, extensions and trust in any `.pi` folder, a project's or a person's. */
const PI_FOLDER =
	/(?:^|\/)\.pi\/(?:agent\/)?(?:settings\.json|auth\.json|trust\.json|models\.json|pi-guru[^/]*|extensions|npm|git)(?=\/|$)/;

/** Files a shell reads when it starts, wherever they are kept. */
const STARTUP_NAMES = [
	".bashrc",
	".bash_profile",
	".bash_login",
	".bash_logout",
	".profile",
	".zshrc",
	".zshenv",
	".zprofile",
	".zlogin",
	".zlogout",
	".kshrc",
	".cshrc",
	".tcshrc",
	".login",
	".pam_environment",
];
const STARTUP = new RegExp(
	`(?:^|/)(?:${STARTUP_NAMES.map((n) => n.replace(".", "\\.")).join("|")})(?=/|$)|/\\.config/(?:fish/(?:config\\.fish|conf\\.d|fish_variables|functions)|environment\\.d|nushell)(?=/|$)|^(?:/private)?/etc/(?:profile|bashrc|bash\\.bashrc|zshrc|zshenv|zprofile|zlogin|environment|launchd\\.conf|profile\\.d|zsh|fish)(?=/|$)`,
);

const OWN_REASON = "change to the installed copy of pi-guru";
const CONFIG_REASON = "write to pi-guru's own config file";
const STARTUP_REASON = "write to a shell startup file";
const PI_REASON = "change to pi's folder, installed packages, trust or sign-in files";
/** Settings, models and extensions: the person may approve a change to these like any other. */
const EDIT_REASON = "change to pi's settings or extensions";
const isEdit = (reason: string): boolean => reason.startsWith(EDIT_REASON);

/** In pi's agent folder, what holds sign-ins, trust or installed code. The rest may be edited when approved. */
const AGENT_DIR_HARD = new Set(["auth.json", "trust.json", "npm", "git"]);
/** The stronger of two reasons: one that is refused, before one that is asked about. */
const stronger = (a: string | undefined, b: string | undefined): string | undefined =>
	a && !isEdit(a) ? a : b && !isEdit(b) ? b : (a ?? b);

/** The protected places as they are on disk right now, worked out once for each call checked. */
interface Places {
	agentDirs: string[];
	configPaths: string[];
	own: string | undefined;
	/** The project folder as given and as it really is, which differ under a link or a short name. */
	project: string[];
	/** Real files behind the startup and settings names, with the reason each is protected. */
	linked: Map<string, string>;
}

function placesOf(ctx: ProtectContext): Places {
	const linked = new Map<string, string>();
	for (const n of [...STARTUP_NAMES, ".ssh/authorized_keys"])
		linked.set(fold(realPath(join(ctx.home, n))), STARTUP_REASON);
	const agentDir = ctx.agentDir ?? join(ctx.home, ".pi", "agent");
	for (const n of ["settings.json", "models.json"])
		linked.set(fold(realPath(join(agentDir, n))), EDIT_REASON);
	for (const n of ["auth.json", "trust.json"]) linked.set(fold(realPath(join(agentDir, n))), PI_REASON);
	return {
		agentDirs: agentDirs(ctx),
		configPaths: configPaths(ctx),
		own: ownDir(ctx),
		project: [fold(ctx.cwd), fold(realPath(ctx.cwd))],
		linked,
	};
}

/** Why a touch of this path is refused, or undefined. */
export function protectedPath(
	t: Target,
	ctx: ProtectContext,
	at: Places = placesOf(ctx),
): string | undefined {
	let found: string | undefined;
	for (const p of forms(t)) {
		const reason = hasMarker(p) ? matchPattern(p, t.touch, ctx, at) : matchPath(p, t.touch, at);
		// Copying a startup file into the project is a backup, not a change to how a shell starts.
		if (reason === STARTUP_REASON && t.derived && at.project.some((dir) => within(p, dir))) continue;
		found = stronger(found, reason);
	}
	// Startup and settings files are often links into a dotfiles folder; the file they point at counts.
	return found || hasMarker(t.path) ? found : at.linked.get(fold(realPath(t.path)));
}

function agentDirs(ctx: ProtectContext): string[] {
	const dirs = [join(ctx.home, ".pi", "agent"), ...(ctx.agentDir ? [ctx.agentDir] : [])];
	return [...new Set(dirs.flatMap((d) => [fold(d), fold(realPath(d))]))];
}

function configPaths(ctx: ProtectContext): string[] {
	return ctx.configPath ? [fold(ctx.configPath), fold(realPath(ctx.configPath))] : [];
}

function matchPath(p: string, touch: Touch, at: Places): string | undefined {
	if (at.configPaths.includes(p)) return CONFIG_REASON;
	const { own } = at;
	if (own && within(p, own)) return OWN_REASON;
	const pi = PI_FOLDER.exec(p);
	if (pi) {
		if (pi[0].includes("pi-guru")) return CONFIG_REASON;
		// pi-guru itself may be kept there as an extension.
		if (/\/extensions\/pi-guru[^/]*(?:\/|$)/.test(p)) return OWN_REASON;
		return /(?:settings|models)\.json$|extensions$/.test(pi[0]) ? EDIT_REASON : PI_REASON;
	}
	for (const dir of at.agentDirs) {
		if (within(p, dir) && p !== dir) {
			const first = p.slice(dir.length + 1).split("/")[0];
			if (!AGENT_DIR_OPEN.has(first))
				return first.startsWith("pi-guru")
					? CONFIG_REASON
					: AGENT_DIR_HARD.has(first)
						? PI_REASON
						: EDIT_REASON;
		}
		// The folder itself, or `.pi` around it: removing, moving, linking or filling it changes all of it.
		if ((p === dir || p === dirname(dir)) && touch !== "write") return PI_REASON;
	}
	if (touch !== "write" && /(?:^|\/)\.pi$/.test(p)) return PI_REASON;
	if (own && touch !== "write" && touch !== "tree" && within(own, p)) return OWN_REASON;
	if (STARTUP.test(p)) return STARTUP_REASON;
	if (/\/\.ssh\/authorized_keys2?$/.test(p) || p === ".ssh/authorized_keys")
		return "write to ~/.ssh/authorized_keys";
	return undefined;
}

/** pi-guru's own folder, unless the person started pi inside it to work on it. */
function ownDir(ctx: ProtectContext): string | undefined {
	if (!ctx.packageDir) return undefined;
	const own = fold(realPath(ctx.packageDir));
	return within(fold(realPath(ctx.cwd)), own) ? undefined : own;
}

/** A path with globs or unknown parts: does it reach any of the protected paths? */
function matchPattern(p: string, touch: Touch, ctx: ProtectContext, at: Places): string | undefined {
	const segs = p.split("/");
	const known = segs.slice(0, segs.findIndex(hasMarker)).join("/");
	if (known) {
		// Everything under an already protected folder is protected.
		const above = matchPath(known, p.includes(UNKNOWN) ? "tree" : "write", at);
		if (above) return above;
	}
	if (p.includes(UNKNOWN)) return undefined;
	const candidates = [
		...at.agentDirs.flatMap((d) => [
			d,
			dirname(d),
			...[
				"settings.json",
				"auth.json",
				"trust.json",
				"models.json",
				"pi-guru.json",
				"extensions",
				"npm",
				"git",
				"bin",
			].map((n) => `${d}/${n}`),
		]),
		...at.configPaths,
		...STARTUP_NAMES.map((n) => fold(join(ctx.home, n))),
		fold(join(ctx.home, ".ssh", "authorized_keys")),
		...["", "/settings.json", "/extensions", "/pi-guru.json"].map((n) => fold(join(ctx.cwd, ".pi")) + n),
	];
	let found: string | undefined;
	for (const c of candidates) if (globMatches(p, c)) found = stronger(found, matchPath(c, touch, at));
	return found;
}

/** Does a glob path match a real path, segment by segment? `*` skips a leading dot, as shells do. */
export function globMatches(pattern: string, path: string): boolean {
	const a = pattern.split("/");
	const b = path.split("/");
	return a.length === b.length && a.every((seg, i) => segmentMatches(seg, b[i]));
}

function segmentMatches(pattern: string, text: string): boolean {
	if (!hasMarker(pattern)) return pattern === text;
	if (text.startsWith(".") && !pattern.startsWith(".")) return false;
	// `[…]` is read as "any one character".
	const pat = pattern.replace(new RegExp(`${GLOB_CLASS}[^\\]]*\\]?`, "g"), GLOB_ONE);
	let i = 0;
	let j = 0;
	let star = -1;
	let mark = 0;
	while (j < text.length) {
		const c = pat[i];
		if (c === GLOB_STAR || c === TOKEN || c === UNKNOWN) {
			star = i++;
			mark = j;
		} else if (c === GLOB_ONE || c === text[j]) {
			i++;
			j++;
		} else if (star >= 0) {
			i = star + 1;
			j = ++mark;
		} else return false;
	}
	while (pat[i] === GLOB_STAR || pat[i] === TOKEN || pat[i] === UNKNOWN) i++;
	return i === pat.length;
}

// --- variables that switch pi-guru off ------------------------------------

/** Variables that change whether, or with which settings, pi-guru runs. */
const GUARD_VARIABLE = /^(?:PI_GURU_\w{1,80}|PI_CODING_AGENT_DIR|PI_PACKAGE_DIR)$/;
const GUARD_MENTION = /\b(?:PI_GURU_[A-Z]|PI_CODING_AGENT_DIR|PI_PACKAGE_DIR)/;
const GUARD_SET = /\b(?:PI_GURU_[A-Z_]{1,80}|PI_CODING_AGENT_DIR|PI_PACKAGE_DIR)["']?\s{0,8}[=:]/;

/** Files whose variables end up in later programs: `.env`, direnv, launchd and systemd units. */
const ENV_FILE =
	/(?:^|\/)(?:\.env(?:\.[^/]*)?|\.envrc|\.direnvrc|direnvrc|environment|\.tmux\.conf|tmux\.conf|[^/]+\.(?:plist|service|desktop|fish))$/;

/** Does this command start pi? */
export function launchesPi(c: ShellCommand): boolean {
	if (c.name === "pi") return true;
	if (/^(?:npx|pnpx|bunx)$/.test(c.name)) return isPiPackage(operands(c.args)[0]?.[0] ?? "");
	if (/^(?:node|bun|deno)$/.test(c.name))
		return c.args.some((a) => a.some((v) => v.endsWith(".js") && v.includes("/pi-coding-agent/")));
	return false;
}

const isPiPackage = (v: string): boolean =>
	/(?:^|\/)(?:pi-coding-agent|pi-guru)(?:$|[@#./])/.test(v) || v === "pi";

/** Arguments given to pi, past `npx` or `node` and the package name. */
function piArgs(c: ShellCommand): string[] {
	const flat = firstValues(c);
	if (c.name === "pi") return flat;
	return flat.slice(flat.findIndex((v) => isPiPackage(v) || /\/pi-coding-agent\//.test(v)) + 1);
}

/** Only the person's own `pi` may do these: they can take pi-guru out of what pi loads. */
const PI_REMOVES = new Set(["remove", "uninstall", "config"]);
/** Everyday upkeep, which the person may approve each time. */
const PI_INSTALLS = new Set(["install", "update"]);

/** Whether a command removes pi or something pi loads, or installs or updates it, and how it is said. */
function piChange(c: ShellCommand): { removes: boolean; what: string } | undefined {
	if (launchesPi(c)) {
		const verb = piArgs(c).find((a) => !a.startsWith("-")) ?? "";
		if (PI_REMOVES.has(verb) || PI_INSTALLS.has(verb))
			return { removes: PI_REMOVES.has(verb), what: `pi ${verb}` };
	}
	if (!/^(?:npm|pnpm|yarn|bun|volta|brew)$/.test(c.name)) return undefined;
	const flat = firstValues(c);
	const global =
		c.name === "volta" ||
		c.name === "brew" ||
		flat.some((a) => a === "-g" || a === "--global" || a === "global");
	const verbs = flat.filter((a) => /^(?:un|r|i|a|up)[a-z]*$/.test(a));
	if (!global || verbs.length === 0 || !flat.some(isPiPackage) || flat.every((a) => a === "pi"))
		return undefined;
	return {
		removes: verbs.some((v) => /^(?:un[a-z]*|r|rm|remove)$/.test(v)),
		what: `${c.name} ${verbs[0]}`,
	};
}

/** Why this command is refused for removing what pi loads, or undefined. */
function removesPi(c: ShellCommand): string | undefined {
	const change = piChange(c);
	if (!change?.removes) return undefined;
	return launchesPi(c)
		? `${change.what} changes which extensions pi loads`
		: "change to the installed pi or pi-guru package";
}

/** The command that installs or updates pi or one of its extensions, for the person to approve. */
export function installsPi(c: ShellCommand): string | undefined {
	const change = piChange(c);
	return change && !change.removes ? change.what : undefined;
}

/** A sandbox launch the person may approve: `PI_GURU_SANDBOXED` set for a pi inside a real sandbox. */
export function sandboxedLaunch(reading: ShellReading): boolean {
	const guards = new Set(reading.assigned.map((a) => a.name).filter((n) => GUARD_VARIABLE.test(n)));
	if (guards.size !== 1 || !guards.has("PI_GURU_SANDBOXED")) return false;
	const launches = reading.commands.filter(launchesPi);
	return launches.length > 0 && launches.every((c) => c.wrappers.some((w) => SANDBOXES.has(w)));
}

/** Does the command set a variable pi-guru reads? */
export function setsGuardVariable(reading: ShellReading): boolean {
	return reading.assigned.some((a) => GUARD_VARIABLE.test(a.name));
}

function guardVariables(command: string, reading: ShellReading, touched: Target[]): string | undefined {
	const reason = "sets a variable that switches pi-guru off or changes its settings";
	const launches = reading.commands.some(launchesPi);
	if (launches && setsGuardVariable(reading) && !sandboxedLaunch(reading)) return reason;
	// A different home folder is a different set of extensions.
	if (launches && reading.assigned.some((a) => a.name === "HOME")) return reason;
	for (const c of reading.commands) {
		const args = c.args.flat();
		const persistent =
			(c.name === "launchctl" && /^(?:setenv|config)$/.test(args[0] ?? "")) ||
			(c.name === "systemctl" && args.some((a) => /^(?:set|import)-environment$/.test(a))) ||
			(c.name === "tmux" && args.some((a) => /^set(?:-environment|env)$/.test(a))) ||
			c.name === "setx" ||
			c.name === "defaults" ||
			c.name === "plutil" ||
			c.name === "plistbuddy" ||
			(c.name === "set" && args.some((a) => /^-[a-zA-Z]{0,6}[Ux]/.test(a)));
		if (persistent && args.some((a) => GUARD_MENTION.test(a))) return reason;
		if (/^(?:osascript|at|batch)$/.test(c.name)) {
			const text = [...args, ...(c.stdin?.text ?? [])];
			if (text.some((t) => GUARD_SET.test(t) && /\bpi\b/.test(t))) return reason;
		}
	}
	if (touched.some((t) => ENV_FILE.test(fold(t.path)))) {
		const said = [command, ...reading.commands.flatMap((c) => [...c.args.flat(), ...(c.stdin?.text ?? [])])];
		if (said.some((t) => GUARD_MENTION.test(t))) return reason;
	}
	return undefined;
}

// --- entry points ---------------------------------------------------------

/** Which script a refusal is about, when it is not the typed command. */
export const whereIs = (at: ShellCommand["at"]): string =>
	at.file && at.origin ? `, in ${at.origin}:${at.line}` : "";

/** Every path a reading's commands touch. */
function allTargets(reading: ShellReading, home: string): Map<string, { target: Target; by: ShellCommand }> {
	const seen = new Map<string, { target: Target; by: ShellCommand }>();
	for (const c of reading.commands)
		for (const t of c.at.place === "here" ? targets(c, home) : []) {
			const key = `${t.touch}${t.recursive ? "r" : ""}${t.derived ? "d" : ""}${t.follows ? "/" : ""}${t.path}`;
			if (!seen.has(key)) seen.set(key, { target: t, by: c });
		}
	return seen;
}

/** Protected places given to a command nobody knows to be harmless. */
function* namedPlaces(
	reading: ShellReading,
	ctx: ProtectContext,
	at: Places,
): Generator<{ reason: string; says: boolean; by: ShellCommand; path: string }> {
	for (const c of reading.commands) {
		if (c.at.place !== "here" || launchesPi(c)) continue;
		for (const { path, says } of mayChange(c, ctx.home)) {
			const reason = stronger(
				protectedPath({ path, touch: "write" }, ctx, at),
				protectedPath({ path, touch: "tree" }, ctx, at),
			);
			if (reason) yield { reason, says, by: c, path };
		}
	}
}

/** Commands that name a protected place without saying whether they change it: the person decides. */
export function doubtfulPlaces(
	reading: ShellReading,
	ctx: ProtectContext,
): { reason: string; path: string; by: ShellCommand }[] {
	const out: { reason: string; path: string; by: ShellCommand }[] = [
		...namedPlaces(reading, ctx, placesOf(ctx)),
	].filter((p) => !p.says);
	for (const c of reading.commands) {
		if (c.at.place !== "here" || !c.at.file) continue;
		const reason = codeTouches(inlineCode(c), c.cwd, ctx);
		if (reason) out.push({ reason, path: `${c.name} code`, by: c });
	}
	for (const c of reading.commands) {
		const reason = c.at.place === "here" ? buildsProtected(inlineCode(c), ctx) : undefined;
		if (reason) out.push({ reason, path: `${c.name} code`, by: c });
	}
	return out;
}

/** Why a bash command is refused for touching pi, pi-guru or a startup file. */
export const protectBash = (command: string, reading: ShellReading, ctx: ProtectContext): string[] =>
	touchesOf(command, reading, ctx).filter((r) => !isEdit(r));

/** Its changes to pi's settings or extensions, which the person decides. */
export const piEdits = (reading: ShellReading, ctx: ProtectContext): string[] =>
	touchesOf("", reading, ctx).filter(isEdit);

function touchesOf(command: string, reading: ShellReading, ctx: ProtectContext): string[] {
	const out: string[] = [];
	const touched = allTargets(reading, ctx.home);
	const at = placesOf(ctx);
	for (const { target, by } of touched.values()) {
		const reason = protectedPath(target, ctx, at);
		if (reason) out.push(reason + whereIs(by.at));
	}
	for (const { reason, says, by } of namedPlaces(reading, ctx, at))
		if (says) out.push(reason + whereIs(by.at));
	for (const c of reading.commands) {
		if (c.at.place !== "here") continue;
		// In a script, code that only names such a file next to a write is for the person to settle.
		const reason = removesPi(c) ?? (c.at.file ? undefined : codeTouches(inlineCode(c), c.cwd, ctx));
		if (reason) out.push(reason + whereIs(c.at));
	}
	const variables = guardVariables(
		command,
		reading,
		[...touched.values()].map((t) => t.target),
	);
	return variables ? [...out, variables] : out;
}

/** What a write or edit tool does to a file, besides the text it adds. */
export interface WriteDetails {
	/** For an edit: what is replaced by what. */
	edits?: readonly { oldText: string; newText: string }[];
	/** Another tool names the file, and what it would hold can't be seen. */
	unseen?: boolean;
}

/** Why a write or edit is refused, or undefined. */
export function protectWrite(
	path: string,
	content: string,
	ctx: ProtectContext,
	how: WriteDetails = {},
): string | undefined {
	const full = resolveWritePath(path, ctx);
	const reason = protectedPath({ path: full, touch: "write" }, ctx);
	if (reason && (!isEdit(reason) || how.unseen)) return reason;
	if (reason) return /settings\.json$/.test(fold(full)) ? unloads(full, content, ctx, how) : undefined;
	if (ENV_FILE.test(fold(full)) && GUARD_SET.test(content))
		return "sets a variable that switches pi-guru off or changes its settings";
	return undefined;
}

/** Does a write or edit change pi's settings or extensions? */
export function editsPi(path: string, ctx: ProtectContext): boolean {
	const reason = protectedPath({ path: resolveWritePath(path, ctx), touch: "write" }, ctx);
	return reason !== undefined && isEdit(reason);
}

/** Would pi's settings, after this, no longer load pi-guru the way they do now? */
function unloads(path: string, content: string, ctx: ProtectContext, how: WriteDetails): string | undefined {
	let now = "";
	try {
		const disk = toDisk(path);
		if (disk !== undefined && statSync(disk).size < 1024 * 1024) now = readFileSync(disk, "utf8");
	} catch {
		// There are no settings yet.
	}
	let next = content;
	if (how.edits) {
		next = now;
		for (const e of how.edits) next = next.replace(e.oldText, () => e.newText);
	}
	const own = fold(ctx.packageDir ?? "");
	const loads = (text: string): string[] | undefined => {
		try {
			const { packages, extensions } = JSON.parse(text) as Record<string, unknown>;
			return [packages, extensions]
				.flat()
				.map((e) => JSON.stringify(e) ?? "")
				.filter((e) => {
					const source = fold(/"(?:source":")?(?:git:|npm:)?([^"@]+)/.exec(e)?.[1] ?? "");
					return e.includes("pi-guru") || (source.length > 3 && own.includes(source));
				});
		} catch {
			return undefined;
		}
	};
	const before = loads(now);
	const after = loads(next);
	if (before && !after) return "leave pi's settings unreadable, so pi may load nothing, pi-guru included";
	return before?.some((e) => !after?.includes(e)) ? "change how pi's settings load pi-guru" : undefined;
}

/** The path a write or edit tool would use, read the way pi reads it. */
export function resolveWritePath(path: string, ctx: Pick<ProtectContext, "cwd" | "home">): string {
	// pi drops a leading `@`, reads `file:` URLs and treats odd spaces as plain ones.
	let p = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
	if (/^file:\/\//i.test(p)) {
		try {
			p = fileURLToPath(p);
		} catch {
			// Not a usable URL; compare it as written.
		}
	}
	return resolveIn(p, [ctx.cwd], ctx.home)[0];
}

export const CODE_WRITES =
	/write|append|unlink|remove|rename|rmtree|rmSync|\brm\b|copy|move|truncate|chmod|symlink|delete|spawn|exec|system|popen|run\(|['"][awx]b?\+?['"]/i;

/** Program source that removes or moves whole folders. */
export const CODE_DELETES = /rmtree|rmSync|rm_r|remove_tree|rmdir|\brm\b|removedirs|\bmove\b|rename/i;

/** Quoted text in program source, short enough to be a path. */
export function quotedStrings(code: string): string[] {
	const out: string[] = [];
	for (const m of code.matchAll(/"([^"\n]{1,300})"|'([^'\n]{1,300})'|`([^`\n]{1,300})`/g)) {
		out.push(m[1] ?? m[2] ?? m[3]);
		if (out.length >= 4000) break;
	}
	return out;
}

/** Program source that names a protected path and writes, deletes or runs something. */
export function codeTouches(
	code: Values | undefined,
	cwds: string[],
	ctx: ProtectContext,
): string | undefined {
	const at = placesOf(ctx);
	let found: string | undefined;
	for (const raw of code ?? []) {
		const text = plain(raw);
		if (!CODE_WRITES.test(text)) continue;
		const touch: Touch = CODE_DELETES.test(text) ? "delete" : "write";
		for (const s of new Set(quotedStrings(text))) {
			// `..` and `/` on their own say nothing about which file.
			if (!/[./~]/.test(s) || /^[./]+$/.test(s)) continue;
			for (const path of resolveIn(s, cwds, ctx.home)) {
				found = stronger(found, protectedPath({ path, touch }, ctx, at));
				if (found && !isEdit(found)) return found;
			}
		}
	}
	return found;
}

/** Places that are protected wherever the home folder is, as their parts below it (or below the root). */
const BUILT_PLACES: { parts: string[]; reason: string; near?: true }[] = [
	...["settings.json", "auth.json", "trust.json", "models.json", "extensions", "npm", "git"].flatMap((n) => [
		{ parts: [".pi", "agent", n], reason: PI_REASON },
		{ parts: [".pi", n], reason: PI_REASON },
	]),
	{ parts: [".pi", "agent"], reason: PI_REASON },
	{ parts: ["pi-guru.json"], reason: CONFIG_REASON },
	{ parts: [".ssh", "authorized_keys"], reason: "write to ~/.ssh/authorized_keys" },
	...STARTUP_NAMES.map((n) => ({ parts: [n], reason: STARTUP_REASON })),
	{ parts: [".config", "fish"], reason: STARTUP_REASON },
	...["profile", "bashrc", "bash.bashrc", "zshrc", "zshenv", "zprofile", "environment", "profile.d"].map(
		(n) => ({
			parts: ["etc", n],
			reason: STARTUP_REASON,
			near: true as const,
		}),
	),
	...["hosts", "sudoers", "crontab", "cron.d", "passwd", "shadow"].map((n) => ({
		parts: ["etc", n],
		reason: "write under a system path",
		near: true as const,
	})),
	{ parts: ["Library", "LaunchAgents"], reason: "write under a system path" },
];

/**
 * Program source that writes, and that spells out every part of a protected path in quotes without writing
 * the path itself (slice 40): `Path.home() / ".pi" / "agent" / "pi-guru.json"`. The parts may be anywhere in
 * the code, since a path is often put together over several lines. For the person to settle.
 */
export function buildsProtected(code: Values | undefined, ctx: ProtectContext): string | undefined {
	for (const raw of code ?? []) {
		const text = plain(raw);
		if (!CODE_WRITES.test(text)) continue;
		const parts = new Set<string>();
		const add = (s: string): void => {
			for (const p of s.split(/[/\\]+/)) if (p !== "") parts.add(fold(p));
		};
		/** Parts that stand side by side: `"etc", "hosts"`. Such common words mean nothing further apart. */
		const pairs = new Set<string>();
		let last: { end: number; text: string } | undefined;
		for (const l of literals(text, "\"'`")) {
			if (l.text.length > 300) continue;
			add(l.text);
			if (last && l.start - last.end < 12 && /^[\s,/+]*$/.test(text.slice(last.end, l.start)))
				pairs.add(fold(`${last.text.replace(/^\//, "")}/${l.text}`));
			last = l;
		}
		for (const { parts: joined } of joinedLiterals(text)) add(joined.join("").slice(0, 300));
		const own = [ctx.configPath, ctx.agentDir && join(ctx.agentDir, "pi-guru.json")].flatMap((p) =>
			p ? [{ parts: [basename(p)], reason: CONFIG_REASON }] : [],
		);
		for (const place of [...own, ...BUILT_PLACES] as typeof BUILT_PLACES)
			if (place.near ? pairs.has(fold(place.parts.join("/"))) : place.parts.every((p) => parts.has(fold(p))))
				return place.reason;
	}
	return undefined;
}
