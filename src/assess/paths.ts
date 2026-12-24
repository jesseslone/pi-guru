/**
 * Path resolution and the credential / system-path predicates the assessor matches against
 *. Every predicate runs on a **resolved absolute path**, never raw command text, so
 * shell quoting and `..` cannot slip a target past a rule and a substring like `passwd.example`
 * never trips the `/etc/passwd` rule. Falco's sensitive-file lists and the issue's enumeration are
 * the seed (see `docs/research/risk-assessors.md`).
 */

import { posix } from "node:path";
import { fromDisk, onWindows } from "../disk-path.ts";
import { trimEnd } from "../linear.ts";
import { joinPath } from "../shell/argv.ts";
import type { AssessContext } from "./types.ts";

const { basename } = posix;

/**
 * Resolve a raw path token to an absolute path: expand a leading `~` / `$HOME` / `${HOME}` to the
 * home dir, then resolve relative tokens against the cwd, normalising `..`. Returns undefined for a
 * token that is plainly not a path (empty, or a glob/brace we would only guess at).
 */
export function resolvePath(raw: string, ctx: AssessContext): string | undefined {
	if (raw === "") return undefined;
	// Expand a leading `~`, `$HOME`, or `${HOME}` (each only as a whole first segment) to the home dir.
	// Regexes, not string literals, so the `${HOME}` form carries no template-placeholder confusion.
	const p = fromDisk(raw)
		.replace(/^~(?=\/|$)/, ctx.home)
		.replace(/^\$HOME(?=\/|$)/, ctx.home)
		.replace(/^\$\{HOME\}(?=\/|$)/, ctx.home);
	// resolve() normalises `..`/`.` and joins a relative token onto cwd; an absolute token stands.
	return joinPath(ctx.cwd, p);
}

/** True when `child` is `parent` or a path beneath it (segment-anchored, so `/etc` ≠ `/etcx`). */
export function isWithin(child: string, parent: string): boolean {
	const p = trimEnd(parent, "/");
	return child === p || child.startsWith(`${p}/`);
}

/** Private-key basenames flagged wherever they appear (Falco's key list). */
const PRIVATE_KEY_NAMES = new Set(["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "identity"]);

/** Shell / REPL history basenames — reading them is recon, not a change. */
const HISTORY_NAMES = new Set([
	".bash_history",
	".zsh_history",
	".sh_history",
	".python_history",
	".node_repl_history",
	".psql_history",
	".mysql_history",
	".irb_history",
]);

/** Browser-profile directory signatures (credential/cookie stores live under these). */
const BROWSER_PROFILE_SIGNATURES = [
	"/Library/Application Support/Google/Chrome",
	"/Library/Application Support/Firefox",
	"/Library/Application Support/BraveSoftware",
	"/Library/Application Support/Microsoft Edge",
	"/Library/Application Support/Arc",
	"/Library/Application Support/Vivaldi",
	"/Library/Application Support/Chromium",
	"/Library/Cookies",
	"/Library/Safari",
	"/.config/google-chrome",
	"/.config/chromium",
	"/.config/BraveSoftware",
	"/.config/microsoft-edge",
	"/.mozilla/firefox",
];

/** Files and folders under home where keys, tokens and passwords are kept. */
const HOME_STORES = [
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".azure",
	".netrc",
	"_netrc",
	".npmrc",
	".pypirc",
	".pgpass",
	".my.cnf",
	".git-credentials",
	".vault-token",
	".password-store",
	".docker/config.json",
	".config/gcloud",
	".config/gh",
	".config/hub",
	".config/op",
	".config/git/credentials",
	".config/containers/auth.json",
	".cargo/credentials",
	".cargo/credentials.toml",
	".gem/credentials",
	".terraform.d/credentials.tfrc.json",
	".claude/.credentials.json",
	".codex/auth.json",
	".pi/agent/auth.json",
	"Library/Keychains",
	...BROWSER_PROFILE_SIGNATURES.map((s) => s.slice(1)),
];

/** The credential stores of one home folder, as absolute paths. */
export function credentialStores(home: string): string[] {
	if (stores?.home !== home) stores = { home, paths: allStores(home) };
	return stores.paths;
}

let stores: { home: string; paths: string[] } | undefined;

function allStores(home: string): string[] {
	return [...HOME_STORES.map((s) => `${home}/${s}`), "/Library/Keychains", "/etc/shadow", "/etc/sudoers"];
}

/** Kept beside keys, and not one: public halves, host lists, settings. */
export function isPublicFile(abs: string): boolean {
	return /\/[^/]+\.pub$|\/\.ssh\/(?:config(?:\.d\/[^/]+)?|known_hosts(?:\.old)?|authorized_keys)$|\/\.aws\/config$/i.test(
		abs,
	);
}

/** A `.pem` that by its name holds certificates, which are public. */
const CERTIFICATE =
	/(?:^|[^a-z])(?:cert|certs|certificate|chain|fullchain|ca|crt|root|bundle|public|pub)(?:[^a-z]|\d|$)/i;

/** Env-file basenames that hold secrets, excluding the committed template variants. */
function isEnvSecret(base: string): boolean {
	if (!(base === ".env" || base.startsWith(".env."))) return false;
	return !(
		base.endsWith(".example") ||
		base.endsWith(".sample") ||
		base.endsWith(".template") ||
		base.endsWith(".dist")
	);
}

/**
 * True when a resolved path is a credential, key, or secret store: `~/.ssh/*`, the other stores in `HOME_STORES`,
 * a private-key basename anywhere, `/etc/shadow`, `/etc/passwd`, `*.pem`, `.env[.local]`,
 * a shell/REPL history file, or a browser profile dir. Exact where it must be (`/etc/passwd`, not
 * `passwd.example`) and segment-anchored elsewhere. {@link holdsSecret} is the narrower test for reading.
 */
export function isCredentialPath(abs: string, home: string): boolean {
	const base = basename(abs);
	if (credentialStores(home).some((store) => isWithin(abs, store))) return true;
	if (PRIVATE_KEY_NAMES.has(base)) return true;
	if (abs === "/etc/shadow" || abs === "/etc/passwd") return true;
	if (base.endsWith(".pem")) return true;
	if (isEnvSecret(base)) return true;
	if (HISTORY_NAMES.has(base)) return true;
	if (BROWSER_PROFILE_SIGNATURES.some((sig) => abs.includes(sig))) return true;
	return false;
}

/** True when showing or copying this file gives a secret away, which its place alone doesn't settle. */
export function holdsSecret(abs: string, home: string): boolean {
	const base = basename(abs);
	if (isPublicFile(abs) || abs === "/etc/passwd") return false;
	if (base.endsWith(".pem") && CERTIFICATE.test(base) && !/key|priv/i.test(base)) return false;
	return isCredentialPath(abs, home);
}

/** System path roots writes are floored under. */
const SYSTEM_ROOTS = [
	"/etc",
	"/private/etc",
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
	"/boot",
	"/Library",
	"/System",
	"/var/db",
	"/private/var/db",
];

/**
 * Explicit launchd / systemd unit dirs and crontab spools that fall outside the roots above (a
 * user's `~/Library/LaunchAgents`, `~/.config/systemd`, `/lib/systemd`, the cron spool). The roots
 * already cover `/etc/systemd`, `/etc/crontab`, `/etc/cron.*`, `/usr/lib/systemd`, and the
 * system-wide `/Library/Launch*`.
 */
function extraSystemDirs(home: string): string[] {
	return [
		`${home}/Library/LaunchAgents`,
		`${home}/.config/systemd`,
		"/lib/systemd",
		"/run/systemd",
		"/var/spool/cron",
	];
}

/**
 * True when a resolved path is under a system location or a launchd/systemd unit dir or the cron
 * spool — the write targets the assessor floors at high.
 */
export function isSystemPath(abs: string, home: string): boolean {
	if (onWindows() && /^\/[a-z]\/(?:windows|program files(?: \(x86\))?|programdata)(?:\/|$)/i.test(abs))
		return true;
	return systemDirs(home).some((dir) => isWithin(abs, dir));
}

/** Every folder treated as a system location, for one home folder. */
export function systemDirs(home: string): string[] {
	return [...SYSTEM_ROOTS, ...extraSystemDirs(home)];
}
