import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One temporary folder for the whole run, removed at its end with whatever the tests left in it. */
export default function setup() {
	const names = ["TMPDIR", "TEMP", "TMP"] as const;
	const before = names.map((name) => process.env[name]);
	const dir = mkdtempSync(join(tmpdir(), "pi-guru-tests-"));
	for (const name of names) process.env[name] = dir;
	return () => {
		names.forEach((name, i) => {
			if (before[i] === undefined) delete process.env[name];
			else process.env[name] = before[i];
		});
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		} catch {
			// Windows may still hold a file; the run itself is fine.
		}
	};
}
