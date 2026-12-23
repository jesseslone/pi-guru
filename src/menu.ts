/**
 * The two-column choice menu shared by the gate and the trusted-site prompt.
 *
 * pi-tui's SelectList caps the label column at 32 columns by default and cuts longer labels, so
 * "Stop asking about sites this session" rendered as "Stop asking about sites this s". Here the
 * label column is sized to the widest label (plus the 2-column gap), so no label is cut while the
 * terminal can hold it; descriptions take what is left, and are dropped first on a narrow terminal.
 */

import { type SelectItem, SelectList, type SelectListTheme, visibleWidth } from "@earendil-works/pi-tui";

const COLUMN_GAP = 2;

export function menuSelectList(items: SelectItem[], theme: SelectListTheme): SelectList {
	const widest = items.reduce((w, it) => Math.max(w, visibleWidth(it.label || it.value)), 0);
	const column = widest + COLUMN_GAP;
	return new SelectList(items, Math.min(items.length, 10), theme, {
		minPrimaryColumnWidth: column,
		maxPrimaryColumnWidth: column,
	});
}
