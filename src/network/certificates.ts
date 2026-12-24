/**
 * The certificates this computer trusts. Node trusts its own built-in list only, so behind a proxy that
 * inspects traffic every connection fails, although the administrator installed the proxy's certificate.
 * This adds the system's list to Node's for the whole pi process. It never removes one, and checking
 * stays on.
 *
 * macOS takes seconds to list them, so that happens on another thread.
 */

import * as tls from "node:tls";
import { Worker } from "node:worker_threads";

const LIST = `const { parentPort } = require("node:worker_threads");
parentPort.postMessage(require("node:tls").getCACertificates("system"));`;

/** Resolves once the system's certificates are in use, or can't be. Never rejects. */
export function useSystemCertificates(): Promise<void> {
	// Only in newer Node versions, and not in a compiled pi.
	if (typeof tls.getCACertificates !== "function" || typeof tls.setDefaultCACertificates !== "function")
		return Promise.resolve();
	return new Promise((done) => {
		try {
			const worker = new Worker(LIST, { eval: true, execArgv: [], stderr: true, stdout: true });
			worker.once("message", (system: string[]) => {
				try {
					addCertificates(system);
				} catch {
					// Node's own list stands
				}
				done();
			});
			worker.once("error", () => done());
			worker.once("exit", () => done());
			worker.unref();
		} catch {
			done();
		}
	});
}

export function addCertificates(more: readonly string[]): void {
	const now = tls.getCACertificates("default");
	const all = new Set([...now, ...more]);
	if (all.size > now.length) tls.setDefaultCACertificates([...all]);
}
