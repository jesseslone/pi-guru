/**
 * Which browser action a tool call is, from its name and the shape of its arguments.
 *
 * The lists in `defaults.ts` cover the whole tool list of Playwright MCP 0.0.87, read from its source
 * and including the sets that are off by default. A `browser_…` tool on no list is treated as a page
 * write, so a tool added by a later version is checked before anyone has looked at it.
 */

import { isAbsolute, resolve } from "node:path";
import type { BrowserConfig } from "../config.ts";

export type BrowserWrite = "type" | "upload" | "click" | "script";

export type BrowserAction =
	/** Loads a URL, or (without one) goes back, forward or reloads. */
	| { kind: "navigate"; url?: string }
	/** Changes which tab is current. */
	| { kind: "switch" }
	/** `ref` is set only for a plain single click on an element of the snapshot. */
	| { kind: "click"; ref?: string }
	| { kind: "focus" }
	| { kind: "read" }
	/** Reads something a page keeps private (cookies, storage): the judge decides. */
	| { kind: "judge" }
	| { kind: "write"; what: BrowserWrite; url?: string; text?: string; lines?: boolean; submits?: boolean };

/** Element text that marks a click as submitting something. It only ever makes a click stricter. */
const SUBMIT_RE =
	/\b(submit|send|post|publish|sign ?in|log ?in|sign ?up|register|upload|pay|buy|purchase|checkout|check out|confirm|save|share|comment|reply|search|subscribe|delete)\b/i;

/** Coordinate-tool actions that only look. Anything else may click. */
const PASSIVE_COMPUTER_ACTIONS = new Set([
	"screenshot",
	"scroll",
	"scroll_to",
	"wait",
	"zoom",
	"hover",
	"mouse_move",
	"cursor_position",
]);

/** Keys that only scroll. */
const SCROLL_KEY = /^(?:pageup|pagedown|home|end)$/i;
/** Keys that move focus: they type nothing, but arrows can change a chosen option. */
const FOCUS_KEY = /^(?:shift\+)?(?:tab|escape|arrow(?:up|down|left|right))$/i;

const POINTER_TOOL = /browser_(?:click|mouse_click_xy|mouse_down|mouse_up)$/;
export const PRIVATE_READ = /browser_(?:(?:cookie|localstorage|sessionstorage)_(?:list|get)|storage_state)$/i;
const SCRIPT_TOOL = /evaluate|run_code|javascript|batch|browser_route$/;

/** Whether typing or a key press may load another page. */
function submits(args: Record<string, unknown>): boolean {
	if (args.key === " " || /^space$/i.test(String(args.key ?? ""))) return true; // presses a button
	return args.submit === true || /\b(enter|return)\b|[\r\n]/i.test(`${args.key ?? ""}|${args.text ?? ""}`);
}

const record = (input: unknown) =>
	(input && typeof input === "object" ? input : {}) as Record<string, unknown>;

/** pi's own tools, and `codemode`: what they do is known, so no configured pattern makes them browser tools. */
const NEVER_BROWSER = /^(?:bash|read|write|edit|grep|find|ls|codemode)$/i;

/** Classify a tool call as a browser action, or undefined when it is not a browser tool. */
export function classifyBrowserCall(
	toolName: string,
	input: unknown,
	cfg: BrowserConfig,
): BrowserAction | undefined {
	if (NEVER_BROWSER.test(toolName.trim())) return undefined;
	const args = record(input);
	const name = toolName.toLowerCase();
	const url = ["url", "uri", "href"]
		.map((k) => args[k])
		.find((v): v is string => typeof v === "string" && v !== "");
	const cookieHost = /browser_cookie_set$/.test(name) ? String(args.domain ?? "").replace(/^\./, "") : "";
	if (cookieHost) return { kind: "write", what: "type", url: cookieHost, text: textOf(args) };
	if (matchesAny(toolName, cfg.writeTools)) {
		if (name.endsWith("computer")) {
			const action = String(args.action ?? "");
			if (action === "type" || action === "key") {
				return { kind: "write", what: "type", text: textOf(args), submits: submits(args) };
			}
			// Coordinates say nothing about what is under them, so a click is judged.
			return PASSIVE_COMPUTER_ACTIONS.has(action) ? { kind: "read" } : { kind: "click" };
		}
		if (POINTER_TOOL.test(name)) {
			const element = typeof args.element === "string" ? args.element : "";
			return SUBMIT_RE.test(element) ? { kind: "write", what: "click", url } : clickOf(args);
		}
		if (/press_key$/.test(name) && args.text === undefined) {
			if (SCROLL_KEY.test(String(args.key ?? ""))) return { kind: "read" };
			if (FOCUS_KEY.test(String(args.key ?? ""))) return { kind: "focus" };
		}
		const what: BrowserWrite = /upload|browser_drop$/.test(name)
			? "upload"
			: SCRIPT_TOOL.test(name)
				? "script"
				: "type";
		const moves = submits(args) || /dialog|webmcp_call|browser_drop$|select_option$/.test(name);
		return { kind: "write", what, url, text: textOf(args), lines: hasLines(args), submits: moves };
	}
	if (matchesAny(toolName, cfg.navigateTools)) {
		if (url) return { kind: "navigate", url };
		// Without an address it reloads or goes back. Any other argument may be an address by another name.
		const known = /^(?:type|action|direction|timeout|wait_?until|tab_?id|ignore_?cache)$/i;
		const other = Object.entries(args).some(([k, v]) => v !== "" && v != null && !known.test(k));
		return other ? { kind: "judge" } : { kind: "navigate" };
	}
	if (matchesAny(toolName, cfg.readTools)) {
		// A manage tool that opens a page (`browser_tabs` new with a url) is a navigation.
		if (url) return { kind: "navigate", url };
		// Switching, closing or opening a tab changes which page is current.
		if (/tab/i.test(toolName) && /^(select|close|new)$/.test(String(args.action ?? "")))
			return { kind: "switch" };
		return { kind: "read" };
	}
	if (PRIVATE_READ.test(name)) return { kind: "judge" };
	if (/(?:^|[^a-z0-9])browser_\w{1,200}$/.test(name))
		return { kind: "write", what: "type", url, text: textOf(args), submits: true };
	return undefined;
}

/** Whether running this action may leave the browser on another page. */
export function movesPage(action: BrowserAction): boolean {
	switch (action.kind) {
		case "navigate":
		case "switch":
		case "click":
			return true;
		case "write":
			return action.what === "click" || action.what === "script" || action.submits === true;
		default:
			return false;
	}
}

/** A click on one snapshot element, when nothing about it is out of the ordinary. */
function clickOf(args: Record<string, unknown>): BrowserAction {
	const refs = [args.target, args.ref].filter((v): v is string => typeof v === "string");
	const plain = Object.entries(args).every(
		([k, v]) => k === "target" || k === "ref" || k === "element" || (k === "button" && v === "left"),
	);
	return plain && refs.length === 1 ? { kind: "click", ref: refs[0] } : { kind: "click" };
}

/** Arguments that point at the page or label the call, not content sent to it. */
const NOT_CONTENT = new Set(["ref", "target", "element", "name", "type", "action", "selector", "tabId"]);

/** Whether any one text the call sends has several lines. */
function hasLines(args: Record<string, unknown>): boolean {
	const walk = (v: unknown): boolean =>
		typeof v === "string"
			? /[\r\n]/.test(v.trim())
			: v !== null && typeof v === "object" && Object.values(v).some(walk);
	return walk(args);
}

/** Every string the call sends, whatever argument carries it (models invent argument names). */
function textOf(args: Record<string, unknown>): string | undefined {
	const out: string[] = [];
	const walk = (v: unknown) => {
		if (typeof v === "string") out.push(v);
		else if (Array.isArray(v)) v.forEach(walk);
		else if (v && typeof v === "object") {
			for (const [k, x] of Object.entries(v)) if (!NOT_CONTENT.has(k) && !isPathKey(k)) walk(x);
		}
	};
	walk(args);
	return out.length > 0 ? out.join("\n") : undefined;
}

const PATH_KEY =
	/^(?:files?|file_?(?:name|path)s?|paths?|dir|directory|folder|out|output|dest|destination|save_?(?:as|to)|downloads?|traces?|storage_?state)$/i;
const PATH_KEY_SUFFIX = /(?:_(?:path|file|filename|dir)s?|(?<!^x)(?:Path|File|Filename|Dir)s?)$/;

function isPathKey(key: string): boolean {
	return PATH_KEY.test(key) || PATH_KEY_SUFFIX.test(key);
}

export interface BrowserFile {
	path: string;
	use: "read" | "write";
}

const READS_FILE = /upload|browser_drop$|set_storage_state$|run_code|browser_route$/;

/**
 * The files a browser call names. In Playwright MCP a file name given by the caller is resolved against
 * the project folder and overwritten (`resolveClientOutputFile`); with no name the server picks one with
 * a timestamp in its own output directory, which is not listed here.
 */
export function browserFiles(toolName: string, input: unknown, cfg: BrowserConfig): BrowserFile[] {
	if (!classifyBrowserCall(toolName, input, cfg)) return [];
	const name = toolName.toLowerCase();
	const use = READS_FILE.test(name) ? "read" : "write";
	const cookie = /browser_cookie_/.test(name);
	const out: BrowserFile[] = [];
	const walk = (v: unknown, isPath: boolean) => {
		if (typeof v === "string") {
			if (isPath && v !== "") out.push({ path: v, use });
		} else if (Array.isArray(v)) for (const x of v) walk(x, isPath);
		else if (v && typeof v === "object")
			for (const [k, x] of Object.entries(v)) walk(x, isPathKey(k) && !(cookie && k === "path"));
	};
	walk(input, false);
	const action = classifyBrowserCall(toolName, input, cfg);
	if (action?.kind === "write" && action.what === "script") out.push(...scriptFiles(action.text ?? ""));
	return out;
}

/** Files a browser script names outright: Playwright's `path` options, `saveAs` and `setInputFiles`. */
function scriptFiles(script: string): BrowserFile[] {
	// Bounded gaps, so a long run of spaces or brackets is not searched again from every start.
	const text = `["'\`]([^"'\`\\n]{1,4096})["'\`]`;
	const found = (re: string, use: BrowserFile["use"]) =>
		[...script.matchAll(new RegExp(re + text, "g"))].map((m) => ({ path: m[1], use }));
	return [
		...found(`\\bpath["']?\\s{0,20}:\\s{0,100}`, "write"),
		...found("\\bsaveAs\\s{0,20}\\(\\s{0,100}", "write"),
		...found("\\bsetInputFiles\\s{0,20}\\((?:[^),]{0,300},){0,3}\\s{0,100}\\[?\\s{0,100}", "read"),
	];
}

/** Whether the call asks the tool to save something without saying where. */
export function savesSomewhere(input: unknown): boolean {
	return Object.entries(record(input)).some(([k, v]) => v === true && /^(?:save|download)/i.test(k));
}

/** The paths the hard-deny rules look at: as written, and resolved against the session's folder. */
export function pathsToCheck(files: readonly BrowserFile[], cwd: string): string[] {
	return files.flatMap((f) => (isAbsolute(f.path) ? [resolve(f.path)] : [f.path, resolve(cwd, f.path)]));
}

/** Case-insensitive `*` glob match against any pattern. */
export function matchesAny(name: string, patterns: readonly string[]): boolean {
	const n = name.toLowerCase();
	return patterns.some((p) => globRe(p).test(n));
}

function globRe(pattern: string): RegExp {
	const escaped = pattern
		.toLowerCase()
		.split("*")
		.map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${escaped}$`);
}
