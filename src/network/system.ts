/** Use the proxy and certificates this computer is set up with, once for each pi process. */

import { readFileSync } from "node:fs";
import { useSystemCertificates } from "./certificates.ts";
import { serversIn, useSystemProxy } from "./proxy.ts";

export interface SystemNetwork {
	/** Resolves when the certificates are in use. */
	ready: Promise<void>;
	/** What the person should know about their proxy. */
	problem?: string;
}

// pi loads the extension again on /reload; the process keeps what was set the first time.
const KEY = Symbol.for("pi-guru.system-network");

/**
 * Call while pi loads its extensions: it sets up its connections right after. `PI_GURU_SYSTEM_NETWORK=off`
 * leaves everything as Node has it.
 */
export function useSystemNetwork(modelsPath: string): SystemNetwork {
	const shared = globalThis as { [KEY]?: SystemNetwork };
	shared[KEY] ??= /^(?:off|0|false)$/i.test(process.env.PI_GURU_SYSTEM_NETWORK ?? "")
		? { ready: Promise.resolve() }
		: { problem: useSystemProxy(modelServers(modelsPath)).problem, ready: useSystemCertificates() };
	return shared[KEY];
}

function modelServers(path: string): string[] {
	try {
		return serversIn(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
}
