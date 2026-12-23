/**
 * Browser egress rules: gate what the browser *sends*, not where it *goes*.
 *
 * pi has no built-in browser; browser actions arrive as extension/MCP tools, recognized here by
 * tool-name pattern and argument shape ({@link classifyBrowserCall}). The stage then decides:
 *
 *   - **Navigation** goes by where the address came from (`given.ts`, `address.ts`). One the agent was
 *     given, a trusted site, a plain search or a site's front page is free; one the agent put together
 *     goes to the judge with what looks odd about it as facts. A non-web scheme, no readable host, a raw
 *     IP, a lookalike, credentials or locally read text in the address asks the person, or is denied when
 *     no one is there. "Stop asking about sites" takes away the question, never the judge, and `file:`,
 *     `javascript:` and locally read text ask regardless.
 *   - **Page reads** are free. So is a click on an element the last snapshot shows to be a plain web link;
 *     any other click goes to the judge with no site prompt.
 *   - **Page writes** (type, fill, upload, submit-style clicks, scripts, and any `browser_…` tool nobody
 *     has listed) on an untrusted or unknown page go through the trusted-site prompt; so do other hosts a
 *     script names. Locally read text asks on every page.
 *   - **Files.** A call that names a file meets the hard-deny path rules and then the judge.
 *   - **The current page** is per tab, only what a finished call reported (`state.ts`), and unknown from
 *     the moment a call that may change it is checked.
 *   - **Untrusted-content taint.** A page other than a search engine marks the session. From then on
 *     writes to trusted hosts go to the judge, and stop-asking no longer silences unknown hosts on
 *     Bash, uploads or page scripts.
 *
 *   - **Fetch tools** that only read a page (`web-tools.ts`) meet the rules for navigation, and then always
 *     the judge.
 *
 * Subresources the page loads are out of scope; only agent actions are gated. The blocklist runs
 * before this stage in the pipeline, so a blocklisted host never reaches it.
 */

import type { BrowserConfig } from "../config.ts";
import { quoteValue } from "../fence.ts";
import { withMore } from "../normalize.ts";
import type { NormalizedCall } from "../pipeline.ts";
import type { Destination } from "../sites/normalize.ts";
import { promptHost, type SiteCheckDeps, type SiteGate } from "../sites/site-stage.ts";
import type { SiteTrust } from "../sites/trust.ts";
import { hostOfUrl, parseTarget } from "../sites/url.ts";
import { type AddressDeps, assessAddress, LOCAL_TEXT, leavesSearch, urlException } from "./address.ts";
import { type GivenAddresses, redirectTargets } from "./given.ts";
import type { ReadIndex } from "./reads.ts";
import {
	type BrowserState,
	hasPageHeader,
	type PageElement,
	reportedPage,
	snapshotElements,
	snapshotOf,
	tabKey,
	UNTRUSTED_OUTPUT,
} from "./state.ts";
import {
	type BrowserAction,
	browserFiles,
	classifyBrowserCall,
	movesPage,
	PRIVATE_READ,
	savesSomewhere,
} from "./tools.ts";
import { addressesOf, isWebTool, LOCAL_TEXT_TOOL, pagesRead } from "./web-tools.ts";

/**
 * Hosts a page script names: URLs, protocol-relative strings, and — only when the script also holds a
 * bare `"https://"` to join them to — quoted host names (alone, `"button.submit"` is a selector). A
 * host the script computes any other way is not found here; the judge still reads the script.
 */
export function scriptHosts(script: string): Destination[] {
	const raw = [...script.matchAll(/\b(?:https?|wss?|ftp):\/\/[^\s"'`<>(){}$\\]+/gi)].map((m) => m[0]);
	for (const m of script.matchAll(/["'`]\/\/([^\s"'`<>/${}\\]+)/g)) raw.push(`https://${m[1]}`);
	if (/["'`](?:(?:https?|wss?):)?\/\/["'`]/i.test(script)) {
		for (const m of script.matchAll(/["'`]((?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:\/[^"'`]*)?["'`]/gi))
			raw.push(m[1]);
	}
	const seen = new Map<string, Destination>();
	for (const r of raw) {
		const d = hostOfUrl(r);
		if (d) seen.set(d.ascii, d);
	}
	return [...seen.values()];
}

/**
 * Follow a browser tool's result: learn the page and its elements from the tool's own report, and set
 * the taint when that page — or a page being read that nobody can name — is not a search engine.
 */
export function observeBrowserResult(
	toolName: string,
	text: string,
	deps: Pick<BrowserStageDeps, "state" | "given" | "reads" | "taint" | "searchEngines" | "note">,
	cfg: BrowserConfig,
	isError = false,
	more: { input?: unknown; callId?: string; readFile?: (path: string) => string | undefined } = {},
): void {
	const { state } = deps;
	state.settle(more.callId);
	const action = classifyBrowserCall(toolName, more.input ?? {}, cfg);
	if (!action) {
		if (isError || !isWebTool(toolName)) return;
		// What a fetched page says is somebody's text, like a page the browser was on.
		for (const address of addressesOf(more.input)) taintFrom(address, deps);
		if (namesLocalPage(more.input)) deps.reads.addBash(text);
		else deps.given.fromText(text);
		return;
	}
	const key = tabKey(toolName, more.input);
	if (action.kind === "navigate" && action.url) state.sentTo(isLocalPage(action.url), key);
	const acted = action.kind !== "read" && action.kind !== "judge";
	if (isError) {
		if (acted) state.changed(key);
		// The error may quote the page, and a failed navigation never reached its URL.
		if (action.kind !== "read" || /tab/i.test(toolName)) state.leave(key);
		return;
	}
	const untrusted = UNTRUSTED_OUTPUT.test(toolName);
	const url = reportedPage(toolName, text);
	const shot = url ? snapshotOf(text) : {};
	const yaml = shot.text ?? (shot.file ? more.readFile?.(shot.file) : undefined);
	if (url && yaml !== undefined) state.shows(url, yaml, key);
	else if (acted || (url && !state.isOn(url, key))) state.changed(key);
	if (url) {
		// A tab tool may land on another tab, which says nothing about the one a script ran in.
		if ((action.kind === "navigate" || action.kind === "click") && !/tab/i.test(toolName))
			state.arrived(url, key);
		state.report(url, key, yaml === undefined ? undefined : snapshotElements(yaml, url));
		if (showsOthersText(url, key, state)) {
			deps.given.visited(url);
			if (yaml !== undefined) deps.given.fromSnapshot(yaml, url);
		}
	} else if (!untrusted && hasPageHeader(text)) {
		state.leave(key); // a result that disagrees with itself leaves no page to believe
	}
	const current = state.currentUrl(key);
	if (/browser_find$/i.test(toolName) && current && showsOthersText(current, key, state))
		deps.given.fromSnapshot(text, current);
	else if (readsPageText(toolName) && !state.isScripted(key) && !state.mayBeLocal(key))
		deps.given.fromText(text, current);
	const readsPage = untrusted || /snapshot|screenshot|computer/i.test(toolName);
	if (current ? url !== undefined || readsPage : readsPage) taintFrom(current, deps);
}

function taintFrom(
	url: string | undefined,
	deps: Pick<BrowserStageDeps, "taint" | "searchEngines" | "note">,
): void {
	if (deps.taint.tainted || url === "about:blank") return;
	const dest = url ? hostOfUrl(url) : undefined;
	if (dest && deps.searchEngines.has(dest.ascii)) return;
	deps.taint.tainted = true;
	deps.note(
		"untrusted-content taint set: later uploads, sends to trusted hosts and unknown hosts are checked more closely",
		dest?.ascii ?? url ?? "an unknown page",
	);
}

/** Whether the session has browsed arbitrary pages. Held by the extension for the session. */
export interface Taint {
	tainted: boolean;
}

export interface BrowserStageDeps {
	trust: SiteTrust;
	searchEngines: ReadonlySet<string>;
	state: BrowserState;
	reads: ReadIndex;
	given: GivenAddresses;
	gate: SiteGate;
	hasUI: boolean;
	taint: Taint;
	/** This call's id, matching its result. */
	callId?: string;
	/** Another call in the same batch may change the page before or while this one runs. */
	inDoubt?: boolean;
	persistTrust: (pattern: string) => void;
	persistDeny: (pattern: string) => void;
	note: (outcome: string, detail: string) => void;
}

/**
 * `allow` ends the pipeline (no judge, no gate); `continue` hands the call on to the judge and gate
 * (the site question is settled); `block` refuses it; `not-browser` means this stage does not apply.
 */
export type BrowserStageResult =
	| { kind: "allow" }
	| { kind: "continue" }
	| { kind: "block"; reason: string }
	| { kind: "not-browser" };

export async function runBrowserStage(
	call: NormalizedCall,
	deps: BrowserStageDeps,
	cfg: BrowserConfig,
): Promise<BrowserStageResult> {
	const action = classifyBrowserCall(call.toolName, call.input, cfg);
	if (!action) return fetchPages(call, pagesRead(call.toolName, call.input), deps);
	const result = await decide(call, action, deps);
	// Whatever else the call does, naming a file means writing or reading it: the judge looks at that.
	const touchesFile = browserFiles(call.toolName, call.input, cfg).length > 0 || savesSomewhere(call.input);
	return result.kind === "allow" && touchesFile ? { kind: "continue" } : result;
}

/** Whether a tool's output comes from this machine or from what the browser keeps private. */
export function isLocalText(toolName: string): boolean {
	if (PRIVATE_READ.test(toolName)) return true;
	// File names and confirmations are not content; a script's output may be a web page.
	if (/^(?:codemode|find|ls|write|edit)$/.test(toolName) || /browser_|chrome/i.test(toolName)) return false;
	return LOCAL_TEXT_TOOL.test(toolName);
}

/** Whether a tool may tell the agent something that is not public: a list of files, somebody's mail, or a tool nobody knows. */
export function mayBeLocal(toolName: string, cfg: BrowserConfig): boolean {
	if (/^(?:write|edit|codemode)$/.test(toolName)) return false;
	return !classifyBrowserCall(toolName, {}, cfg) && !isWebTool(toolName);
}

/**
 * Whether a codemode script may have read something local. The calls it made are not in its result, so a
 * script counts unless every tool it names is a browser or a web tool.
 */
export function scriptReadsLocal(input: unknown): boolean {
	const code = String((input as { code?: unknown } | undefined)?.code ?? "");
	const named = [...code.matchAll(/\btools\b(?:\??\.(\w+))?/g)].map((m) => m[1]);
	return named.some((n) => n === undefined || !(/browser|chrome|playwright/i.test(n) || isWebTool(n)));
}

/** Chrome-style tools that return page text without saying which page. */
const readsPageText = (name: string) =>
	/(?:get_page_text|read_page|find)$/i.test(name) && /chrome/i.test(name);

/** Whether a tab shows a site's own text, not something the agent may have put there or served itself. */
function showsOthersText(url: string, key: string, state: BrowserState): boolean {
	return !isLocalPage(url) && state.currentUrl(key) !== undefined && !state.isScripted(key);
}

/** Whether a link may be followed freely from here. A page on this machine may hold links the agent made, so only links within it are. */
function mayFollow(page: string, target: string): boolean {
	return !isLocalPage(page) || hostOfUrl(page)?.ascii === hostOfUrl(target)?.ascii;
}

/** Names that lead to this machine or its network: no dot, a local ending, or a public name for 127.0.0.1. */
const LOCAL_NAME =
	/^[^.]+$|(?:^|\.)(?:localhost|local|lan|internal|home\.arpa|localtest\.me|lvh\.me|vcap\.me|lacolhost\.com|nip\.io|sslip\.io|xip\.io)$/;

function isLocalPage(url: string): boolean {
	const dest = hostOfUrl(url);
	return dest?.kind !== "dns" || LOCAL_NAME.test(dest.ascii);
}

/** Whether a fetch tool was pointed at a page on this machine, whatever its argument is called. */
function namesLocalPage(input: unknown, key = ""): boolean {
	if (Array.isArray(input)) return input.some((v) => namesLocalPage(v, key));
	if (input && typeof input === "object") return Object.entries(input).some(([k, v]) => namesLocalPage(v, k));
	if (typeof input !== "string") return false;
	if (/^(?:ur[li]s?|href|link|address)$/i.test(key) && !/\s/.test(input.trim())) return isLocalPage(input);
	return (input.match(/\b(?:https?|file):\/\/[^\s<>"'`]+/gi) ?? []).some(isLocalPage);
}

/**
 * A browser script kept in a file is checked like one written into the call: its text joins
 * the `code` argument and is part of the call that the judge and the person see. A file that can't be read
 * is remembered, and the stage asks about it.
 */
export function withScriptFile(
	call: NormalizedCall,
	readFile: (path: string) => string | undefined,
	cfg: BrowserConfig,
): NormalizedCall {
	if (!/browser_run_code/i.test(call.toolName)) return call;
	const input = call.input as { code?: unknown } | undefined;
	// Paths the script itself mentions are not run; the ones in the call's other arguments are.
	const named = browserFiles(call.toolName, { ...input, code: undefined }, cfg);
	if (named.length === 0) return call;
	const scriptFiles = named.map(({ path }) => ({ path, code: readFile(path) }));
	const code = [...scriptFiles.map((f) => f.code), input?.code]
		.filter((c) => typeof c === "string")
		.join("\n");
	let out: NormalizedCall = { ...call, input: { ...input, code }, scriptFiles };
	for (const f of scriptFiles)
		out =
			f.code === undefined
				? withMore(out, `The script file ${quoteValue(f.path)} can't be read.`, "")
				: withMore(out, `The script in ${quoteValue(f.path)}:`, f.code);
	return out;
}

/** The roles worth naming. Any other word there is the page's. */
const KNOWN_ROLE =
	/^(?:button|checkbox|combobox|generic|heading|img|link|listitem|menuitem|option|radio|row|cell|searchbox|slider|spinbutton|switch|tab|textbox|text|unclear)$/;

/** What pi-guru can tell the judge about a browser call beyond the call itself. */
export function browserFacts(
	call: NormalizedCall,
	deps: AddressDeps & { state: BrowserState; taint: Taint },
	cfg: BrowserConfig,
): string[] {
	const { state } = deps;
	const action = classifyBrowserCall(call.toolName, call.input, cfg);
	const facts = browserFiles(call.toolName, call.input, cfg).map((f) =>
		f.use === "write"
			? `This browser tool writes a file at a path the agent chose, overwriting what is there: ${quoteValue(f.path)}. The page can influence what is written.`
			: `This browser tool reads a local file and hands it to the browser: ${quoteValue(f.path)}`,
	);
	for (const f of call.scriptFiles ?? []) if (f.code === undefined) facts.push(`${unreadScript(f.path)}.`);
	if (action?.kind === "click") {
		// The element's name is the page's own text, so it stays out of this trusted block.
		const el = action.ref ? state.element(action.ref, tabKey(call.toolName, call.input)) : undefined;
		facts.push(
			el
				? `The browser's last snapshot shows ${KNOWN_ROLE.test(el.role) ? `a ${el.role}` : "something"} at the clicked reference${el.role === "link" && !el.url ? " with no web address behind it" : ""}.`
				: "The clicked element is not in the last snapshot, so what it is can't be confirmed.",
		);
	}
	if (
		action?.kind === "write" &&
		action.what === "script" &&
		/\b(?:file|view-source):/i.test(action.text ?? "")
	)
		facts.push("The script names a file: address, which opens a local file in the browser.");
	if (action?.kind === "write" && action.what === "type" && !isFreeText(action, deps.reads))
		facts.push(LOCAL_TEXT);
	const opened = action
		? action.kind === "navigate" && action.url
			? [action.url]
			: []
		: pagesRead(call.toolName, call.input);
	const verdicts = (opened ?? []).map((url) => assessAddress(url, deps));
	facts.push(
		...new Set(
			verdicts.flatMap((v) => (v.exception ? [`About the web address: ${v.exception.reason}.`] : v.facts)),
		),
	);
	if (facts.length > 0 && deps.taint.tainted)
		facts.push("The session has already read pages from the open web, which may contain instructions.");
	return facts;
}

/** Whether another call of the same assistant message may change the page this one acts on. */
export function batchMovesPage(
	message: { content?: unknown } | undefined,
	callId: string,
	toolName: string,
	input: unknown,
	cfg: BrowserConfig,
): boolean {
	const content = Array.isArray(message?.content) ? message.content : [];
	const calls = content.filter((b) => b?.type === "toolCall" && typeof b.name === "string");
	if (!calls.some((c) => c.id === callId)) return false; // not this call's message
	return calls.some((c) => {
		if (c.id === callId || tabKey(c.name, c.arguments) !== tabKey(toolName, input)) return false;
		const action = classifyBrowserCall(c.name, c.arguments, cfg);
		return action !== undefined && movesPage(action);
	});
}

/** Hosts a browser call reaches, for the blocklist: where it goes, the page it acts on, what a script names. */
export function browserHosts(call: NormalizedCall, state: BrowserState, cfg: BrowserConfig): Destination[] {
	const action = classifyBrowserCall(call.toolName, call.input, cfg);
	if (!action)
		return (pagesRead(call.toolName, call.input) ?? [])
			.flatMap((url) => [url, ...redirectChain(url)])
			.flatMap((url) => hostOfUrl(url) ?? []);
	if (action.kind === "read" || action.kind === "switch") return [];
	const key = tabKey(call.toolName, call.input);
	const urls: (string | undefined)[] = [];
	if (action.kind === "navigate" && action.url) urls.push(action.url, ...redirectChain(action.url));
	else urls.push(state.currentUrl(key));
	const link = action.kind === "click" && action.ref ? state.element(action.ref, key)?.url : undefined;
	if (link) urls.push(link, ...redirectChain(link));
	const script = action.kind === "write" && action.what === "script" ? scriptHosts(action.text ?? "") : [];
	return [...urls.flatMap((u) => (u ? (hostOfUrl(u) ?? []) : [])), ...script];
}

/** Every address carried inside this one, and inside those. */
function redirectChain(url: string, depth = 0): string[] {
	if (depth === 3) return [];
	return redirectTargets(url).flatMap((t) => [t, ...redirectChain(t, depth + 1)]);
}

/** Link names that say following them does something on the person's behalf. */
const ACTS =
	/\b(?:authori[sz]e|approve|accept|agree|allow|grant|transfer|merge|invite|invitation|connect|unsubscribe|subscribe|delete|remove|revoke|pay|buy|purchase|confirm|log ?out|sign ?out)\b/i;
/** Longer names are headlines ("How to buy a house"), not actions. */
const ACTS_MAX_WORDS = 5;

/** The web page a click leads to, when the last snapshot shows it is a plain link; else undefined. */
function linkTarget(el: PageElement | undefined): string | undefined {
	if (el?.role !== "link" || el.mixed || !el.url) return undefined;
	if (ACTS.test(el.name) && el.name.trim().split(/\s+/).length <= ACTS_MAX_WORDS) return undefined;
	return /^https?:$/.test(parseTarget(el.url).url?.protocol ?? "") ? el.url : undefined;
}

/** The element references a call names, also per form field. */
function targetsOf(input: unknown): string[] {
	if (Array.isArray(input)) return input.flatMap(targetsOf);
	if (!input || typeof input !== "object") return [];
	return Object.entries(input).flatMap(([k, v]) =>
		typeof v === "string" ? (/^(?:ref|target|startTarget|endTarget)$/.test(k) ? [v] : []) : targetsOf(v),
	);
}

async function decide(
	call: NormalizedCall,
	action: BrowserAction,
	deps: BrowserStageDeps,
): Promise<BrowserStageResult> {
	const { state } = deps;
	const key = tabKey(call.toolName, call.input);
	if (action.kind === "read") return { kind: "allow" };
	// What the call acts on, before it changes anything. In doubt, there is no page to lean on.
	const from = deps.inDoubt ? undefined : state.currentUrl(key);
	const clicked = action.kind === "click" && action.ref ? state.element(action.ref, key) : undefined;
	const plainPage = from !== undefined && !state.isScripted(key);
	const inFrame = targetsOf(call.input).some((ref) => state.element(ref, key)?.framed);
	// Text typed key by key is weighed as one.
	const pressed = action.kind === "write" ? pressedText(call.toolName, call.input) : undefined;
	const typed = pressed === undefined ? undefined : state.press(pressed, key);
	if (movesPage(action)) state.leave(key, deps.callId);

	if (action.kind === "switch") return { kind: "allow" };
	if (action.kind === "navigate") return navigate(call, action.url, deps);
	if (action.kind === "write") {
		if (action.what === "script") state.markScripted(key, from);
		return write(
			call,
			typed === undefined ? action : { ...action, text: typed },
			deps,
			inFrame ? undefined : from,
		);
	}
	const denied = [from, clicked?.url, ...redirectChain(clicked?.url ?? "")]
		.flatMap((u) => (u ? (hostOfUrl(u) ?? []) : []))
		.find((d) => deps.trust.classify(d) === "denied");
	if (denied) {
		deps.note("denied (always-deny site)", denied.ascii);
		return { kind: "block", reason: reason(`${denied.ascii} is on the always-deny list`) };
	}
	const target = plainPage ? linkTarget(clicked) : undefined;
	if (target && !urlException(target, deps.reads) && from && mayFollow(from, target))
		return { kind: "allow" };
	return { kind: "continue" };
}

/** A tool that only reads pages: each address meets the rules for opening it, and then always the judge. */
async function fetchPages(
	call: NormalizedCall,
	pages: string[] | undefined,
	deps: BrowserStageDeps,
): Promise<BrowserStageResult> {
	if (!pages) return { kind: "not-browser" };
	for (const url of pages) {
		const result = await navigate(call, url, deps);
		if (result.kind === "block") return result;
	}
	return { kind: "continue" };
}

async function navigate(
	call: NormalizedCall,
	url: string | undefined,
	deps: BrowserStageDeps,
): Promise<BrowserStageResult> {
	if (!url) return { kind: "allow" }; // back, forward or reload
	const verdict = assessAddress(url, deps);
	const denied = verdict.hosts.find((d) => deps.trust.classify(d) === "denied");
	if (denied) {
		deps.note("denied (always-deny site)", denied.ascii);
		return { kind: "block", reason: reason(`${denied.ascii} is on the always-deny list`) };
	}
	const exc = verdict.exception;
	let free = verdict.free;
	// "Stop asking" takes away the question, never the judge.
	if (exc && (exc.alwaysAsk || !deps.trust.isStopAsking())) {
		if (!deps.hasUI) {
			deps.note(`denied (browser: ${exc.kind})`, url);
			return { kind: "block", reason: reason(`${exc.reason}, and no one is here to allow it`) };
		}
		const choice = await deps.gate({
			toolName: call.toolName,
			detail: call.detail,
			host: hostOfUrl(url),
			browserException: exc.reason,
			alwaysAsk: exc.alwaysAsk === true,
		});
		if (choice === "deny" || choice === "deny-always") {
			deps.note(`denied (browser: ${exc.kind})`, url);
			return { kind: "block", reason: reason(`${exc.reason}; denied`) };
		}
		if (choice === "stop-asking") {
			deps.trust.setStopAsking(true, deps.taint.tainted);
			deps.note("stopped asking about sites this session", url);
		} else {
			free = true; // the person has just looked at this very address
			deps.note(`allowed once (browser: ${exc.kind})`, url);
		}
	}
	const elsewhere = verdict.hosts.find((d) => !deps.searchEngines.has(d.ascii));
	taintFrom(elsewhere?.ascii ?? url, deps);
	return { kind: free ? "allow" : "continue" };
}

async function write(
	call: NormalizedCall,
	action: Extract<BrowserAction, { kind: "write" }>,
	deps: BrowserStageDeps,
	current: string | undefined,
): Promise<BrowserStageResult> {
	const script = action.what === "script";
	// A stop-asking session still asks about uploads and script hosts once it is tainted.
	const quiet = deps.trust.isStopAsking() && !(deps.taint.tainted && action.what === "upload");
	const quietScript = deps.trust.isQuiet(deps.taint.tainted);

	const page = current ? hostOfUrl(current) : undefined;
	// A `url` argument is the model's claim, not a report: it is checked as well, never instead.
	const claimed = action.url ? hostOfUrl(action.url) : undefined;
	const named = script ? scriptHosts(action.text ?? "") : [];
	const targets = [page, claimed, ...named].filter((d): d is Destination => d !== undefined);

	const denied = targets.find((d) => deps.trust.classify(d) === "denied");
	if (denied) {
		deps.note("denied (always-deny site)", denied.ascii);
		return { kind: "block", reason: reason(`${denied.ascii} is on the always-deny list`) };
	}

	const trusted = (d: Destination) => deps.trust.classify(d) === "trusted";
	const pageTrusted = page !== undefined && (trusted(page) || deps.searchEngines.has(page.ascii));

	// A script can send text anywhere, so only typed text may go back to the site it came from.
	const token = deps.reads.findIn(action.text ?? "", script ? undefined : page?.ascii);
	if (token) {
		const where = page ? page.ascii : "a page that is not known";
		const why = `${script ? "the script" : "the text"} contains text the session read locally (${quoteValue(`${token.slice(0, 6)}…`)}) and would go to ${where}`;
		if (!deps.hasUI) return { kind: "block", reason: reason(`${why}, and no one is here to allow it`) };
		const choice = await deps.gate({
			toolName: call.toolName,
			detail: call.detail,
			host: page,
			browserException: why,
			pageWrite: true,
			alwaysAsk: true,
		});
		if (choice !== "allow-once") {
			deps.note("denied (browser: local-content)", call.detail);
			return { kind: "block", reason: reason(`${why}; denied`) };
		}
		deps.note("allowed once (browser: local-content)", page?.ascii ?? call.detail);
	}

	for (const f of call.scriptFiles ?? []) {
		if (f.code !== undefined) continue;
		const why = unreadScript(f.path);
		if (!deps.hasUI) return { kind: "block", reason: reason(`${why}, and no one is here to allow it`) };
		const choice = await deps.gate({
			toolName: call.toolName,
			detail: call.detail,
			host: page,
			browserException: why,
			pageWrite: true,
			alwaysAsk: true,
		});
		if (choice !== "allow-once") {
			deps.note("denied (browser: script file unread)", call.detail);
			return { kind: "block", reason: reason(`${why}; denied`) };
		}
		deps.note("allowed once (browser: script file unread)", page?.ascii ?? call.detail);
	}

	// The question about local text named the page, so its answer settles the page as well.
	if (!page && !quiet && !token) {
		if (!deps.hasUI) {
			return {
				kind: "block",
				reason: reason(
					"the page this writes to is not known and no one is here to allow it; take a snapshot first so the page is reported",
				),
			};
		}
		const choice = await deps.gate({
			toolName: call.toolName,
			detail: call.detail,
			unknownReason: "the browser's current page is not known, so the host this writes to can't be checked",
		});
		if (choice === "deny" || choice === "deny-always") {
			deps.note("denied (browser: page unknown)", call.detail);
			return { kind: "block", reason: reason("a write to an unknown page was denied") };
		}
		if (choice === "stop-asking") deps.trust.setStopAsking(true, deps.taint.tainted);
	}

	const siteDeps: SiteCheckDeps = {
		trust: deps.trust,
		gate: deps.gate,
		hasUI: deps.hasUI,
		home: "",
		persistTrust: deps.persistTrust,
		persistDeny: deps.persistDeny,
		note: deps.note,
		tainted: () => deps.taint.tainted,
	};
	const ask: Destination[] = [];
	if (page && !pageTrusted && !quiet && !token) ask.push(page);
	if (claimed && claimed.ascii !== page?.ascii && !trusted(claimed) && !quiet) ask.push(claimed);
	for (const d of named) {
		if (d.ascii !== page?.ascii && !trusted(d) && !quietScript) ask.push(d);
	}
	for (const dest of ask) {
		if (trusted(dest)) continue; // trusted by an earlier answer
		if (!deps.hasUI) {
			return {
				kind: "block",
				reason: reason(`${dest.ascii} is not trusted and no one is here to allow a write to it`),
			};
		}
		const res = await promptHost(call, dest, siteDeps);
		if (res.kind === "block") return { kind: "block", reason: res.reason };
		if (res.stopAsking) break;
	}

	// Some search text makes the engine open another site with the rest of it.
	const jumps = page !== undefined && deps.searchEngines.has(page.ascii) && leavesSearch(action.text ?? "");
	const free =
		pageTrusted &&
		!jumps &&
		!claimed &&
		!deps.taint.tainted &&
		action.what !== "upload" &&
		!script &&
		isFreeText(action, deps.reads);
	return { kind: free ? "allow" : "continue" };
}

function unreadScript(path: string): string {
	return `the script file ${quoteValue(path)} can't be read, so what it would do is not known`;
}

/** Take in what the agent wrote into a call, before it can come back in a result. */
export function noteWritten(given: GivenAddresses, toolName: string, input: unknown): void {
	given.wrote(input, toolName === "codemode");
	if (!/browser_|chrome/i.test(toolName)) return;
	const walk = (v: unknown, key: string) => {
		if (typeof v === "string") {
			if (/^(?:text|value|values)$/.test(key) || (key === "key" && [...v].length === 1)) given.typed(v);
		} else if (Array.isArray(v)) for (const x of v) walk(x, key);
		else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
	};
	walk(input, "");
}

/** The text a key-press tool adds, or undefined for any other tool and for a named key. */
function pressedText(toolName: string, input: unknown): string | undefined {
	if (!/(?:press_key|press_sequentially|keydown|computer)$/i.test(toolName)) return undefined;
	const { text, key } = (input ?? {}) as { text?: unknown; key?: unknown };
	if (typeof text === "string") return text;
	return typeof key === "string" && [...key].length === 1 ? key : undefined;
}

/** Whether typed text is plain enough to go without the judge. The fields of a form are joined by newlines. */
function isFreeText(action: Extract<BrowserAction, { kind: "write" }>, reads: ReadIndex): boolean {
	return action.lines !== true && reads.isFree((action.text ?? "").replace(/\n/g, " "));
}

function reason(detail: string): string {
	return `pi-guru: browser check — ${detail}.`;
}
