/**
 * A hard deny, put to the person: what was stopped, what it would have done, and a way to run it all the
 * same. pi-guru is there to help people see what their agent is doing, so the last word is theirs. The
 * code to type is new each time, so running one is never a habit.
 */

import { randomInt } from "node:crypto";

/** No characters that look alike. */
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_LENGTH = 8;

export const newCode = (): string =>
	Array.from({ length: CODE_LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join("");

/** What each kind of hard deny is about, in plain words. */
const MEANING: [RegExp, string][] = [
	[
		/^recursive delete/,
		"It would delete everything in that folder, and files deleted from the command line usually can't be brought back.",
	],
	[/^crontab/, "It would change the commands this computer runs by itself on a schedule."],
	[
		/TLS verification/,
		"It would connect without checking who is on the other end, so someone in between could read or change what is sent.",
	],
	[/^chmod/, "It would let every account on this computer read, change and run those files."],
	[
		/pi-guru's own config|switches pi-guru off/,
		"It would change how pi-guru itself works, or switch it off, so later commands might not be checked.",
	],
	[
		/installed copy of pi-guru/,
		"It would change the code pi-guru runs from, so later commands might not be checked.",
	],
	[
		/pi's folder/,
		"It would change what pi has installed, how it signs in, or which projects it trusts. That can also stop pi-guru from loading.",
	],
	[
		/changes which extensions pi loads|installed pi or pi-guru package/,
		"It can remove pi-guru or another extension from pi, or remove pi itself.",
	],
	[
		/unreadable|settings load pi-guru/,
		"pi may start without pi-guru, so later commands might not be checked.",
	],
	[/shell startup file/, "It would add or change commands that run every time a terminal opens."],
	[/authorized_keys/, "It would change who can sign in to this computer remotely."],
	[/configured hard-deny rule/, "It matches a rule in your own pi-guru settings."],
];

const FALLBACK = "It is on pi-guru's short list of things to stop and check with you first.";

/** The top of the prompt: each reason, with what it would have done. */
export function whatWasStopped(reasons: readonly string[]): string {
	const lines = reasons.map((r) => `• ${r}\n  ${MEANING.find(([re]) => re.test(r))?.[1] ?? FALLBACK}`);
	return ["pi-guru stopped this. It has not run.", ...lines].join("\n");
}
