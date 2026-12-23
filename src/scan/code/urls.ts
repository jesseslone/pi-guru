/**
 * URLs that identify something rather than being fetched: XML namespaces, JSON schemas,
 * licences. They sit in source files everywhere, and asking about them would only teach people to say
 * yes. In a network position they still count as hosts; this is only for a URL found lying in a string.
 */

const REFERENCE =
	/^https?:\/\/(?:www\.w3\.org\/(?:\d{4}|TR|ns|XML|2001)\b|(?:www\.)?apache\.org\/licenses\b|(?:www\.)?opensource\.org\/licen[cs]es\b|(?:www\.)?gnu\.org\/licenses\b|creativecommons\.org\/(?:licenses|publicdomain)\b|(?:www\.)?mozilla\.org\/(?:MPL|en-US\/MPL)\b|(?:www\.)?json-schema\.org\/(?:draft|schema)|json\.schemastore\.org\/|schemas\.(?:microsoft|openxmlformats|xmlsoap|android)\.(?:com|org)\/|schema\.org\b|purl\.org\/|xmlns\.com\/|ns\.adobe\.com\/|www\.sitemaps\.org\/schemas\b|maven\.apache\.org\/(?:POM|xsd)\b|java\.sun\.com\/|docs\.oasis-open\.org\/|spdx\.org\/)/i;

export function isReferenceUrl(url: string): boolean {
	return REFERENCE.test(url);
}

/** Any `scheme://…` in text. The scheme's length is capped so a long word can't make this quadratic. */
export const URL_IN_TEXT = /[a-zA-Z][a-zA-Z0-9+.-]{0,30}:\/\/[^\s"'<>|`]+/g;
