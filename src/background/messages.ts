/** The messages pi-guru puts in the conversation itself. The person wrote none of them. */

/** A session entry, never sent to a model: the ids that started, or were stopped by the agent. */
export const TRACK_ENTRY = "pi-guru:background";
export interface Track {
	started?: string;
	over?: string;
}

const OURS = new Set(["pi-guru:job", "pi-guru:stopped", "pi-guru:wakeup"]);

interface Entry {
	type: string;
	customType?: string;
	data?: unknown;
	details?: unknown;
}

/**
 * What a stored conversation says was started and never ended, and the highest id in it. All of it ended
 * with the session that started it, which the agent can't know.
 */
export function leftOver(branch: Entry[]): { ids: string[]; last: number } {
	const open = new Set<string>();
	let last = 0;
	for (const e of branch) {
		if (e.type === "custom_message" && OURS.has(e.customType ?? "")) {
			const over = (e.details as { over?: unknown } | undefined)?.over;
			for (const id of Array.isArray(over) ? over : []) open.delete(String(id));
		}
		if (e.type !== "custom" || e.customType !== TRACK_ENTRY) continue;
		const { started, over } = (e.data ?? {}) as Track;
		if (over) open.delete(over);
		if (started) {
			open.add(started);
			last = Math.max(last, Number(started.replace(/\D/g, "")) || 0);
		}
	}
	return { ids: [...open], last };
}

/** What a background command printed, and how it ended. */
export const JOB_MESSAGE = "pi-guru:job";
/** pi-guru's record that the person stopped something. */
export const STOPPED_MESSAGE = "pi-guru:stopped";
/** The agent's own note, sent back to it at the time it asked for. */
export const WAKEUP_MESSAGE = "pi-guru:wakeup";
