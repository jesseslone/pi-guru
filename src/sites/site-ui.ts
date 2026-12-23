/**
 * The trusted-site prompt: the dialog shown when a change call names an untrusted host,
 * or when its network target cannot be read. It mirrors the gate's look and, for "Stop asking about
 * sites this session", reuses the gate's typed `stop asking` confirmation ({@link confirmStopAsking}).
 *
 * The choices depend on the request:
 *   - a **host**: Allow once · Allow this session · Always trust (host) · [Always trust `*.domain`] ·
 *     Deny · Always deny · Stop asking about sites this session;
 *   - an **unreadable target** ("network target unknown"): Allow once · Deny (stop asking doesn't cover it);
 *   - a **sensitive-file edit** (`/etc/hosts`, ssh config): Allow once · Deny (never grows the set).
 *
 * In TUI mode it renders a `ctx.ui.custom` SelectList; elsewhere it falls back to `ctx.ui.select`.
 * A cancel/esc counts as Deny (fail-safe). `stop-asking` is only returned once the typed phrase is
 * confirmed — the UI loops back to the menu otherwise, like the gate's second menu.
 */

import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, type SelectItem, Text } from "@earendil-works/pi-tui";
import { agentText, dialogText, ownText, PartsView, type TextPart } from "../agent-text.ts";
import { confirmStopAsking, type GateContext } from "../gate-ui.ts";
import { menuSelectList } from "../menu.ts";
import { visibleLine } from "../visible.ts";
import type { SiteGateChoice, SiteGateRequest } from "./site-stage.ts";

interface SiteItem {
	value: SiteGateChoice;
	label: string;
	description?: string;
}

interface SitePrompt {
	title: string;
	/** What the prompt says and shows, by whose words it is. */
	parts: TextPart[];
	items: SiteItem[];
}

/** The prompt's title, detail and choices, with hidden characters written out. */
export function siteGate(req: SiteGateRequest): SitePrompt & { detail: string } {
	const { title, parts, items } = siteGateText(req);
	return { title: visibleLine(title), parts, detail: dialogText(parts), items };
}

/** pi-guru's reason, kept to one line: it can name an argument or a file the agent chose. */
const because = (reason: string) => ownText(visibleLine(reason));
/** The call, and the code that made pi-guru ask. */
const theCall = (req: SiteGateRequest) => [agentText(`${req.toolName}: ${req.detail}`), ...theCode(req)];
const theCode = (req: SiteGateRequest) => (req.snippet ? [ownText(""), agentText(req.snippet)] : []);

function siteGateText(req: SiteGateRequest): SitePrompt {
	if (req.trustFileEdit) {
		return {
			title: `Allow an edit to ${req.trustFileEdit}?`,
			parts: [
				ownText(
					"This file decides where later commands connect or what they run. The edit is allowed once and never grows the trusted set.",
				),
			],
			items: [
				{ value: "allow-once", label: "Allow once", description: "Make this edit, just this once" },
				{ value: "deny", label: "Deny", description: "Don't make the edit" },
			],
		};
	}
	// An obfuscated network target: a host/API hidden behind encoding. This always asks —
	// "stop asking about sites" does not apply — so the menu is allow-once / deny only.
	if (req.obfuscated) {
		return {
			title: "Obfuscated network target",
			parts: [
				because(req.unknownReason ?? "A host or network call in this script was hidden behind encoding."),
				ownText(""),
				...theCall(req),
			],
			items: [
				{ value: "allow-once", label: "Allow once", description: "Run it once anyway" },
				{ value: "deny", label: "Deny", description: "Don't run it" },
			],
		};
	}
	// A browser navigation exception: allow once or deny; it never offers trust.
	if (req.browserException) {
		const items: SiteItem[] = [
			{
				value: "allow-once",
				label: "Allow once",
				description: req.pageWrite ? "Send it once" : "Open this URL once",
			},
			{ value: "deny", label: "Deny", description: req.pageWrite ? "Don't send it" : "Don't open it" },
		];
		if (!req.alwaysAsk) {
			items.push({
				value: "stop-asking",
				label: "Stop asking about sites this session",
				description: "Type to confirm",
			});
		}
		return {
			title: `${req.pageWrite ? "Send this to the page?" : "Open this URL?"} ${req.browserException}`,
			parts: theCall(req),
			items,
		};
	}
	if (!req.host) {
		return {
			title: "Network target unknown",
			parts: [
				because(req.unknownReason ?? "This call can reach the network but its target can't be read."),
				ownText(""),
				...theCall(req),
			],
			items: [
				{ value: "allow-once", label: "Allow once", description: "Run it once anyway" },
				{ value: "deny", label: "Deny", description: "Don't run it" },
			],
		};
	}
	const host =
		req.host.unicode && req.host.unicode !== req.host.ascii
			? `${req.host.ascii} (${req.host.unicode})`
			: req.host.ascii;
	const items: SiteItem[] = [
		{ value: "allow-once", label: "Allow once", description: "This call only" },
		{ value: "allow-session", label: "Allow this session", description: "Trust until the session ends" },
		{ value: "trust-host", label: `Always trust ${req.host.ascii}`, description: "Remember across sessions" },
	];
	if (req.wildcard) {
		items.push({
			value: "trust-wildcard",
			label: `Always trust ${req.wildcard}`,
			description: "The domain and its subdomains",
		});
	}
	items.push(
		{ value: "deny", label: "Deny", description: "Block this call" },
		{ value: "deny-always", label: "Always deny", description: "Add to the always-deny list" },
		{ value: "stop-asking", label: "Stop asking about sites this session", description: "Type to confirm" },
	);
	return {
		title: `Allow a connection to ${host}?`,
		parts: theCall(req),
		items,
	};
}

/** Present the site prompt and return the chosen action (Deny on cancel). */
export async function presentSiteGate(ctx: GateContext, req: SiteGateRequest): Promise<SiteGateChoice> {
	const { title, parts, items } = siteGate(req);
	while (true) {
		const choice =
			ctx.mode === "tui"
				? await presentCustom(ctx, title, parts, items)
				: await presentSelect(ctx, title, parts, items);
		// "Stop asking about sites" takes effect only after the typed confirmation, like the gate.
		if (choice === "stop-asking" && !(await confirmStopAsking(ctx))) continue;
		return choice;
	}
}

async function presentCustom(
	ctx: GateContext,
	title: string,
	parts: TextPart[],
	items: SiteItem[],
): Promise<SiteGateChoice> {
	const selectItems: SelectItem[] = items.map((it) => ({
		value: it.value,
		label: it.label,
		description: it.description,
	}));
	const result = await ctx.ui.custom<SiteGateChoice>((tui, theme, _kb, done) => {
		const list = menuSelectList(selectItems, {
			selectedPrefix: (t) => theme.fg("accent", t),
			selectedText: (t) => theme.fg("accent", t),
			description: (t) => theme.fg("muted", t),
			scrollInfo: (t) => theme.fg("dim", t),
			noMatch: (t) => theme.fg("warning", t),
		});
		list.onSelect = (item) => done(item.value as SiteGateChoice);
		list.onCancel = () => done("deny"); // esc = deny (fail-safe)
		const container = new Container();
		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		container.addChild(new Text(theme.fg("warning", "pi-guru: trusted-site check"), 1, 0));
		container.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
		container.addChild(new PartsView(parts, (t) => theme.fg("muted", t)));
		container.addChild(list);
		container.addChild(new Text(theme.fg("dim", "↑↓ navigate • enter select • esc deny"), 1, 0));
		container.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		return {
			render: (w: number) => container.render(w),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
	return result ?? "deny";
}

async function presentSelect(
	ctx: GateContext,
	title: string,
	parts: TextPart[],
	items: SiteItem[],
): Promise<SiteGateChoice> {
	const labels = items.map((it) => it.label);
	const picked = await ctx.ui.select(
		[`pi-guru: trusted-site check`, "", title, "", dialogText(parts)].join("\n"),
		labels,
	);
	if (picked === undefined) return "deny"; // cancel/timeout = deny (fail-safe)
	return items.find((it) => it.label === picked)?.value ?? "deny";
}
