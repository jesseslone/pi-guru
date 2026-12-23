/** Percent-decoding that leaves alone what isn't valid. */
export function decode(s: string): string {
	return s.replace(/(?:%[0-9a-f]{2})+/gi, (m) => {
		try {
			return decodeURIComponent(m);
		} catch {
			return m;
		}
	});
}
