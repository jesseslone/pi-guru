/** What the name of a site below its domain says. */

import { registrableDomain } from "../sites/domain.ts";

/** Names sites commonly put before their domain. Any other says something somebody chose. */
const COMMON_LABEL =
	/^(?:www\d?|m|en|de|fr|es|it|pt|nl|ja|zh|docs?|api|app|blog|news|help|support|developers?|dev|learn|wiki|forum|forums|community|status|shop|store|maps|mail|download|downloads|cdn|static|packages|pkg|registry|search|about|old|new|beta|staging|my|account|cloud|console|platform|research|data|papers|journals?|library|archive|open|guide|manual|reference|tutorials?|git|code|security|mobile|web|us|uk|eu)$/;

/** Whether a host is a plain domain, or has only common names in front of one. */
export function isCommonHost(host: string): boolean {
	const domain = registrableDomain(host);
	if (!domain || domain === host) return true;
	const labels = host.slice(0, -domain.length - 1).split(".");
	return labels.length <= 2 && labels.every((l) => COMMON_LABEL.test(l));
}
