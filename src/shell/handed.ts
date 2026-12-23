/**
 * Files a command hands to a program that acts on what they say (slice 40): SQL for a database, manifests
 * for a cluster, a playbook, a notebook, a build file. pi-guru doesn't read those languages, so nothing is
 * asked because of them; the judge is shown them like a script, or told that they were not read.
 */

import { type Arg, arg } from "./argv.ts";
import { type FlagSpec, readFlags, valuesOf } from "./flags.ts";
import { words } from "./values.ts";

export interface Handed {
	/** Files, or folders of them. */
	paths: Arg[];
	/** Files the program looks for by itself in the folder it runs in. */
	usual: string[];
	/** What it also runs that can't be found from its arguments. */
	unread: string[];
}

interface Spec extends FlagSpec {
	/** Options whose value is such a file. */
	files?: string[];
	/** Operands that are, by their ending. */
	operands?: RegExp;
	/** Only with one of these subcommands. */
	when?: RegExp;
	/** Options or operands holding text that may name one: `-c '\i x.sql'`, `'.read x.sql'`. */
	names?: RegExp;
	/** What comes in on its input is run. */
	input?: boolean;
	usual?: string[];
	unread?: string;
}

const list = (s: string): string[] => [...words(s)];

const SQL_NAMES = /(?:^|[\s;])(?:\\ir?|\\\.|source|\.read)[ \t]{1,20}["']?([^\s"';]+)/gi;
const KUBE: Spec = {
	short: "sncfoloLpk",
	long: list(
		"server namespace context cluster kubeconfig filename output selector container user token as image patch-file kustomize timeout",
	),
	files: ["f", "filename", "k", "kustomize", "patch-file"],
	when: /^(?:apply|create|delete|replace|patch|run|set|diff|exec|debug)$/,
	input: true,
};
const MYSQL: Spec = {
	short: "hPueDS",
	long: list("host port user execute database socket defaults-file defaults-extra-file init-command"),
	names: SQL_NAMES,
	input: true,
};
const COMPOSE_FILES = list(
	"compose.yaml compose.yml docker-compose.yaml docker-compose.yml compose.override.yaml compose.override.yml docker-compose.override.yml",
);
const DOCKER: Spec = { input: true, when: /^(?:exec|run|container|compose|import|load)$/ };
const TERRAFORM: Spec = {
	when: /^(?:plan|apply|destroy|import|refresh)$/,
	unread: "the Terraform files in the folder",
	singleDash: true,
	long: ["var", "target", "out", "state"],
	files: ["var-file"],
};

const HANDS: Record<string, Spec> = {
	psql: {
		short: "hpUdcfvFRPLoT",
		long: list("host port username dbname command file set variable output log-file"),
		files: ["f", "file"],
		names: SQL_NAMES,
		input: true,
	},
	mysql: MYSQL,
	mariadb: MYSQL,
	sqlite3: {
		singleDash: true,
		long: ["init", "cmd", "separator"],
		files: ["init"],
		names: SQL_NAMES,
		input: true,
	},
	duckdb: {
		singleDash: true,
		long: ["init", "c", "s", "f"],
		files: ["init", "f"],
		names: SQL_NAMES,
		input: true,
	},
	mongosh: {
		short: "fup",
		long: list("file eval host port username password authenticationDatabase"),
		files: ["f", "file"],
		operands: /\.(?:m?js|mongodb)$/,
		names: /\bload\([ \t]{0,20}["']([^"'\n]+)["']/g,
		input: true,
	},
	"redis-cli": { short: "hpanu", long: ["eval"], files: ["eval"], input: true },
	cqlsh: { short: "feukp", long: ["file", "execute"], files: ["f", "file"], names: SQL_NAMES, input: true },
	sqlcmd: { short: "SdUPiQqo", files: ["i"], input: true },
	sqlplus: { operands: /^@/, input: true },
	"clickhouse-client": {
		long: list("host user password query queries-file database"),
		files: ["queries-file"],
		input: true,
	},
	influx: { short: "f", long: ["file"], files: ["f", "file"], input: true },
	kubectl: KUBE,
	oc: KUBE,
	helm: {
		short: "fn",
		long: list("values namespace set version kube-context post-renderer"),
		files: ["f", "values", "post-renderer"],
		when: /^(?:install|upgrade|template)$/,
		unread: "the templates and hooks of the chart",
	},
	kustomize: { operands: /./, when: /^build$/ },
	"ansible-playbook": {
		short: "ieulftMc",
		long: list("inventory extra-vars user limit forks tags skip-tags vault-password-file module-path"),
		operands: /\.ya?ml$/,
		unread: "the roles, tasks and modules the playbook includes",
	},
	terraform: TERRAFORM,
	tofu: TERRAFORM,
	docker: DOCKER,
	podman: DOCKER,
	nerdctl: DOCKER,
	"docker-compose": { ...DOCKER, when: undefined },
	ssh: { short: "bcDEeFIiJLlmOopQRSWw", stop: true, input: true },
	papermill: { short: "prfkb", operands: /\.ipynb$/ },
	pm2: { operands: /\.(?:[cm]?[jt]s|json|ya?ml|py|sh)$/, when: /^(?:start|restart|reload|startOrRestart)$/ },
	forever: { operands: /\.[cm]?js$/ },
	locust: {
		short: "fHurt",
		long: ["locustfile", "host"],
		files: ["f", "locustfile"],
		usual: ["locustfile.py"],
	},
	vagrant: { when: /^(?:up|provision|reload)$/, usual: ["Vagrantfile"] },
	packer: { operands: /\.(?:pkr\.hcl|json|hcl)$/, when: /^build$/ },
	act: { usual: [], unread: "the workflows in .github" },
	supervisord: { short: "c", files: ["c"], usual: ["supervisord.conf"] },
	foreman: { short: "f", files: ["f"], usual: ["Procfile"] },
	honcho: { short: "f", files: ["f"], usual: ["Procfile"] },
	overmind: { short: "f", files: ["f"], usual: ["Procfile"] },
	r: { short: "f", files: ["f"], input: true },
	octave: { operands: /\.m$/, input: true },
	gdb: { short: "x", files: ["x"] },
	newman: { operands: /\.json$/, when: /^run$/ },
	gradle: { usual: list("build.gradle build.gradle.kts settings.gradle settings.gradle.kts") },
	gradlew: { usual: list("build.gradle build.gradle.kts settings.gradle settings.gradle.kts") },
	mvn: { usual: ["pom.xml"] },
	mvnw: { usual: ["pom.xml"] },
	ant: { usual: ["build.xml"] },
	rake: { usual: ["Rakefile"] },
	fab: { usual: ["fabfile.py"] },
	task: { usual: ["Taskfile.yml", "Taskfile.yaml"] },
	invoke: { usual: ["tasks.py"] },
	inv: { usual: ["tasks.py"] },
	mage: { usual: ["magefile.go"] },
	scons: { usual: ["SConstruct"] },
	nox: { usual: ["noxfile.py"] },
	tox: { usual: ["tox.ini"] },
	"pre-commit": { when: /^(?:run|install)$/, usual: [".pre-commit-config.yaml"] },
	lefthook: { usual: ["lefthook.yml"] },
};

/** Django's own commands; any other is a file of the project. */
const DJANGO =
	/^(?:check|collectstatic|compilemessages|createcachetable|createsuperuser|changepassword|dbshell|diffsettings|dumpdata|findstatic|flush|help|inspectdb|loaddata|makemessages|makemigrations|migrate|optimizemigration|remove_stale_contenttypes|runserver|sendtestemail|shell|showmigrations|sqlflush|sqlmigrate|sqlsequencereset|squashmigrations|startapp|startproject|test|testserver|clearsessions|version)$/;

export interface HandedCommand {
	name: string;
	args: Arg[];
	/** The files on its input, if that is what it is. */
	input?: Arg[];
	/** Text on its input. */
	text?: string;
	/** Something on its input that nobody can read from here. */
	piped?: boolean;
}

/** What this command hands on, or undefined when it is none of these. */
export function handedBy({ name, args, input, text, piped }: HandedCommand): Handed | undefined {
	const out: Handed = { paths: [], usual: [], unread: [] };
	const some = (): Handed | undefined =>
		out.paths.length + out.usual.length + out.unread.length > 0 ? out : undefined;
	const first = args.find((a) => !a.text.startsWith("-"))?.text ?? "";
	if (/^(?:pip[\d.]*|uv)$/.test(name)) {
		pipInstalls(name, args, out);
		return some();
	}
	if (name === "jupyter" || name === "jupyter-nbconvert" || name === "jupyter-execute") {
		const runs =
			name.endsWith("execute") || /^(?:execute|run)$/.test(first) || args.some((a) => a.text === "--execute");
		if (runs) out.paths.push(...args.filter((a) => /\.ipynb$/.test(a.text)));
		return some();
	}
	if (name === "docker" || name === "podman" || name === "nerdctl" || name === "docker-compose")
		composeFiles(name, args, out);
	const spec = Object.hasOwn(HANDS, name) ? HANDS[name] : undefined;
	if (!spec || args.some((a) => /^(?:--version|--help)$/.test(a.text))) return some();
	const f = readFlags(args, spec);
	if (spec.when && !f.operands.some((o) => spec.when?.test(o.text))) return some();
	out.paths.push(...valuesOf(f, ...(spec.files ?? [])));
	if (spec.operands)
		out.paths.push(...f.operands.filter((o) => spec.operands?.test(o.text) && !spec.when?.test(o.text)));
	if (spec.names)
		for (const a of args) for (const m of a.text.matchAll(spec.names)) out.paths.push(arg(m[1]));
	if (spec.names && text) for (const m of text.matchAll(spec.names)) out.paths.push(arg(m[1]));
	if (spec.input && input) out.paths.push(...input);
	// What goes to `docker` or `ssh` is often an archive or an image, not something to run.
	if (spec.input && piped && !/^(?:docker|podman|nerdctl|docker-compose|ssh)$/.test(name))
		out.unread.push(`what another command gives ${name} on its input`);
	out.paths = out.paths
		.map((p) => (p.text.startsWith("@") ? arg(p.text.slice(1)) : p))
		.filter((p) => p.text !== "-");
	out.usual.push(...(spec.usual ?? []));
	if (spec.unread) out.unread.push(spec.unread);
	return some();
}

/** `pip install -e .`: the project's own setup code runs. */
function pipInstalls(name: string, args: Arg[], out: Handed): void {
	const at = args.findIndex((a) => a.text === "install");
	if (at === -1 || (name === "uv" && args[0]?.text !== "pip")) return;
	const f = readFlags(args.slice(at + 1), {
		short: "ercti",
		long: list("editable requirement constraint target index-url extra-index-url find-links prefix"),
	});
	for (const p of [...valuesOf(f, "e", "editable"), ...f.operands]) {
		const dir = p.text.split("[", 1)[0];
		if (!/^(?:[.~/]|\w[\w.-]*\/)/.test(dir) || /:\/\//.test(dir) || /\.(?:whl|t?gz|zip)$/.test(dir)) continue;
		for (const n of ["setup.py", "pyproject.toml", "setup.cfg"]) out.usual.push(`${dir}/${n}`);
	}
}

/** The compose file, whenever something in it is started. */
function composeFiles(name: string, args: Arg[], out: Handed): void {
	const at = name === "docker-compose" ? 0 : args.findIndex((a) => a.text === "compose") + 1;
	if (at === 0 && name !== "docker-compose") return;
	const f = readFlags(args.slice(at), {
		short: "fp",
		long: list("file project-name project-directory env-file profile"),
		stop: true,
	});
	if (!/^(?:up|run|start|restart|create|watch)$/.test(f.operands[0]?.text ?? "")) return;
	const named = valuesOf(f, "f", "file");
	if (named.length > 0) out.paths.push(...named);
	else out.usual.push(...COMPOSE_FILES);
}

/** `manage.py sync_data` and the project behind it. `own` is the command when it is one of the project's. */
export function djangoCommand(args: Arg[]): { own?: string } {
	const sub = args.find((a) => !a.text.startsWith("-"))?.text;
	return sub === undefined || DJANGO.test(sub) || !/^\w+$/.test(sub) ? {} : { own: sub };
}
