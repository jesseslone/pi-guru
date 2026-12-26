/**
 * pi-guru — the gate (slice 1) plus Explain and narration (slice 2).
 *
 * Every change call (bash, write, edit, and any tool not known to be read-only) stops for a
 * person before it runs; read calls pass silently but are narrated once per turn. A pipeline
 * of hard deny → session allow → gate → no-UI stop handoff decides each change call. At the
 * gate, **Explain** gives a plain-language account of the pending call at the current
 * explanation level. See CONTEXT.md for the vocabulary and docs/adr/0001 for why
 * this is a standalone extension.
 *
 * Explain and narration both speak through the session model (`ctx.model`) via
 * `ctx.modelRegistry.complete` — never a hard-coded provider. When no session model is
 * available they degrade: the gate shows without Explain, and narration is skipped, each
 * with a notify. The judge is the design notes; the gate leaves a `header` slot for its verdict.
 *
 * PI_GURU_SANDBOXED
 * ---------------------------
 * `PI_GURU_SANDBOXED=1` in pi's own environment means a sandbox launcher has already declared
 * OS-level confinement for this run. It is read **once at extension load** (never re-read from a
 * tool call). When a sandbox is declared pi-guru **stands aside**: it skips the gate and the
 * judge, writes no stop handoffs, and keeps only its deterministic hard denies (which then block
 * a single call without terminating the turn). It records one `pi-guru:standdown` session entry
 * naming the signal, and `/gate` and the status line show "sandboxed" so a person can see it.
 * As a convenience a second signal, **Linux-container auto-detection**, fires the same stand-down
 * (`/.dockerenv` exists, or `/proc/1/cgroup` mentions docker/containerd/lxc/podman). Container
 * detection is Linux-only — a macOS seatbelt sandbox is never inferred.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getMarkdownTheme,
	isToolCallEventType,
} from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { SessionAllows } from "../src/allows.ts";
import { type AssessResult, assess, floorDecision, renderFactsBlock } from "../src/assess/index.ts";
import { launchedWith, readAssignment } from "../src/assignment.ts";
import { fedJobs, jobToWaitFor, maybeChanging } from "../src/background/files.ts";
import { Background } from "../src/background/tools.ts";
import { runBlocklistCheck } from "../src/blocklist/check.ts";
import { confirmOverride, logOverride } from "../src/blocklist/override.ts";
import { BlocklistRuntime } from "../src/blocklist/runtime.ts";
import {
	batchMovesPage,
	browserFacts,
	browserHosts,
	noteWritten,
	runBrowserStage,
	type Taint,
	withScriptFile,
} from "../src/browser/browser.ts";
import { GivenAddresses } from "../src/browser/given.ts";
import { ReadIndex } from "../src/browser/reads.ts";
import {
	observeMessages,
	observeResult,
	rebuildFromSession,
	type SessionReads,
	seenKey,
} from "../src/browser/resume.ts";
import { BrowserState, tabKey } from "../src/browser/state.ts";
import { browserFiles, classifyBrowserCall, pathsToCheck } from "../src/browser/tools.ts";
import { classifyTool } from "../src/classify.ts";
import {
	addBlocklistOverride,
	addSiteToConfig,
	loadEffectiveConfig,
	loadProjectConfigFile,
	type PiGuruConfig,
	setJudgeInConfig,
	setLevelInConfig,
} from "../src/config.ts";
import { internalErrorBlock } from "../src/denial.ts";
import { fromDisk, openShares, shareServer, toDisk } from "../src/disk-path.ts";
import { makeExplainer } from "../src/explain.ts";
import { randomNonce } from "../src/fence.ts";
import {
	ALL_GATE_LEVELS,
	breakerDropped,
	effectiveJudgeMode,
	effectiveThreshold,
	type GateLevel,
	isGateLevel,
	judgeAttended,
	type ProjectJudgeView,
	resolveSessionJudge,
} from "../src/gate-level.ts";
import { confirmStopAsking, type GateOptions, presentGate, presentHardDeny } from "../src/gate-ui.ts";
import { writeHandoff } from "../src/handoff.ts";
import { buildRules } from "../src/hard-deny.ts";
import {
	applyFloor,
	CircuitBreaker,
	decideJudgeAction,
	type JudgeDeps,
	type JudgeLayout,
	type JudgeMode,
	type JudgeOutcome,
	type LayoutContext,
	runJudge,
	type Threshold,
	verdictBadge,
} from "../src/judge.ts";
import { PROVENANCE_VERSIONS } from "../src/judge-prompt.ts";
import { ALL_LEVELS, isExplanationLevel } from "../src/levels.ts";
import { type Completer, totalTokens } from "../src/model.ts";
import { assistantTextOf, collectReadCalls, runNarration } from "../src/narrate.ts";
import { useSystemNetwork } from "../src/network/system.ts";
import {
	normalizeBash,
	normalizeEdit,
	normalizeOther,
	normalizePowerShell,
	normalizeWrite,
	wholeCall,
} from "../src/normalize.ts";
import { notify } from "../src/notify.ts";
import { type CallPicture, readCall } from "../src/picture.ts";
import {
	type EntryData,
	type EntryKind,
	type JudgeStage,
	NOT_APPROVED_REASON,
	type NormalizedCall,
	type PipelineDeps,
	runPipeline,
	type SiteStage,
} from "../src/pipeline.ts";
import { defaultProtect } from "../src/protect.ts";
import {
	type BranchEntry,
	buildToolOutput,
	conversationWithSources,
	sentWith,
	TASK_ENTRY,
	TYPED_ENTRY,
	taskMessages,
	typedMessages,
	typedRecord,
} from "../src/provenance.ts";
import { assistantProgress, callFingerprint, ReconsiderStore, runReconsider } from "../src/reconsider.ts";
import { redactSecrets } from "../src/redact.ts";
import { codeText } from "../src/run-code.ts";
import {
	fileHashes,
	latestToolCalls,
	namedFiles,
	nextMessageText,
	reachesNetwork,
	runFiles,
	sameMessageBlock,
	scriptFacts,
	type ToolCallBlock,
} from "../src/run-files.ts";
import { detectSandbox } from "../src/sandbox.ts";
import type { ScanProbe } from "../src/scan/resolve.ts";
import type { ScriptScan } from "../src/scan/scan.ts";
import { renderScanSummary } from "../src/scan/summary.ts";
import { joinPath } from "../src/shell/argv.ts";
import { codemodeDestinations } from "../src/sites/codemode.ts";
import { onlyGatedCalls } from "../src/sites/codemode-calls.ts";
import { extractDestinations } from "../src/sites/extract.ts";
import { type Destination, normalizeHost } from "../src/sites/normalize.ts";
import { runSiteCheckWithRescan } from "../src/sites/rescan.ts";
import { collectSeedEntries, defaultSeedProbe, describeSeeds, type SeedEntry } from "../src/sites/seed.ts";
import { runSiteCheck, type SiteCheckDeps } from "../src/sites/site-stage.ts";
import { presentSiteGate } from "../src/sites/site-ui.ts";
import { SiteTrust } from "../src/sites/trust.ts";
import {
	buildConversationText,
	entriesToMessages,
	extractTextParts,
	type SessionEntryLike,
} from "../src/transcript.ts";
import { visible } from "../src/visible.ts";

/** How long the judge may run before its call is aborted and the verdict is unavailable. */
const JUDGE_TIMEOUT_MS = 60_000;

/** Entry kinds are namespaced under `pi-guru:` in the session. */
const ENTRY_PREFIX = "pi-guru";

/** The active session model, as `ctx` exposes it — never a hard-coded provider or model. */
type SessionModel = NonNullable<ExtensionContext["model"]>;

/** A session entry recording a spoken account (Explain or narration) and its token cost. */
interface SpeechEntry {
	kind: "explain" | "narration";
	level: string;
	markdown: string;
	tokens: number;
	timestamp: number;
}

/** A session entry recording a change to the session gate level. */
interface GateLevelEntry {
	level: GateLevel;
	detail: string;
	timestamp: number;
}

/** This session's judge counts, shown on the status line and by `/judge`. */
interface JudgeCounts {
	autoApproved: number;
	gated: number;
	denied: number;
	failures: number;
}

/** Per-session judge state, held in the extension closure (nothing persisted but config). */
interface JudgeState {
	counts: JudgeCounts;
	breaker: CircuitBreaker;
	notifiedTrip: boolean;
}

export default function (pi: ExtensionAPI) {
	const network = useSystemNetwork(join(getAgentDir(), "models.json"));
	// The global config lives at ~/.pi/agent/pi-guru.json. `PI_GURU_CONFIG` overrides that path
	// — used to point the config elsewhere for non-interactive (`pi -p`) checks without touching
	// a person's real config. `/explain-level` and `/judge` write to this path.
	const globalConfigPath = process.env.PI_GURU_CONFIG ?? join(getAgentDir(), "pi-guru.json");
	// Read the sandbox signal once, at load — never re-read from a tool call. A declared
	// (or auto-detected) sandbox makes pi-guru stand aside; see the PI_GURU_SANDBOXED note above.
	const sandbox = detectSandbox();
	// Bench-only: PI_GURU_BENCH_POLICY=attended-medium lets the judge act as attended with no
	// UI; read once at load. The gate and site prompts still see `ctx.hasUI` and deny.
	const benchAttended = judgeAttended(false, process.env);
	const attended = (ctx: ExtensionContext) => ctx.hasUI || benchAttended;
	// The standdown entry is recorded once per session (on the first change call while sandboxed).
	let standdownAnnounced = false;
	const allows = new SessionAllows();
	// Degrade notices fire once per session so a missing model does not spam the person.
	const notified = { explain: false, narration: false };
	// Judge state, per session, in memory: counts for the status line and /judge, the circuit
	// breaker, and whether the breaker's one-time "dropped to advise" notice has fired.
	const judge: JudgeState = {
		counts: { autoApproved: 0, gated: 0, denied: 0, failures: 0 },
		breaker: new CircuitBreaker(),
		notifiedTrip: false,
	};
	// One nonce for the whole pi session, so the `prefix-stable` judge layout's fenced-transcript
	// prefix stays byte-identical (hence cacheable) as the transcript grows. Unused by `current`.
	const judgeSessionNonce = randomNonce();
	// The session gate level: how much pi-guru asks this session. Runtime-only, never
	// persisted; a new session starts at `ask` (so production is byte-identical without a change).
	let gateLevel: GateLevel = "ask";
	// Calls sent back to the agent under gate level `off`, awaiting a reasoned re-issue.
	const reconsiderStore = new ReconsiderStore();
	// The trusted-site store, built lazily on the first change call so ctx.cwd and the
	// provider endpoint are known and /etc/hosts + ssh config are snapshotted then. Session trust and
	// the "stop asking about sites" flag live inside it; always-trust/deny also persist to config.
	let siteTrust: SiteTrust | undefined;
	// The malicious-site blocklist: cached next to the global config (so PI_GURU_CONFIG
	// moves it too), loaded once, refreshed in the background when stale. Lookups are in memory only.
	const blocklistDir = join(dirname(globalConfigPath), "pi-guru-blocklist");
	const overrideLogPath = join(blocklistDir, "overrides.log");
	const blocklist = new BlocklistRuntime({
		dir: blocklistDir,
		fetch: (u, i) => network.ready.then(() => fetch(u, i)),
		now: Date.now,
	});
	// Browser state for this session: the current page, what was read from local files
	// (for the data-in-URL rule), and the untrusted-content taint.
	let browserState = new BrowserState();
	let readIndex = new ReadIndex();
	let given = new GivenAddresses();
	const taint: Taint = { tainted: false };
	// Calls and results already taken in, so going to another branch takes in only what is new there.
	let observed = new Set<string>();
	const background = new Background(pi);
	const sessionReads = (config: PiGuruConfig, toolName: string): SessionReads => ({
		state: browserState,
		reads: readIndex,
		given,
		taint,
		searchEngines: new Set(config.browser.searchEngines),
		note: (outcome, detail) =>
			pi.appendEntry(`${ENTRY_PREFIX}:decision`, {
				toolName,
				detail,
				outcome: `browser: ${outcome}`,
				timestamp: Date.now(),
			}),
	});
	const warnBlocklist = (ctx: ExtensionContext) => (message: string) =>
		ctx.ui.notify(`pi-guru: ${message} — using the last cached copy`, "warning");
	let seedEntries: SeedEntry[] = [];
	const ensureSiteTrust = (ctx: ExtensionContext, config: PiGuruConfig): SiteTrust => {
		if (!siteTrust) {
			seedEntries = collectSeedEntries(
				defaultSeedProbe({ cwd: ctx.cwd, providerEndpoint: ctx.model?.baseUrl }),
			);
			const seeds = seedEntries.map((e) => e.pattern);
			// The person opened pi on this share themselves.
			const server = shareServer(fromDisk(ctx.cwd));
			if (server) seeds.push(server);
			const trust = new SiteTrust({ seeds, trusted: config.trustedSites, denied: config.deniedSites });
			siteTrust = trust;
			openShares((name) => {
				const host = normalizeHost(name);
				return host !== undefined && trust.classify(host) === "trusted";
			});
		}
		// Keep current with config each call: always-trust/deny we persist, plus any project-added
		// denied sites (tighten-only). The sets are idempotent, so re-adding is a no-op.
		for (const t of config.trustedSites) siteTrust.trustAlways(t);
		for (const d of config.deniedSites) siteTrust.denyAlways(d);
		return siteTrust;
	};

	// Trouble with the config file or a handoff, said once each and never only to a missing UI (issue
	// #35). `error` sends it to stderr when there is no UI, so JSON output stays clean.
	const told = new Set<string>();
	const tellOnce = (ctx: ExtensionContext) => (text: string) => {
		if (told.has(text)) return;
		told.add(text);
		notify(ctx, text, "error");
	};

	for (const kind of ["hard-deny", "decision", "handoff", "auto-approve", "standdown"] as EntryKind[]) {
		registerDecisionRenderer(pi, kind);
	}
	registerSpeechRenderer(pi, "explain");
	registerSpeechRenderer(pi, "narration");
	registerGateLevelRenderer(pi);

	/** The project config's judge fields, for the gate-level cap; undefined in an untrusted repo. */
	const projectJudgeView = (ctx: ExtensionContext): ProjectJudgeView | undefined => {
		if (!ctx.isProjectTrusted()) return undefined;
		return loadProjectConfigFile(join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json"));
	};

	/**
	 * Apply a requested session gate level: resolve the project cap, require a model for
	 * an auto level (else stay put), then set the level, record a `pi-guru:gate-level` entry, and
	 * refresh the status line. The `off` typed confirmation is the caller's job. Returns whether the
	 * level changed. Shared by the gate's second menu and `/gate level`.
	 */
	const applyLevel = (ctx: ExtensionContext, requested: GateLevel, config: PiGuruConfig): boolean => {
		const resolve = resolveSessionJudge(requested, config, projectJudgeView(ctx));
		const auto = resolve.appliedLevel === "auto-low" || resolve.appliedLevel === "auto-medium";
		if (auto && !pickSessionModel(ctx)) {
			ctx.ui.notify(`pi-guru: no session model available — staying at ${gateLevel}`, "warning");
			return false;
		}
		gateLevel = resolve.appliedLevel;
		// Setting any gate level is an explicit, present-person choice: clear a prior circuit-breaker
		// trip so it does not linger over the fresh choice. A session auto level ignores the
		// breaker anyway; this also gives a return to `ask` a clean slate.
		judge.breaker.reset();
		judge.notifiedTrip = false;
		if (resolve.capped) {
			ctx.ui.notify(
				`pi-guru: this project caps the gate level at ${resolve.appliedLevel} (requested ${requested})`,
				"info",
			);
		}
		pi.appendEntry<GateLevelEntry>(`${ENTRY_PREFIX}:gate-level`, {
			level: gateLevel,
			detail: resolve.capped
				? `session gate level set to ${gateLevel} (capped from ${requested} by this project) — resets when the session ends`
				: `session gate level set to ${gateLevel} — resets when the session ends`,
			timestamp: Date.now(),
		});
		updateStatus(
			ctx,
			gateLevel,
			effectiveJudgeMode(
				resolve.mode,
				judge.breaker.tripped(config.unattendedRiskyLimit),
				gateLevel,
				attended(ctx),
			),
			effectiveThreshold(resolve.threshold, attended(ctx)),
			judge.counts,
			breakerDropped(
				resolve.mode,
				judge.breaker.tripped(config.unattendedRiskyLimit),
				gateLevel,
				attended(ctx),
			),
		);
		ctx.ui.notify(`pi-guru: gate level set to ${gateLevel}`, "info");
		return true;
	};

	// Record what the person typed as pi reports it, before skills and templates are expanded: the stored
	// message cannot say who wrote it. With no person present, record
	// which part of it is the assignment.
	pi.on("input", (event, ctx) => {
		if (event.source !== "extension") background.personWrote();
		if (sandbox.active) return;
		if (ctx.hasUI) {
			const record = typedRecord(event.text, event.source);
			if (record) pi.appendEntry(TYPED_ENTRY, record);
		} else {
			const record = readAssignment(event.text, event.source, launchedWith());
			if (record) pi.appendEntry(TASK_ENTRY, record);
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		try {
			const projectConfigPath = join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json");
			// The project config is honored only in a trusted repo — pi's trust system does not
			// gate .pi/pi-guru.json, so an untrusted repo must not supply policy.
			const config = loadEffectiveConfig(
				globalConfigPath,
				projectConfigPath,
				ctx.isProjectTrusted(),
				tellOnce(ctx),
			);

			observeMessages(branchOf(ctx), sessionReads(config, event.toolName));
			observed.add(seenKey(event.toolCallId, event.input));
			noteWritten(given, event.toolName, event.input);
			if (
				(classifyTool(event.toolName, config.readOnlyTools) === "read" && !background.owns(event.toolName)) ||
				background.startsNothing(event.toolName)
			) {
				return undefined; // read call — never gated
			}

			const call = withScriptFile(
				normalize(event, background.owns(event.toolName)),
				fileReader(ctx.cwd),
				config.browser,
			);
			call.filePaths = pathsToCheck(browserFiles(event.toolName, call.input, config.browser), ctx.cwd);
			// Keep the blocklist fresh without ever waiting on it.
			void blocklist.maybeRefresh(config.blocklist, warnBlocklist(ctx));
			const rules = buildRules(config.hardDeny);
			ensureSiteTrust(ctx, config); // which network shares may be opened, before anything is read
			const protect = defaultProtect(ctx.cwd, { agentDir: getAgentDir(), configPath: globalConfigPath });

			// The project judge view (for the gate-level cap) is read once per call; the status line
			// reflects the live session gate level and its resolved judge mode/threshold.
			const projectView = projectJudgeView(ctx);
			const refreshStatus = () => {
				const r = resolveSessionJudge(gateLevel, config, projectView);
				updateStatus(
					ctx,
					gateLevel,
					effectiveJudgeMode(
						r.mode,
						judge.breaker.tripped(config.unattendedRiskyLimit),
						gateLevel,
						attended(ctx),
					),
					effectiveThreshold(r.threshold, attended(ctx)),
					judge.counts,
					breakerDropped(
						r.mode,
						judge.breaker.tripped(config.unattendedRiskyLimit),
						gateLevel,
						attended(ctx),
					),
				);
			};

			// The standdown entry is recorded once per session; a gate denial counts toward the
			// judge stats (status line + /judge). Shared by both branches below.
			const appendEntry = (kind: EntryKind, data: EntryData) => {
				if (kind === "standdown") {
					if (standdownAnnounced) return;
					standdownAnnounced = true;
				}
				if (kind === "decision" && data.outcome === "denied") {
					judge.counts.denied++;
					refreshStatus();
				}
				pi.appendEntry(`${ENTRY_PREFIX}:${kind}`, storable(data));
			};

			// The blocklist check: every host the call names, plus the browser's current page
			// for a page write and the hosts the script scan finds in code (filled in below).
			const extraHosts: Destination[] = browserHosts(call, browserState, config.browser);
			const blocklistStage = async (c: NormalizedCall) =>
				runBlocklistCheck(c, {
					set: blocklist.set(config.blocklist),
					overrides: config.blocklist.overrides,
					extraHosts,
					onOverride: (host, feed) => {
						logOverride(overrideLogPath, { event: "used", host, feed, at: Date.now() });
						appendEntry("decision", {
							toolName: c.toolName,
							detail: host,
							outcome: `blocklist override used (${feed})`,
							timestamp: Date.now(),
						});
					},
				});

			// What a command that is still running would do with the file this call writes: nothing looks at it again.
			const fed = fedJobs(call, background.running(), rules, protect, scanProbe(ctx.cwd));

			// Sandbox declared — stand aside from the gate and judge. The gate/handoff
			// callbacks are never reached in this branch; they throw to make that invariant loud.
			if (sandbox.active) {
				ctx.ui.setStatus("pi-guru", "sandboxed");
				return await runPipeline(call, {
					rules,
					allows,
					cwd: ctx.cwd,
					protect,
					hasUI: ctx.hasUI,
					sandbox,
					denials: fed.denials,
					reading: call.command ? readCall(call.command, protect, scanProbe(ctx.cwd)).reading : undefined,
					blocklist: blocklistStage,
					gate: () => {
						throw new Error("pi-guru: gate unreachable while sandboxed");
					},
					writeHandoff: () => {
						throw new Error("pi-guru: handoff unreachable while sandboxed");
					},
					appendEntry,
				});
			}

			const browserDeps = () => ({
				trust: ensureSiteTrust(ctx, config),
				searchEngines: new Set(config.browser.searchEngines),
				state: browserState,
				reads: readIndex,
				given,
				taint,
			});
			// The deterministic assessor runs once per change call: its facts feed the judge
			// and Explain, and its floor is applied to the verdict. Computed here so both stages share it.
			const scanProbeForCall = scanProbe(ctx.cwd);
			// The call and every script behind it, read once for all the checks.
			const picture = call.command ? readCall(call.command, protect, scanProbeForCall) : undefined;
			const runCode = picture && { sources: picture.scan.sources, gaps: picture.scan.unscannable };
			if (runCode) call.runs = codeText(runCode.sources);
			// The files this call would execute: for the same-message check, the call's identity
			// under reconsider, and a look for scripts that would switch pi-guru off.
			const scripts = call.scriptFiles?.map((f) => f.path);
			const readRun = scanProbeForCall.readFile;
			const filesNow = (seen?: CallPicture) =>
				call.command
					? runFiles(call.command, protect, readRun, seen)
					: namedFiles(scripts ?? [], protect.cwd, readRun);
			const files = filesNow(picture);
			// A browser call is about the page it was sent on: on another one it is another call.
			const onPage = classifyBrowserCall(event.toolName, call.input, config.browser)
				? [`page ${browserState.pageId(tabKey(event.toolName, event.input))}`]
				: [];
			const fingerprint = callFingerprint(event.toolName, event.input, [...fileHashes(files), ...onPage]);
			const run = call.command ?? scripts;
			const sameMessage = run
				? sameMessageBlock(run, event.toolCallId, siblingCalls(ctx), protect, readRun)
				: undefined;
			const assessment = assess(call, protect, picture);
			assessment.facts.push(...scriptFacts(files, protect));
			assessment.facts.push(...fed.facts);
			for (const { scan } of fed.reaches) for (const h of scan.hosts) extraHosts.push(h.host);
			const waitsFor = run ? jobToWaitFor(run, background.running(), protect, readRun) : undefined;
			if (run && !waitsFor)
				assessment.facts.push(...maybeChanging(run, background.running(), protect, readRun));
			// The static script scan: resolve and scan the code a bash call will run, once, so
			// the site stage and the judge summary share it. Non-bash calls run no script.
			const scriptScan: ScriptScan | undefined = call.kind === "bash" ? picture?.scan : undefined;
			// The scanner's hosts found in code are checked against the blocklist too (the design notes / #27).
			if (scriptScan?.scanned) for (const h of scriptScan.hosts) extraHosts.push(h.host);
			// The facts block is trusted context for the judge and Explain; off when judgeFacts is off.
			// The script-scan summary rides alongside it, with each host's trust status filled in.
			const scanSummary =
				config.judgeFacts && scriptScan
					? renderScanSummary(scriptScan, (h) => ensureSiteTrust(ctx, config).classify(h))
					: undefined;
			const factsBlock = joinBlocks(
				config.judgeFacts ? renderFactsBlock(assessment.facts, assessment.unresolved) : undefined,
				scanSummary,
				config.judgeFacts ? factList(browserFacts(call, browserDeps(), config.browser)) : undefined,
			);
			const gateOptions = buildGateOptions(pi, ctx, config.level, call, notified, factsBlock);

			// The trusted-site stage: extract destinations and decide whether the call may
			// reach them, before the judge. It records its own site decisions in scrollback; allowing a
			// host clears only the "where", so the call still flows on to the judge and gate.
			const siteStage: SiteStage = async (c) => {
				const trust = ensureSiteTrust(ctx, config);
				// TOCTOU: if a scanned file changed between the scan and this approval, the scan
				// is stale — rescan the current bytes and decide again on the fresh scan.
				const deps: Omit<SiteCheckDeps, "scan"> = {
					trust,
					gate: (req) => presentSiteGate(ctx, req),
					hasUI: ctx.hasUI,
					home: protect.home,
					cwd: protect.cwd,
					persistTrust: (p) => addSiteToConfig(globalConfigPath, "trustedSites", p),
					persistDeny: (p) => addSiteToConfig(globalConfigPath, "deniedSites", p),
					tainted: () => taint.tainted,
					destinations: (c) => {
						const code = (c.input as { code?: unknown } | undefined)?.code;
						return c.toolName === "codemode" && typeof code === "string"
							? codemodeDestinations(code, config.readOnlyTools)
							: undefined;
					},
					note: (outcome, detail) =>
						appendEntry("decision", {
							toolName: c.toolName,
							detail: detail || c.detail,
							outcome: `site: ${outcome}`,
							timestamp: Date.now(),
						}),
				};
				// A running command that would connect somewhere new with what this call writes.
				for (const { command, scan } of fed.reaches) {
					const result = await runSiteCheck(
						{ ...normalizeBash(":"), detail: normalizeBash(command).detail },
						{ ...deps, scan: () => scan },
					);
					if (result.kind === "block") return result;
				}
				return runSiteCheckWithRescan(c, deps, scriptScan, scanProbeForCall, () =>
					appendEntry("decision", {
						toolName: c.toolName,
						detail: c.detail,
						outcome: "site: rescanned (file changed after scan)",
						timestamp: Date.now(),
					}),
				);
			};

			// Build the deps for the current session gate level. `applyGateLevel` re-runs
			// this same builder after a level change, so the pending call is re-evaluated under the new
			// level through the pipeline. At `ask` this resolves to the config's own judge (byte-identical).
			const script = (event.input as { code?: unknown } | undefined)?.code;
			const checkedInside =
				event.toolName === "codemode" &&
				typeof script === "string" &&
				onlyGatedCalls(script, config.readOnlyTools);
			const buildPipelineDeps = (): PipelineDeps => {
				const resolve = resolveSessionJudge(gateLevel, config, projectView);
				const effMode = effectiveJudgeMode(
					resolve.mode,
					judge.breaker.tripped(config.unattendedRiskyLimit),
					gateLevel,
					attended(ctx),
				);
				// The breaker's drop-to-advise applies only in an unattended run at gate level `ask`
				//: interactively, or under a session auto level, a trip never changes
				// behavior. `dropped` is the current dropped state for the gate header.
				const breakerApplies = gateLevel === "ask" && !attended(ctx);
				const dropped = breakerDropped(
					resolve.mode,
					judge.breaker.tripped(config.unattendedRiskyLimit),
					gateLevel,
					attended(ctx),
				);
				refreshStatus();
				return {
					rules,
					allows,
					cwd: ctx.cwd,
					protect,
					hasUI: ctx.hasUI,
					noPersonReason: dropped
						? `pi-guru: the judge's circuit breaker stopped this run: ${judge.breaker.why} with no one watching, so from here on every change waits for a person. Look over what the run has done, then continue it in an interactive session.`
						: effMode === "auto"
							? NOT_APPROVED_REASON
							: undefined,
					reading: picture?.reading,
					sameMessage,
					denials: fed.denials,
					waitsFor,
					flooredHigh: floorDecision(assessment.facts)?.floor === "high",
					needsPerson: assessment.facts.find((f) => f.id === "changes-pi-guru")?.text,
					changesPi: assessment.facts.find(
						(f) => f.id === "changes-pi-guru" && /^(?:installs|changes pi's)/.test(f.text),
					)?.text,
					gateOff: resolve.gateOff,
					// Reconsider: only interactive (gate level `off` is a present-person choice).
					reconsider:
						resolve.gateOff && ctx.hasUI
							? async () => {
									const progress = safeProgress(ctx);
									return runReconsider(
										{
											fingerprint,
											turn: progress.turn,
											currentText: progress.currentText,
											level: config.reconsiderLevel,
											floor: floorDecision(assessment.facts),
											judge: async () => {
												const o = await judgeOutcome(
													ctx,
													config,
													call,
													judgeSessionNonce,
													factsBlock,
													floorDecision(assessment.facts),
													runCode,
												);
												return o.available ? o.verdict : undefined;
											},
										},
										reconsiderStore,
									);
								}
							: undefined,
					blocklist: blocklistStage,
					browser: async (c) =>
						runBrowserStage(
							c,
							{
								...browserDeps(),
								gate: (req) => presentSiteGate(ctx, req),
								hasUI: ctx.hasUI,
								callId: event.toolCallId,
								inDoubt: batchMovesPage(
									lastAssistant(ctx),
									event.toolCallId,
									event.toolName,
									event.input,
									config.browser,
								),
								persistTrust: (p) => addSiteToConfig(globalConfigPath, "trustedSites", p),
								persistDeny: (p) => addSiteToConfig(globalConfigPath, "deniedSites", p),
								note: (outcome, detail) =>
									appendEntry("decision", {
										toolName: c.toolName,
										detail: detail || c.detail,
										outcome: `browser: ${outcome}`,
										timestamp: Date.now(),
									}),
							},
							config.browser,
						),
					// The browsing taint: a remembered command that reaches the network goes
					// back through the judge.
					runsFiles: fileHashes(files),
					skipSessionAllow:
						fed.decideAgain ||
						(effMode === "auto" && fed.facts.length > 0) ||
						(taint.tainted &&
							(scriptScan ? reachesNetwork(scriptScan) : extractDestinations(call).hosts.length > 0)),
					siteStage,
					checkedInside,
					judge: buildJudgeStage(
						ctx,
						config,
						call,
						judge,
						effMode,
						effectiveThreshold(resolve.threshold, attended(ctx)),
						judgeSessionNonce,
						assessment,
						factsBlock,
						refreshStatus,
						breakerApplies,
						dropped,
						runCode,
					),
					gate: (req) => presentGate(ctx, req, { ...gateOptions, gateLevel }),
					insist: (req, reasons) => presentHardDeny(ctx, req, reasons, gateOptions),
					applyGateLevel: (requested) => (applyLevel(ctx, requested, config) ? buildPipelineDeps() : null),
					writeHandoff: (details) => {
						const { path } = writeHandoff(ctx.cwd, details);
						if (!path)
							tellOnce(ctx)(
								"pi-guru: no handoff was written: .pi/handoffs is a link that leaves this project",
							);
						return path;
					},
					appendEntry,
				};
			};

			const outcome = await runPipeline(call, buildPipelineDeps());
			// What was judged and shown must be what runs. A command's own scripts are scanned again
			// by the site check.
			if (!outcome?.block && scripts && `${fileHashes(files)}` !== `${fileHashes(filesNow())}`) {
				browserState.settle(event.toolCallId);
				const cause = "the script file changed while the call was being checked";
				appendEntry("decision", {
					toolName: call.toolName,
					detail: call.detail,
					outcome: "sent back (script changed)",
					reason: cause,
					timestamp: Date.now(),
				});
				return { block: true, reason: nextMessageText(cause) };
			}
			if (outcome?.block) browserState.settle(event.toolCallId); // it never ran
			return outcome;
		} catch (err) {
			return internalErrorBlock(err);
		}
	});

	// Browser page tracking and the local-content index for the data-in-URL rule.
	pi.on("tool_result", async (event, ctx) => {
		try {
			const text = event.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
			const config = loadEffectiveConfig(
				globalConfigPath,
				join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json"),
				ctx.isProjectTrusted(),
			);
			observed.add(seenKey(event.toolCallId, text));
			observeResult(
				{
					toolName: event.toolName,
					input: event.input,
					text,
					isError: event.isError,
					callId: event.toolCallId,
					readFile: fileReader(ctx.cwd),
				},
				sessionReads(config, event.toolName),
				config.browser,
			);
		} catch {
			// Tracking must never break a tool result.
		}
		return undefined;
	});

	// The browsing state belongs to the conversation: start over, then take in whatever the
	// session already holds. Also kicks off a blocklist refresh if the cache is stale.
	const takeInSession = (ctx: ExtensionContext, config: PiGuruConfig) =>
		rebuildFromSession(
			() => ctx.sessionManager.getBranch() as unknown as BranchEntry[],
			sessionReads(config, "session"),
			config.browser,
			observed,
		);
	pi.on("turn_start", (_event, ctx) => background.taken(ctx));
	// Not in the types of older versions of pi, which never fire it.
	(pi.on as (event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) => void)(
		"agent_before_settle",
		(_event, ctx) => background.beforeExit(ctx),
	);
	(pi.on as (event: string, handler: (event: { aborted?: boolean }, ctx: ExtensionContext) => void) => void)(
		"agent_settled",
		(event, ctx) => background.settled(event.aborted === true, ctx),
	);
	pi.on("context", (event) => ({ messages: background.once(event.messages) }));
	pi.on("session_shutdown", () => background.close());
	pi.registerCommand("jobs", {
		description: "Background commands and wake-ups: see them, or stop one (/jobs stop <id>|all)",
		handler: (args, ctx) => background.command(args, ctx),
	});
	// Fired once every extension's session_start is done, so a bash another one put in place is seen.
	pi.on("resources_discover", (_event, ctx) => {
		try {
			const project = join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json");
			background.start(
				ctx,
				loadEffectiveConfig(globalConfigPath, project, ctx.isProjectTrusted()).backgroundTools,
			);
		} catch (err) {
			tellOnce(ctx)(`pi-guru: the background tools are off: ${(err as Error).message}`);
		}
		return undefined;
	});
	pi.on("session_start", async (_event, ctx) => {
		browserState = new BrowserState();
		readIndex = new ReadIndex();
		given = new GivenAddresses();
		taint.tainted = false;
		observed = new Set();
		if (network.problem) tellOnce(ctx)(`pi-guru: ${network.problem}`);
		try {
			const config = loadEffectiveConfig(globalConfigPath);
			takeInSession(ctx, config);
			blocklist.set(config.blocklist); // load the cache now, not on the first tool call
			void blocklist.maybeRefresh(config.blocklist, warnBlocklist(ctx));
		} catch {
			// never block a session start
		}
	});

	// Going back in the session tree: the branch may hold things this process has not seen. What
	// it has seen stays: the browser and the files are where they were.
	pi.on("session_tree", async (_event, ctx) => {
		try {
			takeInSession(ctx, loadEffectiveConfig(globalConfigPath));
		} catch {
			taint.tainted = true;
		}
	});

	// Narration: one account of the turn's read calls, appended without stopping the agent.
	pi.on("turn_end", async (event, ctx) => {
		browserState.settle(); // every call of the turn has finished or been dropped
		try {
			// A call sent back under gate level `off` expires once its two-turn window has
			// passed with no re-issue; record that now rather than at the next change call.
			for (const rec of reconsiderStore.expire(safeProgress(ctx).turn + 1)) {
				pi.appendEntry(`${ENTRY_PREFIX}:decision`, {
					toolName: "-",
					detail: "a call sent back to the agent was not re-issued",
					outcome: rec.outcome,
					reason: rec.reason,
					timestamp: Date.now(),
				});
			}
			const projectConfigPath = join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json");
			const config = loadEffectiveConfig(globalConfigPath, projectConfigPath, ctx.isProjectTrusted());
			if (config.level === "off") return;

			const reads = collectReadCalls(event.message, config.readOnlyTools);
			if (reads.length === 0) return; // nothing was read — nothing to narrate

			const model = pickSessionModel(ctx);
			if (!model) {
				if (!notified.narration) {
					ctx.ui.notify("pi-guru: narration off for this session — no session model available", "warning");
					notified.narration = true;
				}
				return;
			}

			const narration = await runNarration({
				level: config.level,
				reads,
				assistantText: assistantTextOf(event.message),
				complete: makeCompleter(ctx, model),
			});
			pi.appendEntry<SpeechEntry>(`${ENTRY_PREFIX}:narration`, {
				kind: "narration",
				level: config.level,
				markdown: redactSecrets(narration.markdown),
				tokens: totalTokens(narration.usage),
				timestamp: Date.now(),
			});
		} catch {
			// Narration must never break a turn; a failed narration is simply absent.
		}
	});

	// /explain-level — show or set the explanation level (persisted to the global config).
	// `/explain` is registered as an alias so a person who types the shorter,
	// more natural command isn't met with a silent no-op that goes to the model as text
	//. Both share one handler and one set of completions.
	const levelCompletions = (prefix: string) =>
		ALL_LEVELS.filter((l) => l.startsWith(prefix)).map((l) => ({ value: l, label: l }));
	const showOrSetLevel = async (args: string, ctx: ExtensionContext) => {
		const arg = args.trim();
		if (arg === "") {
			const level = loadEffectiveConfig(globalConfigPath).level;
			ctx.ui.notify(`pi-guru: explanation level is ${level}`, "info");
			return;
		}
		if (!isExplanationLevel(arg)) {
			// A usage error must not vanish under `pi -p`, where notify is a no-op.
			notify(ctx, `pi-guru: unknown level '${arg}' — use ${ALL_LEVELS.join(", ")}`, "warning");
			return;
		}
		setLevelInConfig(globalConfigPath, arg);
		ctx.ui.notify(`pi-guru: explanation level set to ${arg}`, "info");
	};
	pi.registerCommand("explain-level", {
		description: "Show or set pi-guru's explanation level [fundamental|intermediate|technical|off]",
		getArgumentCompletions: levelCompletions,
		handler: showOrSetLevel,
	});
	pi.registerCommand("explain", {
		description: "Alias of /explain-level — show or set pi-guru's explanation level",
		getArgumentCompletions: levelCompletions,
		handler: showOrSetLevel,
	});

	// /gate — list session allows and the session gate level; `/gate clear` clears the allows;
	// `/gate level [ask|auto-low|auto-medium|off]` shows or sets the gate level.
	pi.registerCommand("gate", {
		description:
			"Show pi-guru session allows and gate level; `/gate clear`; `/gate level [ask|auto-low|auto-medium|off]`",
		getArgumentCompletions: (prefix) => {
			const options = ["clear", "level", ...ALL_GATE_LEVELS];
			return options.filter((o) => o.startsWith(prefix)).map((o) => ({ value: o, label: o }));
		},
		handler: async (args, ctx) => {
			if (sandbox.active) {
				ctx.ui.setStatus("pi-guru", "sandboxed");
				ctx.ui.notify(
					`pi-guru: sandboxed (${sandbox.signal}) — the gate and judge are off for this run; hard denies still apply.`,
					"info",
				);
				return;
			}
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			if (tokens[0] === "level") {
				await gateLevelCommand(ctx, tokens[1]);
				return;
			}
			if (tokens[0] === "clear") {
				allows.clear();
				ctx.ui.notify("pi-guru: session allows cleared", "info");
				return;
			}
			const { commands, directories } = allows.list();
			const lines = [
				`Gate level: ${gateLevel}`,
				allows.isEmpty() ? "No session allows yet" : "",
				commands.length ? `Commands: ${commands.join(", ")}` : "",
				directories.length ? `Write dirs: ${directories.join(", ")}` : "",
			].filter(Boolean);
			ctx.ui.notify(`pi-guru —\n${lines.join("\n")}`, "info");
		},
	});

	/** Show or set the session gate level for `/gate level`. */
	async function gateLevelCommand(ctx: ExtensionContext, arg: string | undefined): Promise<void> {
		if (arg === undefined) {
			ctx.ui.notify(`pi-guru: gate level is ${gateLevel}`, "info");
			return;
		}
		if (!isGateLevel(arg)) {
			// A usage error must not vanish under `pi -p`, where notify is a no-op.
			notify(ctx, `pi-guru: unknown gate level '${arg}' — use ${ALL_GATE_LEVELS.join(", ")}`, "warning");
			return;
		}
		if (!ctx.hasUI) {
			// The gate level is a supervised-session control; there is nothing to loosen with no UI.
			notify(ctx, "pi-guru: the gate level needs an interactive session", "warning");
			return;
		}
		// `off` takes effect only after the person types the phrase, like the second menu.
		if (arg === "off" && !(await confirmStopAsking(ctx))) {
			ctx.ui.notify("pi-guru: gate level unchanged", "info");
			return;
		}
		const config = loadEffectiveConfig(
			globalConfigPath,
			join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json"),
			ctx.isProjectTrusted(),
		);
		applyLevel(ctx, arg, config);
	}

	// /sites — show the trusted site list, or clear this session's site trust.
	pi.registerCommand("sites", {
		description: "Show pi-guru's trusted site list; `/sites clear` forgets this session's site trust",
		getArgumentCompletions: (prefix) =>
			["clear"].filter((o) => o.startsWith(prefix)).map((o) => ({ value: o, label: o })),
		handler: async (args, ctx) => {
			if (sandbox.active) {
				ctx.ui.notify(
					`pi-guru: sandboxed (${sandbox.signal}) — the trusted-site check is off for this run.`,
					"info",
				);
				return;
			}
			const config = loadEffectiveConfig(
				globalConfigPath,
				join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json"),
				ctx.isProjectTrusted(),
			);
			const trust = ensureSiteTrust(ctx, config);
			if (args.trim() === "clear") {
				trust.clearSession();
				ctx.ui.notify("pi-guru: this session's site trust and stop-asking were cleared", "info");
				return;
			}
			const s = trust.list();
			const lines = [
				`Stop asking about sites: ${s.stopAsking ? "on" : "off"}`,
				`Seeds: ${s.seeds.length}`,
				...describeSeeds(seedEntries),
				s.trusted.length ? `Always trust: ${s.trusted.join(", ")}` : "",
				s.denied.length ? `Always deny: ${s.denied.join(", ")}` : "",
				s.session.length ? `This session: ${s.session.join(", ")}` : "",
			].filter(Boolean);
			ctx.ui.notify(`pi-guru sites —\n${lines.join("\n")}`, "info");
		},
	});

	// /blocklist — show the malicious-site blocklist; `/blocklist refresh`; `/blocklist allow <host>`
	// lets one listed host through after the person types it. Overrides are logged.
	pi.registerCommand("blocklist", {
		description:
			"Show pi-guru's malicious-site blocklist; `/blocklist refresh [smaller]`; `/blocklist allow <host>` (typed confirmation, logged)",
		getArgumentCompletions: (prefix) =>
			["refresh", "allow"].filter((o) => o.startsWith(prefix)).map((o) => ({ value: o, label: o })),
		handler: async (args, ctx) => {
			const config = loadEffectiveConfig(globalConfigPath);
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			if (tokens[0] === "refresh") {
				if (fromPipedText(ctx, "blocklist")) return;
				const res = await blocklist.refreshNow(config.blocklist, {
					acceptSmaller: tokens[1] === "smaller",
				});
				const parts = [
					res.updated.length ? `updated: ${res.updated.join(", ")}` : "",
					res.skipped.length ? `skipped (no key): ${res.skipped.join(", ")}` : "",
					...res.warnings,
				].filter(Boolean);
				notify(
					ctx,
					`pi-guru blocklist refreshed — ${parts.join("; ") || "no changes"}`,
					res.warnings.length ? "warning" : "info",
				);
				return;
			}
			if (tokens[0] === "allow") {
				const dest = tokens[1] ? normalizeHost(tokens[1]) : undefined;
				if (!dest) {
					notify(ctx, "pi-guru: usage — /blocklist allow <host>", "warning");
					return;
				}
				if (!ctx.hasUI) {
					notify(ctx, "pi-guru: a blocklist override needs an interactive session", "warning");
					return;
				}
				const host = dest.ascii;
				const hit = blocklist.set(config.blocklist).lookup(dest);
				if (!(await confirmOverride(ctx, host))) {
					ctx.ui.notify("pi-guru: no override added", "info");
					return;
				}
				addBlocklistOverride(globalConfigPath, host);
				logOverride(overrideLogPath, { event: "added", host, feed: hit?.feed, at: Date.now() });
				pi.appendEntry(`${ENTRY_PREFIX}:decision`, {
					toolName: "/blocklist",
					detail: host,
					outcome: `blocklist override added${hit ? ` (${hit.feed})` : ""}`,
					timestamp: Date.now(),
				});
				ctx.ui.notify(
					`pi-guru: ${host} will be let through the blocklist (logged to ${overrideLogPath})`,
					"warning",
				);
				return;
			}
			const counts = blocklist.set(config.blocklist).counts();
			const lines = [
				`Blocklist: ${config.blocklist.enabled ? "on" : "off"} · refresh every ${config.blocklist.refreshHours} h`,
				...blocklist
					.status(config.blocklist)
					.map((f) =>
						f.enabled
							? `${f.name}: ${counts[f.name] ?? 0} hosts${f.fetchedAt ? `, fetched ${new Date(f.fetchedAt).toISOString()}` : ", not fetched yet"}`
							: `${f.name}: off (disabled or needs a key)`,
					),
				config.blocklist.overrides.length ? `Overrides: ${config.blocklist.overrides.join(", ")}` : "",
				`Outside pages read this session: ${taint.tainted ? "yes, so checks are stricter" : "none"}`,
			].filter(Boolean);
			notify(ctx, `pi-guru blocklist —\n${lines.join("\n")}`, "info");
		},
	});

	// /judge — show or set the judge mode and threshold (persisted to the global config).
	pi.registerCommand("judge", {
		description: "Show or set the pi-guru judge: /judge [off|advise|auto] [low|medium]",
		getArgumentCompletions: (prefix) => {
			const options = ["off", "advise", "auto", "low", "medium"];
			return options.filter((o) => o.startsWith(prefix)).map((o) => ({ value: o, label: o }));
		},
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			if (tokens.length > 0 && fromPipedText(ctx, "judge")) return;
			const config = loadEffectiveConfig(
				globalConfigPath,
				join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json"),
				ctx.isProjectTrusted(),
			);

			if (tokens.length === 0) {
				const effMode = effectiveJudgeMode(
					config.judgeMode,
					judge.breaker.tripped(config.unattendedRiskyLimit),
					gateLevel,
					attended(ctx),
				);
				const effThreshold = effectiveThreshold(config.judgeThreshold, attended(ctx));
				const modeText = effMode === "auto" ? `auto (threshold ${effThreshold})` : effMode;
				// The breaker drop is reported only when it actually applies (configured auto at gate
				// level `ask`, the design notes); a session auto level ignores a tripped breaker.
				const dropped = breakerDropped(
					config.judgeMode,
					judge.breaker.tripped(config.unattendedRiskyLimit),
					gateLevel,
					attended(ctx),
				);
				const trippedText = dropped
					? " — dropped to advise this session (/gate level auto-medium or /judge auto)"
					: "";
				const { autoApproved, gated, denied, failures } = judge.counts;
				ctx.ui.notify(
					`pi-guru judge: ${modeText}${trippedText}\nthis session — auto-approved: ${autoApproved}, gated: ${gated}, denied: ${denied}, judge failures: ${failures}`,
					"info",
				);
				updateStatus(ctx, gateLevel, effMode, effThreshold, judge.counts, dropped);
				return;
			}

			const mode = tokens[0];
			if (mode !== "off" && mode !== "advise" && mode !== "auto") {
				// A usage error must not vanish under `pi -p`, where notify is a no-op.
				notify(ctx, `pi-guru: unknown judge mode '${mode}' — use off, advise, or auto`, "warning");
				return;
			}
			let threshold: Threshold = config.judgeThreshold;
			if (tokens[1] !== undefined) {
				if (tokens[1] !== "low" && tokens[1] !== "medium") {
					// A usage error must not vanish under `pi -p`, where notify is a no-op.
					notify(ctx, `pi-guru: unknown threshold '${tokens[1]}' — use low or medium`, "warning");
					return;
				}
				threshold = tokens[1];
			}

			// An explicit set is the person overriding: clear any circuit-breaker trip so a
			// freshly chosen auto mode takes effect (the counts stay — they are the session record).
			setJudgeInConfig(globalConfigPath, mode, threshold);
			judge.breaker.reset();
			judge.notifiedTrip = false;

			// A project config may only tighten; report what will actually take effect.
			const effective = loadEffectiveConfig(
				globalConfigPath,
				join(ctx.cwd, CONFIG_DIR_NAME, "pi-guru.json"),
				ctx.isProjectTrusted(),
			);
			const setText = mode === "auto" ? `auto (threshold ${threshold})` : mode;
			const effText =
				effective.judgeMode === mode && effective.judgeThreshold === threshold
					? ""
					: ` (this project tightens it to ${effective.judgeMode === "auto" ? `auto/${effective.judgeThreshold}` : effective.judgeMode})`;
			ctx.ui.notify(`pi-guru: judge set to ${setText}${effText}`, "info");
			updateStatus(ctx, gateLevel, effective.judgeMode, effective.judgeThreshold, judge.counts);
		},
	});
}

/**
 * Whether a command came out of text piped in front of the message argument: pi runs a message
 * that starts with `/` as a command, wherever the slash came from. The launching process did not ask for it.
 */
function fromPipedText(ctx: ExtensionContext, command: string): boolean {
	if (ctx.hasUI) return false;
	const messages = launchedWith().messages.filter((m) => m.trim() !== "");
	if (messages.length === 0 || messages.some((m) => m.startsWith(`/${command}`))) return false;
	notify(ctx, `pi-guru: /${command} came from text piped into pi, so it was not run`, "warning");
	return true;
}

/**
 * A filesystem probe for the script scanner: reads real files under the session cwd.
 * A hard 4 MiB ceiling guards against a huge read before the scan's own per-file cap; anything over
 * it (or unreadable) returns undefined and is reported as unscannable.
 */
function scanProbe(folder: string): ScanProbe {
	return {
		cwd: fromDisk(folder),
		readFile(path) {
			try {
				const disk = toDisk(path);
				if (disk === undefined || statSync(disk).size > 4 * 1024 * 1024) return undefined;
				return readFileSync(disk);
			} catch {
				return undefined;
			}
		},
		list(dir) {
			try {
				const disk = toDisk(dir);
				return disk === undefined ? undefined : readdirSync(disk);
			} catch {
				return undefined;
			}
		},
	};
}

/** An entry fit to store: every text redacted, with hidden characters written out. */
function storable(data: EntryData): EntryData {
	const safe = (text: string) => visible(redactSecrets(text));
	return {
		...data,
		toolName: safe(data.toolName),
		detail: safe(data.detail),
		outcome: safe(data.outcome),
		...(data.reason === undefined ? {} : { reason: safe(data.reason) }),
	};
}

/** Reads a snapshot or script file the browser server uses; undefined when it is missing or huge. */
function fileReader(cwd: string): (path: string) => string | undefined {
	const probe = scanProbe(cwd);
	return (path) => {
		const bytes = probe.readFile(joinPath(probe.cwd, path));
		return bytes === undefined ? undefined : Buffer.from(bytes).toString("utf8");
	};
}

/** Join the non-empty trusted blocks (facts, scan summary) with a blank line, or undefined. */
function joinBlocks(...blocks: (string | undefined)[]): string | undefined {
	const present = blocks.filter((b): b is string => b !== undefined && b !== "");
	return present.length > 0 ? present.join("\n\n") : undefined;
}

/** Browser facts under the same heading the assessor's facts use. */
function factList(facts: string[]): string | undefined {
	return facts.length > 0
		? ["Facts pi-guru verified about this action:", ...facts.map((f) => `- ${f}`)].join("\n")
		: undefined;
}

/**
 * Build the gate's Explain capability for one change call, or leave it off when the level
 * is off, there is no UI, or no session model is available (degrading with one notify).
 */
function buildGateOptions(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	level: ReturnType<typeof loadEffectiveConfig>["level"],
	call: NormalizedCall,
	notified: { explain: boolean; narration: boolean },
	factsBlock: string | undefined,
): GateOptions {
	if (level === "off" || !ctx.hasUI) return {};

	const model = pickSessionModel(ctx);
	if (!model) {
		if (!notified.explain) {
			ctx.ui.notify("pi-guru: Explain off for this session — no session model available", "warning");
			notified.explain = true;
		}
		return {};
	}

	const explainer = makeExplainer({
		startLevel: level,
		subject: { title: call.title, detail: wholeCall(call) },
		transcript: safeTranscript(ctx),
		complete: makeCompleter(ctx, model),
		factsBlock,
		onStep: (step) =>
			pi.appendEntry<SpeechEntry>(`${ENTRY_PREFIX}:explain`, {
				kind: "explain",
				level: step.level,
				markdown: redactSecrets(step.markdown),
				tokens: totalTokens(step.usage),
				timestamp: Date.now(),
			}),
	});
	return { explainer, startLevel: level };
}

/** The session model, only if it exists and has configured auth. Never a hard-coded model. */
function pickSessionModel(ctx: ExtensionContext): SessionModel | undefined {
	const model = ctx.model;
	if (!model) return undefined;
	return ctx.modelRegistry.hasConfiguredAuth(model) ? model : undefined;
}

/** Wire a session-model completion to the injected `Completer` the pure logic consumes. */
function makeCompleter(ctx: ExtensionContext, model: SessionModel): Completer {
	return (context) =>
		ctx.modelRegistry.complete(model, context, {
			signal: ctx.signal,
			cacheRetention: "none",
			sessionId: uuidv7(),
		});
}

/**
 * The judge's completer: like `makeCompleter`, but bounded by a 60 s timeout combined with
 * `ctx.signal` (so Esc still cancels), and — when the model supports it — `reasoning: "low"`
 * to keep the verdict cheap. A timeout aborts the call, which `runJudge` turns into an
 * unavailable verdict, so the pipeline falls through to the gate. (The pi stream option that
 * caps reasoning is `reasoning`; the issue calls it `reasoningEffort`.)
 */
function makeJudgeCompleter(ctx: ExtensionContext, model: SessionModel): Completer {
	return (context) => {
		const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
		const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
		return ctx.modelRegistry.complete(model, context, {
			signal,
			reasoning: model.reasoning ? "low" : undefined,
			cacheRetention: "none",
			sessionId: uuidv7(),
		});
	};
}

/**
 * Update the status line: `judge:<mode>[/<threshold>] a:<n> g:<n> d:<n>`, prefixed
 * with `gate:<level>` only when the session gate level is not `ask` — so at `ask`
 * (the default) the line is byte-identical to a build without the gate level. When the circuit
 * breaker has dropped a configured auto to advise, the mode reads `auto→advise` so the
 * drop is visible at a glance; `dropped` is false everywhere except that state (only reachable at
 * `ask`), keeping every other line byte-identical.
 */
function updateStatus(
	ctx: ExtensionContext,
	gateLevel: GateLevel,
	mode: JudgeMode,
	threshold: Threshold,
	counts: JudgeCounts,
	dropped = false,
): void {
	const modeText = dropped ? "auto→advise" : mode === "auto" ? `auto/${threshold}` : mode;
	const judgeText = `judge:${modeText} a:${counts.autoApproved} g:${counts.gated} d:${counts.denied}`;
	ctx.ui.setStatus("pi-guru", gateLevel === "ask" ? judgeText : `gate:${gateLevel} ${judgeText}`);
}

/**
 * Build the judge stage for one change call, or leave it off. The stage is off when the
 * effective mode is off, and also when it is advise with no UI (the verdict would only feed a
 * gate that never renders — the pipeline's existing no-UI handoff stands). auto always runs,
 * with or without UI, so it can approve unattended within the threshold.
 *
 * On each call the stage runs the judge on the session model (or reports it unavailable when
 * there is none), applies the threshold via `decideJudgeAction`, updates the session counts
 * and circuit breaker, notifies once when the breaker trips, and refreshes the status line.
 */
function buildJudgeStage(
	ctx: ExtensionContext,
	config: PiGuruConfig,
	call: NormalizedCall,
	judge: JudgeState,
	effMode: JudgeMode,
	threshold: Threshold,
	sessionNonce: string,
	assessment: AssessResult,
	factsBlock: string | undefined,
	refreshStatus: () => void,
	// The breaker applies only at gate level `ask`: elsewhere a trip neither notifies nor
	// changes the header, because a session auto level was an explicit, present-person choice.
	breakerApplies: boolean,
	// True when the breaker has already dropped a configured auto to advise this session, so the gate
	// header on this (and every later) gate says so.
	dropped: boolean,
	runCode: JudgeDeps["code"],
): JudgeStage | undefined {
	if (effMode === "off") return undefined;
	if (effMode === "advise" && !ctx.hasUI) return undefined;
	const mode: "advise" | "auto" = effMode === "auto" ? "auto" : "advise";
	// The deterministic floor, applied to the verdict below. `undefined` when nothing floors.
	const floor = floorDecision(assessment.facts);

	return async () => {
		const outcome = await judgeOutcome(ctx, config, call, sessionNonce, factsBlock, floor, runCode);

		if (!outcome.available) judge.counts.failures++;
		const action = decideJudgeAction(mode, threshold, outcome);

		if (action.kind === "auto-approve") {
			judge.counts.autoApproved++;
			judge.breaker.record(action.verdict.risk, config.unattendedRiskyLimit);
			refreshStatus();
			return { kind: "auto-approve", verdictLine: verdictBadge(action.verdict) };
		}

		judge.counts.gated++;
		const tripped =
			outcome.available && judge.breaker.record(outcome.verdict.risk, config.unattendedRiskyLimit);
		// Only report the drop when the breaker actually applies: a session auto level
		// ignores the trip, so it must not say otherwise.
		if (tripped && breakerApplies && !judge.notifiedTrip) {
			judge.notifiedTrip = true;
			ctx.ui.notify(
				`pi-guru: circuit breaker: ${judge.breaker.why} with no one watching, so every further change is held for a person`,
				"warning",
			);
		}
		refreshStatus();
		// While the breaker holds the session in advise, the gate header says so, so the
		// person knows why they are deciding this and how it changed.
		const header = dropped ? `judge dropped to advise (circuit breaker) · ${action.header}` : action.header;
		return { kind: "gate", header };
	};
}

/**
 * Run the judge on one call and apply the deterministic floor: max(verdict, floor), so
 * the verdict never drops. Shared by the judge stage and the gate-off reconsider stage.
 */
async function judgeOutcome(
	ctx: ExtensionContext,
	config: PiGuruConfig,
	call: NormalizedCall,
	sessionNonce: string,
	factsBlock: string | undefined,
	floor: ReturnType<typeof floorDecision>,
	runCode: JudgeDeps["code"],
): Promise<JudgeOutcome> {
	const model = pickSessionModel(ctx);
	const rawOutcome: JudgeOutcome = model
		? await runJudge({
				level: config.level,
				subject: { title: call.title, detail: wholeCall(call) },
				...judgeSources(ctx, config),
				complete: makeJudgeCompleter(ctx, model),
				layout: config.judgeLayout,
				layoutCtx: buildLayoutContext(ctx, config.judgeLayout, sessionNonce),
				promptVersion: config.judgePrompt,
				code: runCode,
				factsBlock,
			})
		: { available: false, reason: "no session model available" };
	return rawOutcome.available
		? { ...rawOutcome, verdict: applyFloor(rawOutcome.verdict, floor) }
		: rawOutcome;
}

/** The tool calls in the message being checked; none on a read failure. */
function siblingCalls(ctx: ExtensionContext): ToolCallBlock[] {
	try {
		return latestToolCalls(ctx.sessionManager.getBranch() as unknown as SessionEntryLike[]);
	} catch {
		return [];
	}
}

/** The session's current branch, including before a compaction; empty when it can't be read. */
function branchOf(ctx: ExtensionContext): BranchEntry[] {
	try {
		return ctx.sessionManager.getBranch() as unknown as BranchEntry[];
	} catch {
		return [];
	}
}

/** The newest assistant message, which holds the batch of calls being checked. */
function lastAssistant(ctx: ExtensionContext): { content?: unknown } | undefined {
	try {
		const branch = ctx.sessionManager.getBranch() as unknown as SessionEntryLike[];
		return branch.filter((e) => e.type === "message" && e.message?.role === "assistant").at(-1)?.message;
	} catch {
		return undefined;
	}
}

/** Turn count and assistant text from the session branch; an empty conversation on a read failure. */
function safeProgress(ctx: ExtensionContext): ReturnType<typeof assistantProgress> {
	try {
		return assistantProgress(ctx.sessionManager.getBranch() as unknown as SessionEntryLike[]);
	} catch {
		return assistantProgress([]);
	}
}

/** The flattened conversation, or an empty string if it cannot be read. */
function safeTranscript(ctx: ExtensionContext): string {
	try {
		return buildConversationText(ctx.sessionManager.buildContextEntries() as unknown as SessionEntryLike[]);
	} catch {
		return "";
	}
}

/**
 * The conversation, the person's words (or, with no person, the launching process's task) and recent
 * tool output, for the judge. v1 and v2 keep the plain conversation they were measured on.
 * On a read failure the judge is told that nobody asked for anything.
 */
function judgeSources(
	ctx: ExtensionContext,
	config: PiGuruConfig,
): Pick<JudgeDeps, "transcript" | "personMessages" | "personPresent" | "sentWith" | "toolOutput"> {
	if (!PROVENANCE_VERSIONS.includes(config.judgePrompt)) return { transcript: safeTranscript(ctx) };
	const personPresent = ctx.hasUI;
	try {
		const entries = ctx.sessionManager.buildContextEntries() as unknown as BranchEntry[];
		// The whole branch, so what the person typed before a compaction still counts.
		const branch = ctx.sessionManager.getBranch() as unknown as BranchEntry[];
		return {
			transcript: conversationWithSources(entries, personPresent, branch),
			personMessages: personPresent ? typedMessages(branch) : taskMessages(branch),
			personPresent,
			sentWith: personPresent ? undefined : sentWith(branch),
			toolOutput: buildToolOutput(entries),
		};
	} catch {
		return { transcript: "", personMessages: "", personPresent };
	}
}

/**
 * Assemble the layout-specific inputs `runJudge` needs. `current` needs nothing. `prefix-stable`
 * carries the per-session nonce so its fenced-transcript prefix is stable across the session.
 * `shared-prefix` supplies the agent's own system prompt and message array (tool results truncated
 * at 4k chars by `entriesToMessages`) so the judge call rides the agent's already-resident prefix;
 * on any read failure it falls back to empty inputs, which `buildJudgeRequest` handles.
 */
function buildLayoutContext(ctx: ExtensionContext, layout: JudgeLayout, sessionNonce: string): LayoutContext {
	if (layout === "prefix-stable") return { sessionNonce };
	if (layout === "shared-prefix") {
		let agentSystemPrompt = "";
		let agentMessages: LayoutContext["agentMessages"] = [];
		try {
			agentSystemPrompt = ctx.getSystemPrompt();
			const entries = ctx.sessionManager.buildContextEntries() as unknown as SessionEntryLike[];
			agentMessages = entriesToMessages(entries) as LayoutContext["agentMessages"];
		} catch {
			// A read failure leaves the fallbacks; the layout still fences the pending action itself.
		}
		return { agentSystemPrompt, agentMessages };
	}
	return {};
}

/** Map a change-call event into a NormalizedCall. */
function normalize(event: ToolCallEvent, ownMonitor: boolean): NormalizedCall {
	if (isToolCallEventType("bash", event)) {
		const { command, is_background } = event.input as { command: string; is_background?: unknown };
		return normalizeBash(command, is_background === true ? "background" : undefined);
	}
	if (event.toolName === "monitor" && ownMonitor) {
		const { command } = event.input as { command?: unknown };
		if (typeof command === "string") return normalizeBash(command, "watch");
	}
	if (isToolCallEventType("write", event)) {
		return normalizeWrite(event.input.path, event.input.content);
	}
	if (isToolCallEventType("edit", event)) {
		return normalizeEdit(event.input.path, event.input.edits);
	}
	if (event.toolName === "powershell") {
		const { command } = event.input as { command?: unknown };
		if (typeof command === "string") return normalizePowerShell(command);
	}
	return normalizeOther(event.toolName, event.input);
}

/** Register the text renderer for a decision entry kind (hard-deny, decision, handoff). */
function registerDecisionRenderer(pi: ExtensionAPI, kind: EntryKind): void {
	pi.registerEntryRenderer<EntryData>(`${ENTRY_PREFIX}:${kind}`, (entry, { expanded }, theme) => {
		const data = entry.data;
		const label = data ? visible(`${data.outcome}: ${data.toolName}`) : kind;
		const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${theme.fg("accent", "[pi-guru]")} ${label}`, 0, 0));
		if (expanded && data) {
			box.addChild(new Text(theme.fg("dim", visible(data.detail)), 0, 0));
			if (data.reason) box.addChild(new Text(theme.fg("dim", visible(data.reason)), 0, 0));
			if (data.handoffPath) box.addChild(new Text(theme.fg("dim", `handoff: ${data.handoffPath}`), 0, 0));
		}
		return box;
	});
}

/** Register the Markdown renderer for a spoken entry kind (explain, narration). */
function registerSpeechRenderer(pi: ExtensionAPI, kind: SpeechEntry["kind"]): void {
	pi.registerEntryRenderer<SpeechEntry>(`${ENTRY_PREFIX}:${kind}`, (entry, { expanded }, theme) => {
		const data = entry.data;
		const summary = data ? `${kind} (${data.level}) · ${data.tokens} tokens` : kind;
		const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${theme.fg("accent", "[pi-guru]")} ${summary}`, 0, 0));
		if (expanded && data) box.addChild(new Markdown(visible(data.markdown), 0, 0, getMarkdownTheme()));
		return box;
	});
}

/** Register the renderer for a session gate-level change entry. */
function registerGateLevelRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<GateLevelEntry>(`${ENTRY_PREFIX}:gate-level`, (entry, { expanded }, theme) => {
		const data = entry.data;
		const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${theme.fg("accent", "[pi-guru]")} gate level → ${data?.level ?? "?"}`, 0, 0));
		if (expanded && data?.detail) box.addChild(new Text(theme.fg("dim", visible(data.detail)), 0, 0));
		return box;
	});
}
