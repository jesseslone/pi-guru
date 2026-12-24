/** One argument as plain text, for the tables that say what a command's options mean. */

import { posix } from "node:path";
import { fromDisk } from "../disk-path.ts";
import { OPAQUE } from "../sites/normalize.ts";
import { GLOB_CLASS, GLOB_ONE, GLOB_STAR, TOKEN, UNKNOWN, type Values } from "./values.ts";

export interface Arg {
	/** The text, with {@link OPAQUE} for each piece only known at run time. */
	text: string;
	/** Every value the reader found for it, when there is more to say than `text` does. */
	values?: Values;
}

export const arg = (text: string): Arg => ({ text });
export const isOpaque = (a: Arg | string): boolean => (typeof a === "string" ? a : a.text).includes(OPAQUE);

export function joinPath(cwd: string, path: string): string {
	path = fromDisk(path);
	return posix.normalize(path.startsWith("/") ? path : `${cwd}/${path}`).replace(/(.)\/$/, "$1");
}

/** A value of the reader's as text: what is unknown is opaque, and a glob is written as typed. */
export function toText(value: string): string {
	for (let i = 0; i < value.length; i++) {
		if (value.charCodeAt(i) > 5) continue;
		return value
			.replaceAll(UNKNOWN, OPAQUE)
			.replaceAll(TOKEN, OPAQUE)
			.replaceAll(GLOB_STAR, "*")
			.replaceAll(GLOB_ONE, "?")
			.replaceAll(GLOB_CLASS, "[");
	}
	return value;
}

export const toArg = (values: Values): Arg => ({ text: toText(values[0] ?? ""), values });

/** The reader's values of an argument; one made from plain text has just that. */
export const toValues = (a: Arg): Values => a.values ?? [fromText(a.text)];

export const fromText = (text: string): string =>
	text.includes(OPAQUE) ? text.replaceAll(OPAQUE, UNKNOWN) : text;
