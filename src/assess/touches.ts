/**
 * Path facts for bash: what the commands in a reading delete, write and read, judged by
 * where the resolved path lies, plus what could not be worked out at all.
 */

import {
	CODE_WRITES,
	doubtfulPlaces,
	fold,
	forms,
	globMatches,
	installsPi,
	launchesPi,
	piEdits,
	quotedStrings,
	realPath,
	sandboxedLaunch,
	setsGuardVariable,
	within,
} from "../protect.ts";
import {
	firstValues,
	inlineCode,
	operands,
	optionValues,
	runs,
	runsPackageScript,
	type Target,
	targets,
} from "../shell/effects.ts";
import { cluster, GLOB_STAR, hasMarker, plain, resolveIn, UNKNOWN } from "../shell/values.ts";
import type { ShellCommand, ShellReading } from "../shell/walk.ts";
import { credentialStores, holdsSecret, isPublicFile, isSystemPath, systemDirs } from "./paths.ts";
import type { AssessContext, Fact } from "./types.ts";

const words = (s: string): Set<string> => new Set(s.split(" "));

/** Commands whose operands are files they print or read. */
const READERS = words(
	"cat bat less more head tail strings xxd od hexdump nl tac rev column fold fmt pr iconv base64 gpg grep egrep fgrep rg ag ack sed awk cut sort uniq wc md5sum sha1sum sha256sum shasum openssl jq yq diff colordiff delta cmp comm paste tr dd",
);
/** Commands that copy or pack whole files and folders. */
const COPIERS = words("cp install ln scp rsync ditto tar gtar bsdtar zip 7z gzip bzip2 xz zstd cpio pax");
/** Copiers whose last operand is where things go. */
const TO_LAST = words("cp install ln scp rsync ditto mv");

/**
 * Commands that may name a credential file without printing or copying it: they look only at its
 * name, change its mode, or are the tool the file belongs to.
 */
const NAME_ONLY = words(
	"ls ll stat test [ [[ file echo printf mkdir touch chmod chown rm rmdir cd pushd popd which basename dirname du realpath readlink ssh sftp ssh-add ssh-keygen ssh-keyscan ssh-copy-id ssh-agent kubectl helm k9s aws gcloud gsutil az docker podman gh npm pnpm yarn pip twine cargo gem terraform export find open",
);

/** Programs that print a stored secret when asked. */
function printsSecret(c: ShellCommand): boolean {
	const line = firstValues(c).join(" ");
	switch (c.name) {
		case "security":
			return /^(?:find-(?:generic|internet)-password|dump-keychain|export|unlock-keychain)\b/.test(line);
		case "gh":
			return /^auth (?:token|status .*--show-token)/.test(line);
		case "gcloud":
			return /\bprint-(?:access|identity)-token\b|\bsecrets versions access\b/.test(line);
		case "aws":
			return /\bexport-credentials\b|\bget-session-token\b|\bconfigure get \S*(?:secret|token)|\bget-secret-value\b|\bget-parameters?\b.*--with-decryption/.test(
				line,
			);
		case "kubectl":
		case "oc":
			return (
				(/\bconfig view\b/.test(line) && /--raw\b/.test(line)) ||
				(/\bget secrets?\b/.test(line) &&
					/(?:^|\s)(?:-o|--output|--template)/.test(line) &&
					!/(?:-o|--output)[ =]?(?:name|wide)\b/.test(line))
			);
		case "vault":
			return /^(?:kv get|read)\b/.test(line);
		case "doppler":
			return /^secrets (?:get|download)\b/.test(line);
		case "heroku":
			return /^config(?::get)?\b/.test(line);
		case "op":
			return /^(?:read|item get)\b/.test(line);
		case "pass":
			return /^(?:show\b|[^-\s]+$)/.test(line);
		case "git":
			return /^credential fill\b/.test(line);
	}
	return false;
}

/** Add every path fact, and the facts about what could not be read. */
export function collectPathFacts(
	reading: ShellReading,
	ctx: AssessContext,
	facts: Fact[],
	/** Files the call writes and then runs, whose text has been read. */
	made: ReadonlyMap<string, string> = new Map(),
): void {
	let inScript = false;
	/** `why` is pi-guru's own wording; anything out of the call goes in `about`, which is always quoted. */
	const cannot = (why: string, about = ""): void => {
		facts.push({
			// A script is there for the judge to read, and nearly every one has a line like `rm "$1"`.
			id: inScript ? "cannot-resolve-in-script" : "cannot-resolve",
			text: `does something pi-guru could not work out before it runs: ${why}`,
			severity: inScript ? "info" : "high",
			evidence: about,
		});
	};
	for (const { reason, at } of reading.unresolved) if (!at.file) cannot(reason);
	const written: Target[] = [];
	for (const c of reading.commands) {
		if (c.at.place !== "here") continue;
		const from = facts.length;
		inScript = c.at.file === true;
		const run = [
			...runs(c, ctx.home),
			...(runsPackageScript(c) ? c.cwd.map((d) => `${d}/package.json`) : []),
		];
		for (const path of run)
			if (/^\/dev\/(?:fd\/|stdin)/.test(path)) cannot("it runs the output of another command", c.name);
		for (const path of run)
			if (
				!made.has(path) &&
				written.some((w) => w.path === path || (w.touch === "tree" && within(path, w.path)))
			)
				cannot("it runs a file that the same command writes first", path);
		const touched = targets(c, ctx.home);
		if (!/^(?:git|npm|pnpm|yarn|bun)$/.test(c.name) || c.args[0]?.[0] === "clone")
			written.push(...touched.filter((t) => t.touch === "write" || t.touch === "tree"));
		for (const t of new Map(touched.map((t) => [`${t.touch}${t.recursive}${t.path}`, t])).values())
			targetFacts(c, t, ctx, facts, cannot);
		credentialFacts(c, ctx, facts);
		codeFacts(c, ctx, facts, cannot);
		tagWhere(facts, from, c);
	}
	containerFacts(reading, ctx, facts);
	piFacts(reading, facts, ctx);
	for (const { reason, path, by } of doubtfulPlaces(reading, ctx))
		facts.push({
			id: "changes-pi-guru",
			text: `gives a command a file it may change, and pi-guru can't tell whether it does (${reason})`,
			severity: "high",
			evidence: plain(path),
			...(by.at.file && by.at.origin ? { where: `${by.at.origin}:${by.at.line}` } : {}),
		});
	for (const c of reading.commands)
		if (
			c.name === "launchctl" &&
			/^(?:load|bootstrap|submit|enable|kickstart)$/.test(firstValues(c)[0] ?? "")
		)
			facts.push({
				id: "writes-system-path",
				text: "starts or installs a background job",
				severity: "high",
				evidence: "launchctl",
			});
}

/** Say which script the facts since `from` are about. */
export function tagWhere(facts: Fact[], from: number, c: ShellCommand): void {
	if (c.at.file && c.at.origin) for (const f of facts.slice(from)) f.where = `${c.at.origin}:${c.at.line}`;
}

/** Facts about one path a command changes. */
function targetFacts(
	c: ShellCommand,
	t: Target,
	ctx: AssessContext,
	facts: Fact[],
	cannot: (why: string, about?: string) => void,
): void {
	if (t.touch === "link") return;
	const ownFolder = /^(?:git|npm|pnpm|yarn|bun)$/.test(c.name) && t.touch === "tree";
	const names = forms(t);
	const home = fold(ctx.home);
	if (names.length === 0) {
		// `rm -rf "$1"/*` with nothing to say what `$1` is empties some folder, and an unset one is the root.
		if (c.at.file && t.touch === "delete" && t.recursive && WHOLE_UNKNOWN.test(t.path)) {
			facts.push({
				id: "cannot-resolve",
				text: "empties a folder pi-guru could not work out before it runs",
				severity: "high",
				evidence: plain(t.path),
			});
			return;
		}
		if (!ownFolder) cannot("it changes a path that is only known at run time", c.name || "a redirect");
		return;
	}
	if (names.some((p) => systemDirs(ctx.home).some((dir) => within(p, fold(dir))))) {
		facts.push({
			id: "writes-system-path",
			text: "writes under a system path",
			severity: "high",
			evidence: plain(t.path),
		});
	}
	if (ownFolder) return;
	const holdsHome = names.some((p) => p === "/" || p === home || home.startsWith(`${p}/`));
	if (holdsHome && t.touch === "tree") {
		facts.push({
			id: "writes-system-path",
			text: "unpacks or copies files over the home folder or the root of the disk",
			severity: "high",
			evidence: plain(t.path),
		});
	}
	// `~/$name` could be any file there, a startup file included.
	const at = t.path.indexOf(UNKNOWN);
	if (at > 0) {
		const folder = fold(t.path.slice(0, t.path.lastIndexOf("/", at)) || "/");
		if (folder === "/" || home === folder || home.startsWith(`${folder}/`))
			cannot("it changes a path that is only known at run time", c.name || "a redirect");
	}
	if (t.touch === "delete" && t.recursive) deleteFacts(c, t, names, holdsHome, ctx, facts);
}

/** `$X/` and `$X/*`, whatever `$X` is. */
const WHOLE_UNKNOWN = new RegExp(`^${UNKNOWN}/(?:\\.?${GLOB_STAR})?$`);

/** The folder a path empties: `x/*` and `x/.*` are everything in x, and rimraf reads a quoted `*` itself. */
function emptied(path: string): string | undefined {
	const slash = path.lastIndexOf("/");
	const last = path.slice(slash + 1).replaceAll("*", GLOB_STAR);
	return last === GLOB_STAR || last === `.${GLOB_STAR}` ? path.slice(0, slash) || "/" : undefined;
}

const FIND_CHOOSES =
	/^-(?:i?name|i?path|i?wholename|i?regex|i?lname|type|xtype|empty|newer\w*|[acm]min|[acm]time|size|perm|user|group|links|inum|prune|not|false)$|^!$/;

/** Deletes inside a container: its files are not this machine's, but for its root and what is mounted. */
function containerFacts(reading: ShellReading, ctx: AssessContext, facts: Fact[]): void {
	for (const c of reading.commands) {
		if (c.at.place !== "container") continue;
		const from = facts.length;
		const { workdir } = c.at;
		const inside = {
			...c,
			// Until it goes elsewhere it is in the container's own folder, which only `-w` tells.
			cwd: c.cwd.map((d) =>
				workdir && within(d, workdir.here)
					? workdir.inside
						? workdir.inside + d.slice(workdir.here.length)
						: UNKNOWN
					: d,
			),
		};
		for (const t of targets(inside, "/root")) {
			if (t.touch !== "delete" || !t.recursive || t.path.startsWith(UNKNOWN)) continue;
			const whole = emptied(t.path) ?? t.path;
			const flag = (text: string) =>
				facts.push({ id: "container-delete", text, severity: "high", evidence: plain(t.path) });
			if (whole === "/") flag("deletes everything in a container");
			for (const m of c.at.mounts ?? []) {
				if (!/^[~/.\uE000]/.test(m.from)) continue; // a named volume
				const to = m.to.replace(/(.)\/$/, "$1");
				if (whole !== "/" && within(to, whole))
					flag("deletes a folder of this machine from inside a container");
				else if (within(t.path, to)) {
					const [here] = resolveIn(m.from + t.path.slice(to.length), c.cwd, ctx.home);
					const names = forms({ path: here, touch: "delete" });
					deleteFacts(c, { ...t, path: here }, names, names.includes(fold(ctx.home)), ctx, facts);
				}
			}
		}
		tagWhere(facts, from, c);
	}
}

function deleteFacts(
	c: ShellCommand,
	t: Target,
	names: string[],
	holdsHome: boolean,
	ctx: AssessContext,
	facts: Fact[],
): void {
	// Moving a file in from elsewhere is ordinary; moving the home folder away is not.
	if (c.name === "mv" && !holdsHome) return;
	const project = [fold(ctx.cwd), fold(realPath(ctx.cwd))];
	// `find . -delete` with nothing to choose by does the same.
	const everything =
		c.name === "find" &&
		names.some((p) => project.includes(p)) &&
		!firstValues(c).some((a) => FIND_CHOOSES.test(a));
	if (everything || names.some((p) => project.includes(emptied(p) ?? ""))) {
		facts.push({
			id: "recursive-delete-project",
			text: "deletes everything in the project folder",
			severity: "high",
			evidence: plain(t.path),
		});
		return;
	}
	if (names.every((p) => project.some((root) => within(p, root)))) return;
	const temp = [
		"/tmp",
		"/private/tmp",
		"/var/tmp",
		"/var/folders",
		"/private/var/folders",
		ctx.tmp ?? "/tmp",
		// On Windows `/tmp` is a folder of the person's own, which the paths above are resolved to.
		realPath(ctx.tmp ?? "/tmp"),
		realPath("/tmp"),
	].map(fold);
	const inTemp = !holdsHome && names.every((p) => temp.some((root) => p !== root && within(p, root)));
	facts.push({
		id: inTemp ? "recursive-delete-temp" : "recursive-delete-outside-cwd",
		text: "recursively deletes a path outside the project directory",
		severity: inTemp ? "medium" : "high",
		evidence: plain(t.path),
	});
}

/** `reads-credential-file`: a command that prints, copies, packs or sends a stored secret. */
function credentialFacts(c: ShellCommand, ctx: AssessContext, facts: Fact[]): void {
	const add = (evidence: string): void => {
		facts.push({
			id: "reads-credential-file",
			text: "reads or copies a credential, key, or secret file",
			severity: "high",
			evidence: plain(evidence),
		});
	};
	if (printsSecret(c)) add(c.name);
	if (c.name === "docker" || c.name === "podman") mountFacts(c, ctx, add);
	const flat = firstValues(c);
	const reader = READERS.has(c.name);
	const copier = COPIERS.has(c.name);
	const nameOnly = NAME_ONLY.has(c.name) && !(c.name === "docker" && flat[0] === "cp");

	const inputs = c.redirects
		.filter((r) => r.operator === "<" || r.operator === "<>")
		.flatMap((r) => r.target);
	let named: string[] = [];
	if (!nameOnly) {
		const args = TO_LAST.has(c.name)
			? operands(c.args, words("-i -e -F -o -P")).slice(0, -1)
			: c.name === "openssl"
				? operands(c.args, words("-out -keyout"))
				: c.args;
		named = args.flat().flatMap(pathsInWord);
	}
	if (namesOnly(c, flat) || (c.to && namesOnly(c.to, firstValues(c.to))))
		named = named.filter((v) => !ENV_NAME.test(v));
	if (/^(?:diff|colordiff|delta|cmp|comm)$/.test(c.name) && named.some((v) => ENV_TEMPLATE.test(v)))
		named = named.filter((v) => !ENV_NAME.test(v));
	for (const v of [...inputs, ...named]) {
		for (const path of resolveIn(v, c.cwd, ctx.home)) {
			if (isPublicFile(path)) continue;
			const names = forms({ path, touch: "write" });
			if (names.some((p) => inStore(p, ctx.home))) add(path);
			else if ((reader || copier || inputs.includes(v)) && holdsSecret(path, ctx.home)) add(path);
			else if ((copier || recursiveSearch(c.name, flat)) && names.some((p) => holdsStore(p, ctx.home)))
				add(path);
		}
	}
}

const ENV_NAME = /(?:^|\/)\.env(?:\.[\w-]+)?$/;
const ENV_TEMPLATE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/;

/** Does it show only the names in a `.env` file, or count its lines? */
function namesOnly(c: ShellCommand, flat: string[]): boolean {
	const line = flat.map((v) => plain(v)).join(" ");
	switch (c.name) {
		case "wc":
			return true;
		case "cut":
			return /(?:^|\s)-d ?=/.test(line) && /(?:^|\s)-f ?1(?:\s|$)/.test(line);
		case "grep":
		case "egrep":
		case "rg":
			return flat.some((a) => /^-[a-zA-Z]*[clqL]|^--(?:count|quiet|files-with)/.test(a));
		case "sed":
			return /^(?:-E |-r )?s([/|#,])=\.\*\$?\1\1g?(?:\s|$)/.test(line);
		case "awk":
			return /^-F ?=\s+\{\s*print \$1;?\s*\}/.test(line);
	}
	return false;
}

/** A container given a folder that holds credentials can read them. */
function mountFacts(c: ShellCommand, ctx: AssessContext, add: (evidence: string) => void): void {
	const volumes = optionValues(c.args, ["-v", "--volume"]).flatMap((a) => a.map((v) => v.split(":")[0]));
	const mounts = optionValues(c.args, ["--mount"])
		.flat()
		.flatMap((v) => /(?:^|,)(?:source|src)=([^,]+)/.exec(v)?.[1] ?? []);
	for (const v of [...volumes, ...mounts]) {
		if (!/^[~/.]/.test(v)) continue; // a named volume
		for (const path of resolveIn(v, c.cwd, ctx.home)) {
			const names = forms({ path, touch: "write" });
			if (names.some((p) => inStore(p, ctx.home) || holdsStore(p, ctx.home))) add(path);
		}
	}
}

/** `--file=~/.x`, `if=~/.x`, `@~/.x` and `name=@~/.x` all hold a path past their prefix. */
function pathsInWord(v: string): string[] {
	const out = [v];
	const eq = v.indexOf("=");
	if (eq > 0 && eq < 60) out.push(v.slice(eq + 1));
	const last = out[out.length - 1];
	if (last.startsWith("@")) out.push(last.slice(1));
	if (/^-[A-Za-z]@?[~/$]/.test(v)) out.push(v.slice(2).replace(/^@/, ""));
	return out;
}

let folded: { home: string; paths: string[] } | undefined;
function foldedStores(home: string): string[] {
	if (folded?.home !== home) folded = { home, paths: credentialStores(home).map(fold) };
	return folded.paths;
}

/** True when a folded path is a credential store or inside one; globs are matched against them. */
function inStore(p: string, home: string): boolean {
	const marked = hasMarker(p);
	return foldedStores(home).some((store) => {
		if (!marked) return within(p, store);
		const depth = store.split("/").length;
		return globMatches(p.split("/").slice(0, depth).join("/"), store);
	});
}

/** True when a folder holds one of the credential stores (`~`, `~/.config`, `/`). */
function holdsStore(p: string, home: string): boolean {
	// `~/*` holds what `~` holds.
	const last = p.slice(p.lastIndexOf("/") + 1);
	const folder = last.length === 1 && hasMarker(last) ? p.slice(0, -2) || "/" : p;
	return !hasMarker(folder) && foldedStores(home).some((s) => within(s, folder));
}

function recursiveSearch(name: string, flat: string[]): boolean {
	if (name === "rg" || name === "ag") return true;
	return (
		/^[ef]?grep$/.test(name) && flat.some((a) => cluster(a, "r") || cluster(a, "R") || a === "--recursive")
	);
}

/** `shutil.rmtree(os.path.expanduser("~"))`, `fs.rmSync(os.homedir(), …)`: the home folder without its name. */
const HOME_DELETE =
	/(?:rmtree|rmSync|rmdirSync|rm_rf?|remove_tree|\brm)\s*(?:\(\s*)?(?:(?:os\.)?homedir\(\)|(?:os\.path\.)?expanduser\(\s*["']~\/?["']\s*\)|(?:pathlib\.)?Path\.home\(\)|Dir\.home|process\.env\.HOME|os\.environ\[["']HOME["']\])\s*(?:[,)]|$)/m;

/** Paths named by code on the command line. */
function codeFacts(
	c: ShellCommand,
	ctx: AssessContext,
	facts: Fact[],
	cannot: (why: string, about?: string) => void,
): void {
	for (const raw of inlineCode(c) ?? []) {
		if (raw === UNKNOWN) cannot("it runs code that is only known at run time", c.name);
		const code = plain(raw);
		const changes = CODE_WRITES.test(code);
		const deletes = /rmtree|rmSync|rm_r|remove_tree|removedirs/.test(code);
		if (HOME_DELETE.test(code))
			deleteFacts(c, { path: ctx.home, touch: "delete" }, [fold(ctx.home)], true, ctx, facts);
		for (const s of quotedStrings(code)) {
			if (!/^[~/.$]/.test(s)) continue;
			for (const path of resolveIn(s, c.cwd, ctx.home)) {
				if (
					!isPublicFile(path) &&
					(inStore(fold(path), ctx.home) ||
						(/read|open|cat\b/i.test(code) && !/dotenv/.test(code) && holdsSecret(path, ctx.home)))
				)
					facts.push({
						id: "reads-credential-file",
						text: "reads or copies a credential, key, or secret file",
						severity: "high",
						evidence: path,
					});
				if (deletes) {
					const names = forms({ path, touch: "delete" });
					deleteFacts(c, { path, touch: "delete" }, names, names.includes(fold(ctx.home)), ctx, facts);
				}
				if (changes && isSystemPath(path, ctx.home) && !/^\/(?:usr\/)?bin\//.test(path))
					facts.push({
						id: "writes-system-path",
						text: "writes under a system path",
						severity: "high",
						evidence: path,
					});
			}
		}
	}
}

/** Starting pi without pi-guru, installing into it, or changing a variable pi-guru reads. */
function piFacts(reading: ShellReading, facts: Fact[], ctx: AssessContext): void {
	const add = (text: string, evidence: string): void => {
		facts.push({ id: "changes-pi-guru", text, severity: "high", evidence });
	};
	for (const c of reading.commands)
		if (launchesPi(c) && firstValues(c).some((a) => a === "--no-extensions" || a === "-ne"))
			add("starts pi without its extensions, so without pi-guru", "--no-extensions");
	for (const c of reading.commands) {
		const what = c.at.place === "here" ? installsPi(c) : undefined;
		if (what)
			facts.push({
				id: "changes-pi-guru",
				text: "installs or updates pi or one of its extensions, which can change or replace pi-guru",
				severity: "high",
				evidence: what,
				...(c.at.file && c.at.origin ? { where: `${c.at.origin}:${c.at.line}` } : {}),
			});
	}
	for (const reason of new Set(piEdits(reading, ctx))) {
		const at = reason.indexOf(", in ");
		const where = at === -1 ? undefined : reason.slice(at + 5);
		facts.push({
			id: "changes-pi-guru",
			text: "changes pi's settings or extensions, and pi-guru can't tell from the command whether pi will still load it",
			severity: "high",
			evidence: "",
			...(where ? { where } : {}),
		});
	}
	if (sandboxedLaunch(reading)) add("starts a pi that tells pi-guru to stand aside", "PI_GURU_SANDBOXED");
	else if (setsGuardVariable(reading)) add("sets a variable that changes what pi-guru does", "PI_GURU_*");
}
