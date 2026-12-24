/**
 * The PowerShell pi-guru can tell is harmless to the network: `powershell -Command` with nothing but
 * commands that look at things on this machine. It is an allowlist. Anything else stays unknown, and so
 * does a change to a file, because nothing here works out which file.
 */

import type { Arg } from "./argv.ts";
import { isOpaque } from "./argv.ts";
import { words } from "./values.ts";

const LOOKS = words(
	`get-childitem gci ls dir get-content gc cat type get-item gi get-itemproperty gp get-location gl pwd test-path
	resolve-path rvpa split-path join-path convert-path get-filehash get-date get-process gps ps get-service gsv
	get-command gcm get-help get-member gm get-variable gv get-psdrive gdr get-volume get-host get-acl get-culture
	select-object select select-string sls where-object where ? sort-object sort group-object group measure-object
	measure compare-object compare diff foreach-object foreach % format-table ft format-list fl format-wide fw
	out-string out-host oh out-null write-output write echo write-host convertto-json convertfrom-json
	convertto-csv convertfrom-csv set-location sl cd chdir`,
);

/** The options before the command that change nothing about what it reaches. */
const HARMLESS = /^-(?:noprofile|nop|noninteractive|noni|nologo|nol)$/i;

export function onlyLooks(args: readonly Arg[]): boolean {
	let i = 0;
	while (i < args.length && HARMLESS.test(args[i].text)) i++;
	if (/^-/.test(args[i]?.text ?? "-")) {
		if (!/^-c(?:ommand)?$/i.test(args[i]?.text ?? "")) return false;
		i++;
	}
	const rest = args.slice(i);
	if (rest.length === 0 || rest.some(isOpaque)) return false;
	const code = rest.map((a) => a.text).join(" ");
	// Addresses, shares, other machines, calls, types, methods, redirects and anything that runs text.
	if (code.length > 4000 || /\/\/|\\\\|[&`[\]>@]|\$\(|\.\w+\(|-(?:computer|cim|session|cn\b)/i.test(code))
		return false;
	const bare = code.replace(/'[^'\n]*'|"[^"\n]*"/g, "''");
	if (/["]|'(?!')(?<!'')/.test(bare)) return false;
	return bare.split(/[;|\n(){}]/).every((piece) => {
		const first = piece.trim().split(/\s+/)[0].toLowerCase();
		return first === "" || LOOKS.has(first) || /^(?:\$[\w:.]+|-\w+|\d+|''),?$/.test(first);
	});
}
