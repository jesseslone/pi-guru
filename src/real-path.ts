/**
 * Where a path leads once links are followed, remembered while one call is checked: the checks ask about
 * the same few folders thousands of times for a long command. {@link forgetPaths} starts the next call.
 */

import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";

const known = new Map<string, string>();

export function forgetPaths(): void {
	known.clear();
}

/** The real path of an absolute path; the part of it that does not exist is kept as written. */
export function realOf(path: string): string {
	if (isAutomounted(path)) return path;
	const missing: string[] = [];
	let at = path;
	let real: string | undefined;
	while (real === undefined) {
		real = known.get(at) ?? lookUp(at);
		if (real !== undefined) break;
		if (at === dirname(at)) return path;
		missing.push(basename(at));
		at = dirname(at);
	}
	known.set(at, real);
	for (let name = missing.pop(); name !== undefined; name = missing.pop()) {
		at = at === "/" ? `/${name}` : `${at}/${name}`;
		real = real === "/" ? `/${name}` : `${real}/${name}`;
		if (known.size < 200_000) known.set(at, real);
	}
	return real;
}

/** On macOS these folders belong to the automounter: empty, and slow to ask about. */
export const isAutomounted = (path: string): boolean =>
	process.platform === "darwin" && /^\/(?:home|net)(?:\/|$)/i.test(path);

/** Undefined when there is nothing there, or it can't be looked at. */
function lookUp(path: string): string | undefined {
	try {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) return undefined;
		// macOS shows its data volume at / as well; the short name is the one the rules know.
		return realpathSync(path).replace(/^\/System\/Volumes\/Data(?=\/)/, "");
	} catch {
		return undefined;
	}
}
