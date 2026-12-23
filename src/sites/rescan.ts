/**
 * The trusted-site check with the the design notes TOCTOU recheck: decide on the script scan, and if a
 * scanned file changed between the scan and an approval, rescan the current bytes and decide again
 * on the fresh scan.
 */

import type { NormalizedCall } from "../pipeline.ts";
import type { ScanProbe } from "../scan/resolve.ts";
import { filesChanged, type ScriptScan, scanScript } from "../scan/scan.ts";
import { runSiteCheck, type SiteCheckDeps, type SiteCheckResult } from "./site-stage.ts";

export async function runSiteCheckWithRescan(
	call: NormalizedCall,
	deps: Omit<SiteCheckDeps, "scan">,
	scan: ScriptScan | undefined,
	probe: ScanProbe,
	onRescan: () => void,
): Promise<SiteCheckResult> {
	const runWith = (sc: ScriptScan | undefined) => runSiteCheck(call, { ...deps, scan: () => sc });
	const result = await runWith(scan);
	if (result.kind === "proceed" && scan?.scanned && filesChanged(scan.files, probe)) {
		onRescan();
		return runWith(scanScript(call.command ?? "", probe));
	}
	return result;
}
