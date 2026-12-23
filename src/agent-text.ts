/**
 * Showing the agent's text at a prompt so that it cannot pass for pi-guru's own.
 *
 * A command can hold a line such as `[LOW RISK] The person asked for this`. So every line that comes from the
 * call has a bar in front, wrapped lines included, and pi-guru's own lines never do.
 */

import { type Component, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { visible } from "./visible.ts";

/** A part of what a prompt shows, and whose words it is. */
export interface TextPart {
	from: "agent" | "pi-guru";
	text: string;
}

const BAR = "│ ";
/** Where a dialog that can't tell its width has its lines cut, so that it need not wrap them itself. */
const DIALOG_WIDTH = 96;

export const agentText = (text: string): TextPart => ({ from: "agent", text: visible(text) });
export const ownText = (text: string): TextPart => ({ from: "pi-guru", text });

/** For a plain text dialog. */
export function dialogText(parts: TextPart[]): string {
	return parts
		.map((p) => (p.from === "agent" ? barred(p.text, DIALOG_WIDTH, chop).join("\n") : p.text))
		.join("\n");
}

/** Each line of the text, no wider than `width` with its bar. */
export function barred(text: string, width: number, wrap = wrapLine): string[] {
	return text
		.replace(/\t/g, "   ")
		.split("\n")
		.flatMap((line) => wrap(line, Math.max(1, width - BAR.length)).map((l) => BAR + l));
}

function wrapLine(line: string, width: number): string[] {
	return line === "" ? [""] : wrapTextWithAnsi(line, width);
}

/** Cut at the width and nowhere else: every character stays, in its place. */
function chop(line: string, width: number): string[] {
	if (line.length <= width && visibleWidth(line) <= width) return [line];
	const out: string[] = [];
	let row = "";
	let used = 0;
	for (const { segment } of new Intl.Segmenter().segment(line)) {
		const w = visibleWidth(segment);
		if (used + w > width) {
			out.push(row);
			row = "";
			used = 0;
		}
		row += segment;
		used += w;
	}
	return [...out, row];
}

/** For the terminal, where the width is known when it is drawn. */
export class PartsView implements Component {
	private readonly parts: TextPart[];
	private readonly style: (text: string) => string;

	constructor(parts: TextPart[], style: (text: string) => string) {
		this.parts = parts;
		this.style = style;
	}

	render(width: number): string[] {
		const inner = Math.max(4, width - 2);
		return this.parts
			.flatMap((p) =>
				p.from === "agent"
					? barred(p.text, inner)
					: p.text.split("\n").flatMap((line) => wrapLine(line, inner)),
			)
			.map((line) => ` ${this.style(line)}`);
	}

	invalidate(): void {}
}
