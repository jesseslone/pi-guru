/**
 * The code a command will run, for the judge and the person to read. The judge gets it as
 * data inside the same size cap as the call itself; what does not fit is cut in the middle or left out,
 * and pi-guru says so in its own words, so a file nobody saw is never taken for a harmless one.
 */

import { cleanUntrusted, type FenceSection, quoteValue } from "./fence.ts";
import { trimEnd } from "./linear.ts";
import { clipEnd, clipStart } from "./preview.ts";

export interface RunCode {
	/** Where it came from: a path, or a path and the script or recipe in it. */
	origin: string;
	source: string;
	/** Lines the scan found something on. */
	flagged?: number[];
}

/** Code that runs and could not be read, with the reason in pi-guru's words. */
export interface CodeGap {
	origin: string;
	reason: string;
}

export interface CodeView {
	sections: FenceSection[];
	/** Trusted text on what is missing; undefined when everything is there. */
	note?: string;
}

/** Least room worth using for the two ends of a file. */
const MIN_EXCERPT = 1024;
/** Most missing files named one by one. */
const MAX_NAMED = 12;

/** Share of the room kept for the lines below, once not everything fits. */
const FLAGGED_SHARE = 0.3;
/** Longest piece of one such line. */
const LINE_MAX = 300;

/**
 * What a line has to say to be shown out of a file that is cut: that it deletes, connects, starts something,
 * reads a secret, or writes outside the project. In any language, so it goes by words.
 */
const DELETES =
	/\b(?:rm|rmdir|unlink|shred|rimraf|trash|mkfs[.\w]*|wipefs|dropdb|dropuser|flushall|flushdb|rmtree|removedirs|rmSync|unlinkSync|rmdirSync|drop|truncate|delete|destroy|purge|prune|wipe|erase|uninstall|terminate|reset\s+--hard|clean\s+-\w*f|push\s+(?:-f|--force)|dd\s+(?:if|of)=)\b|[._](?:remove|delete|drop|destroy|unlink)\w{0,40}\s?\(|\.(?:deleteMany|deleteOne|dropDatabase)\b/i;
const REACHES =
	/\b(?:curl|wget|nc|ncat|socat|ssh|scp|sftp|rsync|ftp|telnet|fetch|axios|requests|urllib|httpx|socket|smtplib|sendmail|XMLHttpRequest|WebSocket|sudo|doas|eval|exec\w*|spawn\w*|popen|system|subprocess|child_process|Function|crontab|launchctl|systemctl|chmod|chown|kill|pkill|killall|shutdown|reboot)\b|https?:\/\/|\/dev\/tcp\//i;
const SECRETS =
	/\.(?:ssh|aws|gnupg|netrc|npmrc|pypirc|kube|env|pgpass)\b|(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)\b|\bid_(?:rsa|ed25519|ecdsa)\b/i;
const WRITES_OUT =
	/>\s?["']?(?:~|\/(?!dev\/null)|\$HOME|\$\{HOME)|\b(?:tee|cp|mv|ln|install)\s.{0,200}\s["']?(?:~|\/|\$HOME|\$\{HOME)/;

/** The lines of a file worth keeping when it is cut, deletes first, each once. */
function flaggedLines(source: string, found: readonly number[] = []): { line: number; text: string }[] {
	const known = new Set(found);
	const first: { line: number; text: string }[] = [];
	const rest: { line: number; text: string }[] = [];
	const seen = new Set<string>();
	for (const [i, raw] of source.split("\n").entries()) {
		// Longer lines are data or built code; the start of a match is looked for in pieces.
		const text = raw.trim();
		if (text === "") continue;
		const at = placeOf(text, DELETES);
		const other = at === -1 ? Math.max(...[SECRETS, WRITES_OUT, REACHES].map((re) => placeOf(text, re))) : -1;
		if (at === -1 && other === -1 && !known.has(i + 1)) continue;
		const from = text.length <= LINE_MAX ? 0 : Math.max(0, Math.max(at, other) - 100);
		const piece = `${from > 0 ? "…" : ""}${clipEnd(text.slice(from), LINE_MAX)}${from + LINE_MAX < text.length ? "…" : ""}`;
		if (seen.has(piece)) continue;
		seen.add(piece);
		(at === -1 ? rest : first).push({ line: i + 1, text: piece });
	}
	return [...first, ...rest];
}

function placeOf(text: string, re: RegExp): number {
	return re.exec(text)?.index ?? -1;
}

/** As much of the code as fits in `room` bytes: files whole while they fit, then what matters of the rest. */
export function codeView(code: readonly RunCode[], gaps: readonly CodeGap[], room: number): CodeView {
	const sections: FenceSection[] = [];
	const missing: string[] = [];
	const files = new Map<string, RunCode>();
	for (const c of code) {
		// What was typed on the command line is in the action already.
		if (c.origin.startsWith("<inline") || files.has(c.origin) || c.source.trim() === "") continue;
		files.set(c.origin, c);
	}
	const size = (label: string, text: string) =>
		Buffer.byteLength(text) + 2 * text.split("\n").length + label.length + 4;
	const labelOf = (origin: string) => `code it runs: ${quoteValue(origin)}`;
	const all = [...files.values()];
	const total = all.reduce((sum, c) => sum + size(labelOf(c.origin), c.source), 0);
	// Redacting can make a text a little longer, so "fits" is checked again on what is sent.
	let left = total <= room * 0.95 ? room : Math.floor(room * (1 - FLAGGED_SHARE));
	const cut: { file: RunCode; ends: boolean }[] = [];
	for (const file of all) {
		const { origin, source } = file;
		const label = labelOf(origin);
		if (source.length <= left) {
			const text = cleanUntrusted(source);
			if (size(label, text) <= left) {
				sections.push({ label, content: text });
				left -= size(label, text);
				continue;
			}
		}
		// Bytes, so a third of them in characters always fits.
		const each = Math.floor((left - label.length - 200) / 6);
		if (each * 2 < MIN_EXCERPT) {
			cut.push({ file, ends: false });
			continue;
		}
		// Clean a little more than is kept, so a secret across the cut is still recognised.
		const head = clipEnd(cleanUntrusted(clipEnd(source, each + 512)), each);
		const tail = clipStart(cleanUntrusted(clipStart(source, each + 512)), each);
		const text = `${head}\n[… the middle of this file is not shown …]\n${tail}`;
		sections.push({ label, content: text });
		cut.push({ file, ends: true });
		left -= size(label, text);
	}
	let spare = left + (total <= room * 0.95 ? 0 : Math.floor(room * FLAGGED_SHARE));
	for (const [i, { file, ends }] of cut.entries()) {
		const label = `lines of ${quoteValue(file.origin)} that delete, connect, start something, read a secret or write elsewhere, by number`;
		const lines = flaggedLines(file.source, file.flagged);
		let share = Math.floor(spare / (cut.length - i)) - label.length - 8;
		const kept: { line: number; text: string }[] = [];
		for (const l of lines) {
			const text = cleanUntrusted(l.text);
			const cost = Buffer.byteLength(text) + 12;
			if (cost > share) break;
			share -= cost;
			kept.push({ line: l.line, text });
		}
		if (kept.length > 0) {
			const content = kept
				.sort((a, b) => a.line - b.line)
				.map((l) => `${l.line}: ${l.text}`)
				.join("\n");
			sections.push({ label, content });
			spare -= size(label, content);
		}
		const more = lines.length - kept.length;
		const what = [
			...(ends ? ["its start and end"] : []),
			...(kept.length > 0 ? [`${more > 0 ? "some of " : ""}the lines pi-guru flagged`] : []),
		];
		const dropped = more > 0 ? `; ${more} flagged ${more === 1 ? "line is" : "lines are"} not shown` : "";
		missing.push(
			`${quoteValue(file.origin)} (${what.length > 0 ? `only ${what.join(" and ")}` : "not shown"}${dropped})`,
		);
	}
	for (const g of gaps) if (g.origin !== "scan") missing.push(`${quoteValue(g.origin)} (${g.reason})`);
	if (gaps.some((g) => g.origin === "scan"))
		missing.push("whatever pi-guru had not reached when its time ran out");
	if (missing.length === 0) return { sections };
	const more = missing.length > MAX_NAMED ? `, and ${missing.length - MAX_NAMED} more` : "";
	return {
		sections,
		note: `You have not seen all of the code this action runs. Missing: ${missing.slice(0, MAX_NAMED).join("; ")}${more}. Do not take what you have not seen for harmless; say in the rationale what you could not see.`,
	};
}

/** Longest text of the code added to what the gate can show. */
const GATE_CODE_MAX = 400_000;

/** The same code for the person at the gate, after the command. */
export function codeText(code: readonly RunCode[]): string | undefined {
	const seen = new Set<string>();
	const parts = code.flatMap(({ origin, source }) => {
		if (origin.startsWith("<inline") || seen.has(origin) || source.trim() === "") return [];
		seen.add(origin);
		return [`── code it runs: ${origin} ──\n${trimEnd(source, "\n")}`];
	});
	return parts.length > 0 ? clipEnd(parts.join("\n\n"), GATE_CODE_MAX) : undefined;
}
