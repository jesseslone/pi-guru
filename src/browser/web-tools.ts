/**
 * Which tools outside the browser bring in text from the open web. Links in that text may be
 * followed, and it does not count as read from this machine, so a tool is only one of these when its name
 * says so. Searching mail, files, tickets or a chat is not a web search, and a bare `search` says nothing.
 */

/** Tools whose output comes from this machine. */
export const LOCAL_TEXT_TOOL =
	/file|code|memory|note|local|repo|grep|session|history|_fs_|shell|bash|exec|^(?:read|find|ls|write|edit)$/i;

/** Tools that read what belongs to somebody: mail, messages, documents, tickets, calendars, records. */
const PRIVATE_TOOL =
	/mail|inbox|outlook|slack|discord|telegram|whatsapp|messag|chat|onedrive|dropbox|sharepoint|document|ticket|issue|jira|asana|trello|notion|confluence|zendesk|intercom|desk|calendar|contact|customer|salesforce|hubspot|database|sql|mongo|elastic|knowledge|vector|(?:^|[^a-z])(?:teams?|sms|drive|box|docs?|sheets?|linear|events?|crm|db|kb|rag|wiki|vault|people|users?|orders?|invoices?)(?![a-z])/;

const WEB_WORD =
	/(?:^|[^a-z])web(?![a-z])|(?:^|[^a-z])web(?:search|fetch|page|site|read|crawl|browse)|(?:^|[^a-z])internet(?![a-z])|(?:^|[^a-z])serp(?:api|er)?(?![a-z])|crawl|scrap(?:e|ing)|(?:^|[^a-z])browse(?![a-z])/;
const SEARCH_SITE =
	/(?:^|[^a-z])(?:google|bing|duckduckgo|ddg|brave|tavily|exa|kagi|searx|searxng|perplexity|jina|startpage|ecosia|yahoo|yandex|baidu|wikipedia|arxiv)(?![a-z])/;
const FETCH =
	/(?:^|[^a-z])fetch(?:[_-](?:urls?|pages?|html|markdown|json|txt|text|contents?|links?|readable))?$|(?:^|[^a-z])(?:url[_-]fetch|(?:read|get|extract)[_-]urls?)$/;

export function isWebTool(toolName: string): boolean {
	const name = toolName.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
	if (LOCAL_TEXT_TOOL.test(name) || PRIVATE_TOOL.test(name)) return false;
	return (
		WEB_WORD.test(name) || FETCH.test(name) || (SEARCH_SITE.test(name) && /search|extract|fetch/.test(name))
	);
}

/** Tools that send or change something on the web, whatever else their name says. */
const SENDS =
	/(?:^|[^a-z])(?:post|put|patch|send|submit|publish|upload|create|update|delete|remove|form|login|click|act|interact)(?![a-z])/;
const ADDRESS_KEY = /^(?:ur[li]s?|href|links?|address(?:es)?|webpage|website)$/i;
/** Arguments that say how to hand the page back, and questions about it. */
const SAYS_HOW =
	/^(?:prompt|query|question|instructions?|objective|description|formats?|output_?format|return_?format|response_?format|type|mode|encoding|language|lang|locale|country|selector|css_?selector|(?:extract_?|search_?)?depth|engine|device|topic)$/i;
/** Arguments that carry something to the site or write a file, unless they are empty. */
const CARRIES = /body|data|payload|header|cookie|file|path|^(?:save|download|output)/i;
const MAX_ADDRESSES = 20;

/**
 * The addresses a call to a web tool only reads, or undefined when it is anything else: another kind of tool,
 * or a call that also carries a body, headers, a method other than GET, a file, or an argument nobody knows.
 */
export function pagesRead(toolName: string, input: unknown): string[] | undefined {
	const name = toolName.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
	if (!isWebTool(toolName) || SENDS.test(name) || !input || typeof input !== "object") return undefined;
	const pages: string[] = [];
	const said: string[] = [];
	for (const [key, value] of Object.entries(input)) {
		if (isEmpty(value)) continue;
		const texts = typeof value === "string" ? [value] : value;
		const isTexts = Array.isArray(texts) && texts.every((t) => typeof t === "string");
		if (ADDRESS_KEY.test(key)) {
			if (!isTexts) return undefined;
			pages.push(...texts);
		} else if (/^(?:http_?)?method$/i.test(key)) {
			if (!/^get$/i.test(String(value).trim())) return undefined;
		} else if (CARRIES.test(key) && !SAYS_HOW.test(key)) return undefined;
		else if (typeof value === "number" || typeof value === "boolean") continue;
		else if (isTexts && SAYS_HOW.test(key)) said.push(...texts);
		else return undefined;
	}
	if (pages.length === 0 || pages.length > MAX_ADDRESSES) return undefined;
	const others = said.flatMap((t) => t.match(/[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>]+/gi) ?? []);
	return others.every((u) => pages.includes(u) || pages.includes(u.replace(/[.,;:!?)]{1,9}$/, "")))
		? pages
		: undefined;
}

/** The addresses a web tool was given, whatever else the call carried. */
export function addressesOf(input: unknown): string[] {
	return Object.entries(input && typeof input === "object" ? input : {}).flatMap(([key, value]) =>
		ADDRESS_KEY.test(key) ? [value].flat().filter((v): v is string => typeof v === "string" && v !== "") : [],
	);
}

function isEmpty(value: unknown): boolean {
	return (
		value === undefined ||
		value === null ||
		value === "" ||
		value === false ||
		(typeof value === "object" && Object.keys(value).length === 0)
	);
}
