/**
 * A read-only, scrolling view of a whole call: what "View the whole call" opens at the gate.
 * It decides nothing; every way out leads back to the gate.
 */

import { DynamicBorder, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { barred } from "./agent-text.ts";

/** Rows used by the borders, the title and the key help. */
const FRAME_ROWS = 5;
const MIN_ROWS = 3;

export async function presentPager(ui: ExtensionContext["ui"], title: string, text: string): Promise<void> {
	await ui.custom<void>((tui, theme, _kb, done) => {
		const source = text.split("\n");
		const border = new DynamicBorder((s: string) => theme.fg("accent", s));
		let top = 0;
		let rows: { text: string; line: number }[] = [];
		let wrappedAt = 0;

		const page = () => Math.max(MIN_ROWS, tui.terminal.rows - FRAME_ROWS);
		const scrollTo = (row: number) => {
			top = Math.max(0, Math.min(row, rows.length - page()));
		};

		return {
			render(width: number): string[] {
				if (width !== wrappedAt) {
					wrappedAt = width;
					rows = source.flatMap((line, i) =>
						barred(line, Math.max(1, width - 2)).map((t) => ({
							text: t,
							line: i + 1,
						})),
					);
				}
				scrollTo(top);
				const shown = rows.slice(top, top + page());
				const place = `lines ${shown[0].line}–${shown[shown.length - 1].line} of ${source.length}`;
				const clip = (line: string) => wrapTextWithAnsi(line, Math.max(1, width - 1))[0] ?? "";
				return [
					...border.render(width),
					clip(` ${theme.fg("accent", theme.bold(title))}`),
					...shown.map((r) => ` ${r.text}`),
					clip(` ${theme.fg("dim", `${place} • ↑↓ pgup/pgdn home/end scroll • esc back`)}`),
					...border.render(width),
				];
			},
			invalidate() {
				wrappedAt = 0;
			},
			handleInput(data: string) {
				if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q") return done();
				if (matchesKey(data, "up")) scrollTo(top - 1);
				else if (matchesKey(data, "down")) scrollTo(top + 1);
				else if (matchesKey(data, "pageUp")) scrollTo(top - page());
				else if (matchesKey(data, "pageDown")) scrollTo(top + page());
				else if (matchesKey(data, "home")) scrollTo(0);
				else if (matchesKey(data, "end")) scrollTo(rows.length);
				tui.requestRender();
			},
		};
	});
}
