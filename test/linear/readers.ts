/** Every function that is given the text of a file, a tool call or a command (slice 40, B3). */

import { assessContent } from "../../src/assess/content.ts";
import { assess } from "../../src/assess/index.ts";
import { scanSecrets } from "../../src/assess/secrets.ts";
import { extractArgTargets, extractCommandWords, extractRedirectTargets } from "../../src/classify.ts";
import { cleanUntrusted, quoteValue } from "../../src/fence.ts";
import { hardDenyBash } from "../../src/hard-deny.ts";
import { judgeView } from "../../src/judge-view.ts";
import { normalizeBash, normalizeEdit, normalizeOther, normalizeWrite } from "../../src/normalize.ts";
import { readCall } from "../../src/picture.ts";
import { codeTouches, protectWrite, quotedStrings } from "../../src/protect.ts";
import { redactSecrets } from "../../src/redact.ts";
import { codeText, codeView } from "../../src/run-code.ts";
import { runFiles, scriptFacts } from "../../src/run-files.ts";
import { scanSource } from "../../src/scan/code-scan.ts";
import { decodeToFixedPoint } from "../../src/scan/decode.ts";
import { justRecipes, makeRecipes } from "../../src/scan/make.ts";
import { renderScanSummary } from "../../src/scan/summary.ts";
import { approvalKeys } from "../../src/shell/approval.ts";
import { codemodeDestinations } from "../../src/sites/codemode.ts";
import { onlyGatedCalls } from "../../src/sites/codemode-calls.ts";
import { extractDestinations, trustFileTargets } from "../../src/sites/extract.ts";
import { normalizeHost } from "../../src/sites/normalize.ts";
import { parseEtcHosts, parseSshConfigHosts } from "../../src/sites/seed.ts";
import { parseTarget } from "../../src/sites/url.ts";
import { visible } from "../../src/visible.ts";

const ctx = { cwd: "/p", home: "/home/dev", tmp: "/tmp" };
const NONE = new Map<string, string>();

/** Everything that happens to a Bash call before the judge, with the file it runs. */
export function wholeCall(command: string, files: Record<string, string> = {}): void {
	const readFile = (path: string) =>
		path.startsWith("/p/") && Object.hasOwn(files, path.slice(3))
			? Buffer.from(files[path.slice(3)])
			: undefined;
	const picture = readCall(command, ctx, { cwd: "/p", readFile });
	const call = normalizeBash(command);
	const run = runFiles(command, ctx, readFile, picture);
	const { facts } = assess(call, ctx, picture);
	facts.push(...scriptFacts(run, ctx));
	hardDenyBash(command, [], ctx, picture.reading);
	renderScanSummary(picture.scan, () => "trusted" as never);
	extractDestinations(call);
	trustFileTargets(call, { home: ctx.home, cwd: ctx.cwd, written: picture.scan.written });
	approvalKeys(command, ctx);
	codeText(picture.scan.sources);
	codeView(picture.scan.sources, picture.scan.unscannable, 24 * 1024);
}

/** Read by themselves, with nothing to stop them but the end of the text. */
export const PLAIN: Record<string, (text: string) => unknown> = {
	"what a script holds": scanSource,
	"what is hidden in it": (t) => decodeToFixedPoint(t),
	"the recipes of a Makefile": (t) => makeRecipes(t, [], NONE, NONE),
	"the recipes of a justfile": (t) => justRecipes(t, [], NONE),
	"secrets taken out": redactSecrets,
	"secrets found in a file": scanSecrets,
	"hidden characters": visible,
	"text for the judge": cleanUntrusted,
	"a quoted value": quoteValue,
	"the call for the judge": judgeView,
	"code for the judge": (t) => codeView([{ origin: "/p/a.sh", source: t }], [], 24 * 1024),
	"quoted paths in code": quotedStrings,
	"protected paths in code": (t) => codeTouches([t], ["/p"], ctx),
	"a file being written": (t) => protectWrite("/p/.env", t, ctx),
	"the address in a value": normalizeHost,
	"an address to open": parseTarget,
	"where a tool call goes": (t) => extractDestinations(normalizeOther("fetch_page", { text: t, url: t })),
	"where a written file goes": (t) => extractDestinations(normalizeWrite("a.ts", t)),
	"where an edit goes": (t) => extractDestinations(normalizeEdit("a.ts", [{ oldText: t, newText: t }])),
	"where a codemode script goes": (t) => codemodeDestinations(t, []),
	"a codemode script's calls": (t) => onlyGatedCalls(t, []),
	"names in the hosts file": parseEtcHosts,
	"names in the ssh settings": parseSshConfigHosts,
	"Python being written": (t) => assessContent("/p/a.py", t, ctx),
	"JavaScript being written": (t) => assessContent("/p/a.js", t, ctx),
	"shell being written": (t) => assessContent("/p/a.sh", t, ctx),
	"the words of a command": extractCommandWords,
	"what a command redirects to": extractRedirectTargets,
	"what a command names": extractArgTargets,
};

/** The whole reading of a call, which gives up when its time is spent. */
export const TIMED: Record<string, (text: string) => unknown> = {
	"a command": (t) => wholeCall(t),
	"an argument": (t) => wholeCall(`mytool '${t.replaceAll("'", "")}'`),
	"a shell script": (t) => wholeCall("bash x.sh", { "x.sh": t }),
	"a Python script": (t) => wholeCall("python3 x.py", { "x.py": t }),
	"a JavaScript file": (t) => wholeCall("node x.js", { "x.js": t }),
	"a TypeScript file": (t) => wholeCall("npx tsx x.ts", { "x.ts": t }),
	"a Ruby script": (t) => wholeCall("ruby x.rb", { "x.rb": t }),
	"a Makefile": (t) => wholeCall("make a", { Makefile: t }),
	"a justfile": (t) => wholeCall("just a", { justfile: t }),
	"a Dockerfile": (t) => wholeCall("docker build .", { Dockerfile: t }),
	"a compose file": (t) => wholeCall("docker compose up --build", { "compose.yml": t }),
	"a requirements file": (t) => wholeCall("pip install -r r.txt", { "r.txt": t }),
	"a package script": (t) =>
		wholeCall("npm run a", { "package.json": JSON.stringify({ scripts: { a: t } }) }),
	"a package file": (t) => wholeCall("npm run a", { "package.json": t }),
};
