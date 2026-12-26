/**
 * pi-guru configuration: a global file `~/.pi/agent/pi-guru.json` and an optional
 * project file `.pi/pi-guru.json` that may only *tighten* the global policy — add hard
 * denies or remove read-only tools, never loosen.
 *
 * Slice-1 fields: `readOnlyTools: string[]`, `hardDeny: string[]` (regex source strings
 * appended to the seed hard-deny list). Slice 2 adds `level` — the persisted explanation
 * level. The level is a person's preference, not a safety setting, so a project
 * config may *not* change it (unlike the tighten-only policy fields).
 */

import { copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { FeedSpec } from "./blocklist/cache.ts";
import { DEFAULT_FEEDS, DEFAULT_REFRESH_HOURS } from "./blocklist/defaults.ts";
import { isFeedFormat } from "./blocklist/feeds.ts";
import {
	DEFAULT_NAVIGATE_TOOLS,
	DEFAULT_READ_TOOLS,
	DEFAULT_SEARCH_ENGINES,
	DEFAULT_WRITE_TOOLS,
} from "./browser/defaults.ts";
import { buildRules } from "./hard-deny.ts";
import type { JudgeLayout, JudgeMode, Threshold } from "./judge.ts";
import {
	DEFAULT_JUDGE_PROMPT_VERSION,
	isJudgePromptVersion,
	type JudgePromptVersion,
} from "./judge-prompt.ts";
import { DEFAULT_LEVEL, type ExplanationLevel, isExplanationLevel } from "./levels.ts";
import { DEFAULT_RECONSIDER_LEVEL, isReconsiderLevel, type ReconsiderLevel } from "./reconsider.ts";
import { siteEntry } from "./sites/entry.ts";

export interface PiGuruConfig {
	readOnlyTools: string[];
	hardDeny: string[];
	level: ExplanationLevel;
	/** Judge mode: off (default), advise, or auto. */
	judgeMode: JudgeMode;
	/** In auto mode, the highest risk the judge may approve on the person's behalf. */
	judgeThreshold: Threshold;
	/**
	 * The judge request layout (slice 3). Defaults to `current`; the benchmark measures the
	 * alternatives. Like `level`, this is not a policy a repo may set, so a project config may not
	 * change it — the global value always stands.
	 */
	judgeLayout: JudgeLayout;
	/**
	 * The judge prompt version. Defaults to `v1`, the shipping text. Like `level` and
	 * `judgeLayout`, this is not a policy a repo may set, so a project config may not change it — the
	 * global value always stands.
	 */
	judgePrompt: JudgePromptVersion;
	/**
	 * Whether the deterministic assessor's facts block is sent to the judge and Explain.
	 * Defaults to on. Like `level`/`judgeLayout`/`judgePrompt` it is not a repo policy — a project
	 * config may not change it, so the global value always stands.
	 */
	judgeFacts: boolean;
	/**
	 * Always-trust entries for the trusted site list: hosts or `*.domain` wildcards the
	 * person has chosen to trust without asking. Global-only — a repository you merely open must not
	 * be able to mark an egress host trusted (cf. the #4 untrusted-repo posture), so a project config
	 * cannot add to it.
	 */
	trustedSites: string[];
	/**
	 * Always-deny entries for the trusted site list: hosts or `*.domain` wildcards that
	 * are blocked outright and hold even under "stop asking about sites". A project config may *add*
	 * to this (tighten-only, like `hardDeny`), never remove.
	 */
	deniedSites: string[];
	/**
	 * With the session gate level at `off`, the judge rating at or above which a change call goes
	 * back to the agent to reconsider: `high` (default), `medium`, or `off`. Global-only,
	 * like `level`: a project config may not change it.
	 */
	reconsiderLevel: ReconsiderLevel;
	/**
	 * With no one watching, how many of the last fifty rated calls may come back medium or high
	 * before every further change is held. Global-only: a repository may not raise it.
	 */
	unattendedRiskyLimit: number;
	/**
	 * The malicious-site blocklist. Global-only: a repository may not turn it off, add a
	 * feed (that would make pi fetch a URL the repo chose), or override a hit.
	 */
	blocklist: BlocklistConfig;
	/** Browser-tool recognition and search engines. Global-only. */
	browser: BrowserConfig;
	/** Give the agent background commands, monitors and wake-ups. A project may only turn them off. */
	backgroundTools: boolean;
}

export interface BlocklistConfig {
	enabled: boolean;
	feeds: FeedSpec[];
	refreshHours: number;
	/** Hosts the person let through despite a hit, each after a typed confirmation. */
	overrides: string[];
}

export interface BrowserConfig {
	navigateTools: string[];
	writeTools: string[];
	readTools: string[];
	searchEngines: string[];
}

export function defaultBlocklistConfig(): BlocklistConfig {
	return {
		enabled: true,
		feeds: DEFAULT_FEEDS.map((f) => ({ ...f })),
		refreshHours: DEFAULT_REFRESH_HOURS,
		overrides: [],
	};
}

export function defaultBrowserConfig(): BrowserConfig {
	return {
		navigateTools: [...DEFAULT_NAVIGATE_TOOLS],
		writeTools: [...DEFAULT_WRITE_TOOLS],
		readTools: [...DEFAULT_READ_TOOLS],
		searchEngines: [...DEFAULT_SEARCH_ENGINES],
	};
}

function parseBlocklist(raw: unknown): BlocklistConfig {
	const d = defaultBlocklistConfig();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return d;
	const r = raw as Record<string, unknown>;
	return {
		enabled: typeof r.enabled === "boolean" ? r.enabled : d.enabled,
		feeds: Array.isArray(r.feeds) ? r.feeds.flatMap(parseFeedSpec) : d.feeds,
		refreshHours: typeof r.refreshHours === "number" && r.refreshHours > 0 ? r.refreshHours : d.refreshHours,
		overrides: asStringArray(r.overrides)
			.map((h) => h.trim().toLowerCase())
			.filter(Boolean),
	};
}

function parseFeedSpec(raw: unknown): FeedSpec[] {
	if (!raw || typeof raw !== "object") return [];
	const r = raw as Record<string, unknown>;
	if (typeof r.name !== "string" || r.name === "" || typeof r.url !== "string" || !isFeedFormat(r.format))
		return [];
	const spec: FeedSpec = { name: r.name, url: r.url, format: r.format };
	if (r.enabled === false) spec.enabled = false;
	return [spec];
}

function parseBrowser(raw: unknown): BrowserConfig {
	const d = defaultBrowserConfig();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return d;
	const r = raw as Record<string, unknown>;
	const list = (v: unknown, fallback: string[]) => (Array.isArray(v) ? asStringArray(v) : fallback);
	return {
		navigateTools: list(r.navigateTools, d.navigateTools),
		writeTools: list(r.writeTools, d.writeTools),
		readTools: list(r.readTools, d.readTools),
		searchEngines: list(r.searchEngines, d.searchEngines).map((h) => h.trim().toLowerCase()),
	};
}

/** The parsed shape of a config file; every field optional. */
interface RawConfig {
	readOnlyTools?: unknown;
	hardDeny?: unknown;
	level?: unknown;
	judgeMode?: unknown;
	judgeThreshold?: unknown;
	judgeLayout?: unknown;
	judgePrompt?: unknown;
	judgeFacts?: unknown;
	trustedSites?: unknown;
	deniedSites?: unknown;
	reconsiderLevel?: unknown;
	unattendedRiskyLimit?: unknown;
	blocklist?: unknown;
	browser?: unknown;
	backgroundTools?: unknown;
}

/**
 * Judge defaults for a fresh install: the judge runs in `auto` and approves up to `medium` risk,
 * gating anything higher (a high verdict, or a deterministic floor, always gates). Interactively
 * this is a quiet default — the person sees each auto-approval in scrollback and can change it with
 * `/judge` or the gate menu. Unattended runs (no UI) tighten it: the threshold drops to `low` and a
 * tripped circuit breaker falls back to advise (which, with no UI, blocks and hands off). Paired
 * with `DEFAULT_LEVEL = "off"`, so explanations are opt-in rather than the default noise.
 */
export const DEFAULT_JUDGE_MODE: JudgeMode = "auto";
export const DEFAULT_JUDGE_THRESHOLD: Threshold = "medium";
/** Risky ratings an unattended run may collect before it is held. */
export const DEFAULT_UNATTENDED_RISKY_LIMIT = 3;
/** The layout production has always sent; the alternatives are a benchmark opt-in. */
export const DEFAULT_JUDGE_LAYOUT: JudgeLayout = "current";
/** The judge prompt version production sends unless config names another. */
export const DEFAULT_JUDGE_PROMPT: JudgePromptVersion = DEFAULT_JUDGE_PROMPT_VERSION;
/** The deterministic facts block is on by default. */
export const DEFAULT_JUDGE_FACTS = true;

/**
 * What stands in for a config file that cannot be read and was never read before: a
 * person decides every change, nothing extra counts as a read, and no extra site is trusted.
 */
const STRICTEST: PiGuruConfig = {
	...parseConfig({}),
	judgeMode: "advise",
	judgeThreshold: "low",
	reconsiderLevel: "medium",
	unattendedRiskyLimit: 1,
};

function isJudgeMode(v: unknown): v is JudgeMode {
	return v === "off" || v === "advise" || v === "auto";
}

function isThreshold(v: unknown): v is Threshold {
	return v === "low" || v === "medium";
}

function isLimit(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 50;
}

function isJudgeLayout(v: unknown): v is JudgeLayout {
	return v === "current" || v === "prefix-stable" || v === "shared-prefix";
}

/** Coerce arbitrary JSON into a config, ignoring anything malformed. */
export function parseConfig(raw: unknown): PiGuruConfig {
	const r = (raw ?? {}) as RawConfig;
	return {
		readOnlyTools: asStringArray(r.readOnlyTools),
		hardDeny: asStringArray(r.hardDeny),
		level: isExplanationLevel(r.level) ? r.level : DEFAULT_LEVEL,
		judgeMode: isJudgeMode(r.judgeMode) ? r.judgeMode : DEFAULT_JUDGE_MODE,
		judgeThreshold: isThreshold(r.judgeThreshold) ? r.judgeThreshold : DEFAULT_JUDGE_THRESHOLD,
		judgeLayout: isJudgeLayout(r.judgeLayout) ? r.judgeLayout : DEFAULT_JUDGE_LAYOUT,
		judgePrompt: isJudgePromptVersion(r.judgePrompt) ? r.judgePrompt : DEFAULT_JUDGE_PROMPT,
		judgeFacts: typeof r.judgeFacts === "boolean" ? r.judgeFacts : DEFAULT_JUDGE_FACTS,
		trustedSites: siteList(r.trustedSites, "trustedSites"),
		deniedSites: siteList(r.deniedSites, "deniedSites"),
		reconsiderLevel: isReconsiderLevel(r.reconsiderLevel) ? r.reconsiderLevel : DEFAULT_RECONSIDER_LEVEL,
		unattendedRiskyLimit: isLimit(r.unattendedRiskyLimit)
			? r.unattendedRiskyLimit
			: DEFAULT_UNATTENDED_RISKY_LIMIT,
		blocklist: parseBlocklist(r.blocklist),
		browser: parseBrowser(r.browser),
		backgroundTools: r.backgroundTools !== false,
	};
}

/** What was written in a site list: the entries, also when there is only one and it is not in a list. */
function siteTexts(v: unknown): unknown[] {
	return Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
}

/** A site list as patterns to match, each once. `onProblem` hears about every entry that names no site. */
function siteList(
	v: unknown,
	key: "trustedSites" | "deniedSites",
	onProblem: (text: string) => void = () => {},
): string[] {
	if (v !== undefined && typeof v !== "string" && !Array.isArray(v))
		onProblem(`"${key}" must be a list of sites, so none of it is in force`);
	const out = new Set<string>();
	for (const entry of siteTexts(v)) {
		const site =
			typeof entry === "string" ? siteEntry(entry, key === "trustedSites" ? "trusted" : "denied") : undefined;
		if (site) out.add(site);
		else
			onProblem(
				`the "${key}" entry ${JSON.stringify(entry)} is not a site and is not in force; write it like example.com or *.example.com`,
			);
	}
	return [...out];
}

function asStringArray(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	return v.filter((x): x is string => typeof x === "string");
}

/**
 * Merge a project config onto a global one under the tighten-only rule:
 *
 * - `readOnlyTools`: when the project supplies the field the effective list is the
 *   intersection (project can only shrink the read-only set — i.e. gate more tools);
 *   otherwise the global list stands. A tool the project names that global never listed
 *   cannot be added.
 * - `hardDeny`: union (the project may add rules, never drop them).
 * - `level`: the global level always stands — a project can never change the explanation
 *   level, because it is a person's preference, not a policy a repo may set.
 * - `judgeMode` / `judgeThreshold`: a project may only *tighten*. It may set the
 *   mode to off or advise but never raise it to auto, and it may lower the threshold
 *   (medium→low) but never raise it. Both are enforced as "keep the less permissive value":
 *   for the mode, off < advise < auto, so the minimum can only lower it and can never
 *   introduce auto unless the global already granted it; for the threshold, low < medium.
 *   As with `readOnlyTools`, an existing project file that omits a judge field parses to the
 *   default (off / low), i.e. the tightest value — the same tighten-toward-safe behaviour.
 */
/**
 * A project config is a set of *overrides*: only the fields the file actually sets take part in
 * the merge, so a project file that omits the judge fields leaves the global judge alone (an
 * omitted field is "no opinion", not "the default"). Present fields may only tighten.
 */
export function parseProjectConfig(
	raw: unknown,
	onProblem: (text: string) => void = () => {},
): Partial<PiGuruConfig> {
	const r = (raw ?? {}) as RawConfig;
	const out: Partial<PiGuruConfig> = {};
	if (Array.isArray(r.readOnlyTools)) out.readOnlyTools = asStringArray(r.readOnlyTools);
	if (Array.isArray(r.hardDeny)) out.hardDeny = asStringArray(r.hardDeny);
	if (isJudgeMode(r.judgeMode)) out.judgeMode = r.judgeMode;
	if (isThreshold(r.judgeThreshold)) out.judgeThreshold = r.judgeThreshold;
	// A project may add always-deny sites (tighten-only, like hardDeny). It may NOT add trusted
	// sites — that would loosen egress policy from a merely-opened repo.
	if (r.deniedSites !== undefined) out.deniedSites = siteList(r.deniedSites, "deniedSites", onProblem);
	if (r.backgroundTools === false) out.backgroundTools = false;
	return out;
}

export function loadProjectConfigFile(
	path: string,
	onProblem: (text: string) => void = () => {},
): Partial<PiGuruConfig> | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	try {
		return parseProjectConfig(JSON.parse(text), (t) => onProblem(`pi-guru: ${path}: ${t}`));
	} catch {
		return undefined;
	}
}

export function mergeConfigs(global: PiGuruConfig, project: Partial<PiGuruConfig> | undefined): PiGuruConfig {
	if (!project) return { ...global };
	const readOnlyTools = project.readOnlyTools
		? global.readOnlyTools.filter((t) => project.readOnlyTools?.includes(t))
		: [...global.readOnlyTools];
	const hardDeny = [...new Set([...global.hardDeny, ...(project.hardDeny ?? [])])];
	return {
		readOnlyTools,
		hardDeny,
		level: global.level,
		judgeMode: project.judgeMode ? lessPermissiveMode(global.judgeMode, project.judgeMode) : global.judgeMode,
		judgeThreshold: project.judgeThreshold
			? lowerThreshold(global.judgeThreshold, project.judgeThreshold)
			: global.judgeThreshold,
		// The layout is not a policy a repo may set — the global value always stands (like `level`).
		judgeLayout: global.judgeLayout,
		// The prompt version is likewise not a repo policy — the global value always stands.
		judgePrompt: global.judgePrompt,
		// The facts toggle is likewise global-only — a project may not turn it off.
		judgeFacts: global.judgeFacts,
		// Trusted sites are global-only; denied sites take the union so a project may only tighten.
		trustedSites: [...global.trustedSites],
		deniedSites: [...new Set([...global.deniedSites, ...(project.deniedSites ?? [])])],
		// Reconsider is the person's choice under "Stop asking", not a repo policy.
		reconsiderLevel: global.reconsiderLevel,
		unattendedRiskyLimit: global.unattendedRiskyLimit,
		// The blocklist and browser settings are global-only.
		blocklist: global.blocklist,
		browser: global.browser,
		backgroundTools: global.backgroundTools && project.backgroundTools !== false,
	};
}

const MODE_PERM: Record<JudgeMode, number> = { off: 0, advise: 1, auto: 2 };

/** The less permissive of two judge modes (off < advise < auto): a project may only tighten. */
function lessPermissiveMode(global: JudgeMode, project: JudgeMode): JudgeMode {
	return MODE_PERM[project] < MODE_PERM[global] ? project : global;
}

const THRESHOLD_PERM: Record<Threshold, number> = { low: 0, medium: 1 };

/** The lower of two thresholds (low < medium): a project may lower it, never raise it. */
function lowerThreshold(global: Threshold, project: Threshold): Threshold {
	return THRESHOLD_PERM[project] < THRESHOLD_PERM[global] ? project : global;
}

/** What is on disk at a config path. A missing file is ordinary; anything else unreadable is broken. */
type ConfigFile =
	| { state: "ok"; raw: Record<string, unknown> }
	| { state: "absent" }
	| { state: "broken"; why: string };

function readConfigFile(path: string): ConfigFile {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "ENOENT"
			? { state: "absent" }
			: { state: "broken", why: (err as Error).message };
	}
	try {
		const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
		if (raw && typeof raw === "object" && !Array.isArray(raw))
			return { state: "ok", raw: raw as Record<string, unknown> };
		return { state: "broken", why: "it does not hold a JSON object" };
	} catch (err) {
		return { state: "broken", why: (err as Error).message };
	}
}

/** The last readable contents of each global config file this process has seen. */
const lastGood = new Map<string, Record<string, unknown>>();

/** Values that are present but not recognised, with the strict value each is read as. */
function strictValues(raw: Record<string, unknown>, path: string, onProblem: (text: string) => void) {
	const fixed: Record<string, unknown> = { ...raw };
	const check = (key: string, known: (v: unknown) => boolean, strict: string | number): void => {
		if (typeof raw[key] === "string") fixed[key] = (raw[key] as string).trim().toLowerCase();
		if (raw[key] === undefined || known(fixed[key])) return;
		fixed[key] = strict;
		onProblem(`pi-guru: ${path}: "${key}" is not a value pi-guru knows, so it is using "${strict}"`);
	};
	check("judgeMode", isJudgeMode, STRICTEST.judgeMode);
	check("judgeThreshold", isThreshold, STRICTEST.judgeThreshold);
	check("reconsiderLevel", isReconsiderLevel, STRICTEST.reconsiderLevel);
	check("unattendedRiskyLimit", isLimit, STRICTEST.unattendedRiskyLimit);
	if (raw.hardDeny !== undefined && !Array.isArray(raw.hardDeny))
		onProblem(`pi-guru: ${path}: "hardDeny" must be a list, so none of it is in force`);
	for (const rule of asStringArray(raw.hardDeny))
		if (buildRules([rule]).length === 0)
			onProblem(`pi-guru: ${path}: the hard-deny rule ${rule} cannot be used and is not in force`);
	for (const key of ["trustedSites", "deniedSites"] as const)
		siteList(raw[key], key, (t) => onProblem(`pi-guru: ${path}: ${t}`));
	return fixed;
}

/** Read and parse a JSON config file, returning undefined when absent or unreadable. */
export function loadConfigFile(path: string): PiGuruConfig | undefined {
	const file = readConfigFile(path);
	return file.state === "ok" ? parseConfig(strictValues(file.raw, path, () => {})) : undefined;
}

/**
 * The global config: what the file says; or, when it cannot be read or has vanished, the
 * last contents that could be; or, failing that, the strictest settings. Only a file that was never
 * there gives the ordinary defaults.
 */
function loadGlobal(path: string, onProblem: (text: string) => void): PiGuruConfig {
	const file = readConfigFile(path);
	if (file.state === "ok") {
		lastGood.set(path, file.raw);
		return parseConfig(strictValues(file.raw, path, onProblem));
	}
	const before = lastGood.get(path);
	if (file.state === "absent" && !before) return parseConfig({});
	const why = file.state === "broken" ? `cannot be read (${file.why})` : "is gone";
	onProblem(
		`pi-guru: ${path} ${why}. ${before ? "The settings read earlier stay in force" : "Until it is fixed, every change waits for you"}; the file has not been touched.`,
	);
	return before ? parseConfig(strictValues(before, path, () => {})) : { ...STRICTEST };
}

/**
 * Load the effective config from a global and optional project path. A missing global
 * file yields defaults; the project file may only tighten. `onProblem` hears about anything in the
 * global file that could not be used, on every load; the caller says each thing once.
 *
 * The project file is read **only when `projectTrusted` is true**. pi's
 * project-trust system does not gate `.pi/pi-guru.json`, so a repository you merely open
 * could otherwise supply pi-guru policy — including hard-deny regexes that ReDoS or brick
 * the gate. The parameter defaults to `false` (fail-closed): a caller must opt in by passing
 * `ctx.isProjectTrusted()`.
 */
export function loadEffectiveConfig(
	globalPath: string,
	projectPath?: string,
	projectTrusted = false,
	onProblem: (text: string) => void = () => {},
): PiGuruConfig {
	const global = loadGlobal(globalPath, onProblem);
	const project = projectPath && projectTrusted ? loadProjectConfigFile(projectPath, onProblem) : undefined;
	return mergeConfigs(global, project);
}

/**
 * Change the global config file on the person's explicit say-so, keeping their other fields. A file
 * that cannot be read is copied aside first, and the new one starts from the settings in force (the
 * last good ones, else the strictest), so fixing one setting never loosens another.
 */
function updateConfig(path: string, change: (raw: Record<string, unknown>) => void): void {
	const file = readConfigFile(path);
	let raw: Record<string, unknown> = {};
	if (file.state === "ok") raw = file.raw;
	else if (file.state === "broken" || lastGood.has(path)) {
		const { judgeMode, judgeThreshold, reconsiderLevel } = STRICTEST;
		raw = { ...(lastGood.get(path) ?? { judgeMode, judgeThreshold, reconsiderLevel }) };
		if (file.state === "broken") copyFileSync(path, `${path}.broken-${Date.now()}`);
	}
	change(raw);
	mkdirSync(dirname(path), { recursive: true });
	// Written beside the real file and moved into place, so no reader ever sees half of it.
	let target = path;
	try {
		target = realpathSync(path);
	} catch {
		// Not there yet.
	}
	const temp = `${target}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
	renameSync(temp, target);
}

/**
 * Persist the explanation level to the global config file. `/explain-level` writes here; the level
 * lives in the global file only (a project may not set it).
 */
export function setLevelInConfig(globalPath: string, level: ExplanationLevel): void {
	updateConfig(globalPath, (raw) => {
		raw.level = level;
	});
}

/**
 * Persist the judge mode and threshold to the global config file. `/judge` writes here; both live in
 * the global file (a project may only tighten them, never set them here).
 */
export function setJudgeInConfig(globalPath: string, mode: JudgeMode, threshold: Threshold): void {
	updateConfig(globalPath, (raw) => {
		raw.judgeMode = mode;
		raw.judgeThreshold = threshold;
	});
}

/**
 * Append a pattern to a site list (`trustedSites` or `deniedSites`) in the global config,
 * de-duplicating. The trusted-site prompt's "Always trust" / "Always deny" write here. A
 * file that cannot be read is left alone: the choice then holds for this session only.
 */
export function addSiteToConfig(
	globalPath: string,
	field: "trustedSites" | "deniedSites",
	pattern: string,
): void {
	const entry = pattern.trim().toLowerCase();
	if (entry === "" || readConfigFile(globalPath).state === "broken") return;
	updateConfig(globalPath, (raw) => {
		const current = siteTexts(raw[field]);
		if (!current.includes(entry)) current.push(entry);
		raw[field] = current;
	});
}

/**
 * Record a blocklist override for a host in the global config, after the person typed
 * the host to confirm. Preserves other fields; de-duplicates.
 */
export function addBlocklistOverride(globalPath: string, host: string): void {
	const entry = host.trim().toLowerCase();
	if (entry === "" || readConfigFile(globalPath).state === "broken") return;
	updateConfig(globalPath, (raw) => {
		const old = raw.blocklist;
		const bl = old && typeof old === "object" && !Array.isArray(old) ? (old as Record<string, unknown>) : {};
		const current = asStringArray(bl.overrides);
		if (!current.includes(entry)) current.push(entry);
		raw.blocklist = { ...bl, overrides: current };
	});
}
