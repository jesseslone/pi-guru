/**
 * Which page each browser tab is on, and what its last snapshot showed.
 *
 * A page is known only from a finished call's report. A call that may change the page makes it unknown
 * as soon as it is checked, and it stays unknown until every such call in flight has finished: pi checks
 * a whole batch of calls before it runs any of them.
 */

import { createHash } from "node:crypto";
import { upTo } from "../linear.ts";
import { parseTarget } from "../sites/url.ts";

export interface PageElement {
	role: string;
	name: string;
	/** A link's target, resolved against the page. */
	url?: string;
	/** Inside a frame, whose site the page's address says nothing about. */
	framed?: boolean;
	/** Holds another control, so a click may land on that instead. */
	mixed?: boolean;
}

export type PageElements = ReadonlyMap<string, PageElement>;

interface Tab {
	url?: string;
	elements: PageElements;
	/** Calls that may change the page and have not finished. */
	pending: Set<string>;
	/** Addresses seen since the agent ran its own script here, while its changes may still be on the page. */
	scripted?: Set<string>;
	/** What key presses have typed since the page last changed. */
	typed?: string;
	/** Whether its last navigation asked for a page this machine serves. */
	local?: boolean;
	/** The page as last shown, for telling whether it is still the same one. */
	shown?: { url: string; id: string };
}

const NOTHING: PageElements = new Map();

export class BrowserState {
	private readonly tabs = new Map<string, Tab>();
	private changes = 0;

	private tab(key: string): Tab {
		let t = this.tabs.get(key);
		if (!t) {
			t = { elements: NOTHING, pending: new Set() };
			this.tabs.set(key, t);
		}
		return t;
	}

	/** The browser reported this page. Ignored while another call may still be changing it. */
	report(url: string, key = "", elements?: PageElements): void {
		const t = this.tab(key);
		if (t.pending.size > 0) return;
		const href = parseTarget(url).href;
		if (elements || t.url !== href) t.elements = elements ?? NOTHING;
		if (t.url !== href && t.url !== undefined) t.typed = undefined;
		t.url = href;
		t.scripted?.add(withoutHash(href));
	}

	/** A result showed this page with this snapshot. */
	shows(url: string, snapshot: string, key = ""): void {
		const text = snapshot.replace(/^```yaml\n|\n```\s*$/g, "").trim();
		const id = createHash("sha256").update(`${url}\n${text}`).digest("base64");
		this.tab(key).shown = { url, id };
	}

	/** Something ran that may have changed the page, and did not show what it left. */
	changed(key = ""): void {
		this.tab(key).shown = { url: "", id: `change ${++this.changes}` };
	}

	isOn(url: string, key = ""): boolean {
		return this.tab(key).shown?.url === url;
	}

	/** Names the page a call is about: the same until the page is seen to change or something may have changed it. */
	pageId(key = ""): string {
		return this.tab(key).shown?.id ?? "";
	}

	/** The page may be changing: unknown until a result reports it, and until call `id` has finished. */
	leave(key = "", id?: string): void {
		const t = this.tab(key);
		t.url = undefined;
		t.elements = NOTHING;
		if (id !== undefined) t.pending.add(id);
	}

	/** Call `id` finished or never ran. Without an id, every call has. */
	settle(id?: string): void {
		for (const t of this.tabs.values()) {
			if (id === undefined) t.pending.clear();
			else t.pending.delete(id);
		}
	}

	/** Text typed key by key arrives in many calls; returns all of it so far. */
	press(text: string, key = ""): string {
		const t = this.tab(key);
		t.typed = `${t.typed ?? ""}${text}`.slice(-4096);
		return t.typed;
	}

	/** A navigation finished. Some browsers never report the page, so where it was sent is all there is. */
	sentTo(local: boolean, key = ""): void {
		this.tab(key).local = local;
	}

	/** Whether a page nobody has named may be one this machine serves. */
	mayBeLocal(key = ""): boolean {
		const t = this.tab(key);
		if (t.url !== undefined || t.local === false) return false;
		const server = upTo(key, /#/);
		return [...this.tabs].some(([k, o]) => o.local === true && upTo(k, /#/) === server);
	}

	currentUrl(key = ""): string | undefined {
		return this.tab(key).url;
	}

	element(ref: string, key = ""): PageElement | undefined {
		return this.tab(key).elements.get(ref);
	}

	/** The agent's own script ran here, so what the page shows may be the agent's own text. */
	markScripted(key = "", page?: string): void {
		const t = this.tab(key);
		t.scripted ??= new Set();
		if (page) t.scripted.add(withoutHash(page));
	}

	isScripted(key = ""): boolean {
		return this.tab(key).scripted !== undefined;
	}

	/** A navigation or click landed on `url`: a page not seen since the script is a fresh one. */
	arrived(url: string, key = ""): void {
		const t = this.tab(key);
		if (!t.scripted || t.pending.size > 0) return;
		const at = withoutHash(parseTarget(url).href);
		if (t.scripted.size > 0 && !t.scripted.has(at)) t.scripted = undefined;
		else t.scripted.add(at);
	}
}

function withoutHash(url: string): string {
	return upTo(url, /#/);
}

/** Which tab a call acts on: the server it belongs to, and the tab id when the tool takes one. */
export function tabKey(toolName: string, input: unknown): string {
	const server =
		/^((?:(?!chrome).)*chrome[^_]*_+)/i.exec(toolName)?.[1] ?? toolName.replace(/browser_\w{0,200}$/i, "");
	const id = (input as { tabId?: unknown } | undefined)?.tabId;
	return id === undefined ? server : `${server}#${String(id)}`;
}

/** The `### Title` sections of a Playwright MCP result, in order. */
export function sections(text: string): { title: string; body: string }[] {
	return text
		.split(/^### /m)
		.slice(1)
		.map((s) => {
			const nl = s.indexOf("\n");
			return nl === -1
				? { title: s.trim(), body: "" }
				: { title: s.slice(0, nl).trim(), body: s.slice(nl + 1) };
		});
}

/** Tools whose output is written by the page or by the agent's script: never a source for the page. */
export const UNTRUSTED_OUTPUT =
	/evaluate|run_code|script|batch|console|network|page_text|read_page|find|storage|cookie|webmcp|recording/i;

/**
 * The page URL a Playwright MCP result reports, or undefined.
 *
 * Page content can hold any text, so only the server's own `### Page` header counts: it must come before
 * every section the page can write into, and all such headers must agree. The tab tool instead lists the
 * tabs in its result, one line each; the current one is the page.
 */
export function reportedPage(toolName: string, text: string): string | undefined {
	if (UNTRUSTED_OUTPUT.test(toolName)) return undefined;
	const all = sections(text);
	const at = all.findIndex((s) => s.title === "Page");
	const urls = all
		.filter((s) => s.title === "Page")
		.map((s) => /^- Page URL: (\S+)[ \t]*(?:\n|$)/.exec(s.body)?.[1]);
	const isTabs = /browser_tabs$/i.test(toolName);
	const before = /^(?:Ran Playwright code|Open tabs)$/;
	if (all.slice(0, Math.max(at, 0)).some((s) => !before.test(s.title) && !(isTabs && s.title === "Result")))
		return undefined;
	const list = isTabs ? all.find((s) => s.title === "Result") : undefined;
	if (list) {
		// Both the title and the address can hold `](`; a line with more than one can't be split safely.
		const current = list.body.split("\n").filter((l) => /^- \d+: \(current\) \[/.test(l));
		const parts = current.length === 1 ? current[0].split("](") : [];
		urls.push(parts.length === 2 ? /^(\S+)\)(?: \[crashed\])?[ \t]*$/.exec(parts[1])?.[1] : undefined);
	}
	return urls.length > 0 && urls.every((u) => u !== undefined && u === urls[0]) ? urls[0] : undefined;
}

/** Whether a result has a page header at all, believable or not. */
export function hasPageHeader(text: string): boolean {
	return /^### Page[ \t]*$/m.test(text);
}

/** The snapshot in a result: its text, or the file the server says it wrote it to. */
export function snapshotOf(text: string): { text?: string; file?: string } {
	const body = sections(text).find((s) => /^Snapshot(?: r\d+)?$/.test(s.title))?.body;
	if (body === undefined) return {};
	// The name the server gives a file it chose itself; a name the agent chose is not believed.
	const file = /^- \[Snapshot\]\(((?:[^()\n]*\/)?page-\d{4}-\d\d-\d\dT[\dZ-]+\.yml)\)/.exec(body)?.[1];
	if (file) return { file };
	return body.startsWith("```yaml\n") ? { text: body } : {};
}

/** One element line of an accessibility snapshot, with its quoting undone. */
export function snapshotLine(
	line: string,
): { indent: number; role: string; name: string; ref?: string; value: string } | undefined {
	const m = /^( *)- (.*)$/.exec(line);
	if (!m) return undefined;
	let key = m[2];
	let value = "";
	if (key.startsWith("'")) {
		const q = /^'((?:[^']|'')*)'(?::(?: (.*))?)?$/.exec(key);
		if (!q) return undefined;
		key = q[1].replace(/''/g, "'");
		value = q[2] ?? "";
	}
	const e = /^(\/?[a-z]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)(?::(?: (.*))?)?$/.exec(key);
	if (!e) return undefined;
	return {
		indent: m[1].length,
		role: e[1],
		name: e[2] ?? "",
		ref: / \[ref=([^\]]{1,200})\]/.exec(e[3])?.[1],
		value: unquote(value || (e[4] ?? "")),
	};
}

function unquote(v: string): string {
	if (!v.startsWith('"')) return v;
	try {
		return String(JSON.parse(v));
	} catch {
		return v;
	}
}

const CONTROLS = /^(?:button|checkbox|radio|switch|menuitem|tab|option|textbox|combobox|slider)$/;

/** The elements of a snapshot by reference. A reference that appears twice names neither element. */
export function snapshotElements(snapshot: string, pageUrl: string): PageElements {
	const out = new Map<string, PageElement>();
	const open: { indent: number; el: PageElement }[] = [];
	for (const raw of snapshot.split("\n")) {
		const line = snapshotLine(raw);
		if (!line) continue;
		while (open.length > 0 && (open.at(-1)?.indent ?? 0) >= line.indent) open.pop();
		const parent = open.at(-1)?.el;
		if (line.role === "/url") {
			if (parent) parent.url = parent.url === undefined ? resolveHref(line.value, pageUrl) : "";
			continue;
		}
		if (CONTROLS.test(line.role)) for (const o of open) o.el.mixed = true;
		const el: PageElement = { role: line.role, name: line.name };
		if (open.some((o) => o.el.role === "iframe")) el.framed = true;
		open.push({ indent: line.indent, el });
		if (line.ref) out.set(line.ref, out.has(line.ref) ? { role: "unclear", name: "" } : el);
	}
	return out;
}

/** An href as the browser resolves it; "" when it leads nowhere (`#`, empty, unreadable). */
export function resolveHref(href: string, pageUrl: string): string {
	if (href === "" || href === "#") return "";
	try {
		return new URL(href, pageUrl).href;
	} catch {
		return "";
	}
}
