/**
 * The local blocklist cache: download each configured feed into a cache directory,
 * refresh on a schedule with a conditional GET, and load the cached hostnames for local lookups.
 *
 * - Each feed is stored as `<name>.hosts` (normalized hostnames, one per line, so a load is a split)
 *   and `<name>.json` (ETag, Last-Modified, fetch time). Writes go through a temp file and a rename.
 * - A failed refresh only warns: the last good cache stands, and nothing is ever blocked because a
 *   feed could not be reached. A download that is empty, is not a list (a sign-in page answers 200
 *   too), or is less than half the size of the last copy counts as a failure.
 * - The download is read as a stream and stopped at a size limit.
 * - `{VAR}` in a feed URL is filled from the environment (for keyed feeds such as URLhaus). A feed
 *   whose variable is unset is skipped. Warnings are built only from the feed's name and fixed words;
 *   text from an error or a server is never repeated, since it may quote the key in some form.
 * - Only refresh() touches the network. load() and lookups are local.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BlocklistSet, type FeedFormat, parseFeed } from "./feeds.ts";

export interface FeedSpec {
	name: string;
	url: string;
	format: FeedFormat;
	/** Defaults to true. */
	enabled?: boolean;
}

export interface CacheDeps {
	dir: string;
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	now: () => number;
	/** For `{VAR}` URL templates; defaults to `process.env`. */
	env?: Record<string, string | undefined>;
}

export interface RefreshResult {
	updated: string[];
	unchanged: string[];
	skipped: string[];
	warnings: string[];
	/** Feeds whose refresh failed; one warning each. */
	failed: string[];
}

export interface RefreshOptions {
	/** Which feeds to refresh; all active ones when absent. */
	only?: (name: string) => boolean;
	/** Take a valid list even when it is much smaller than the last copy (a person asked for it). */
	acceptSmaller?: boolean;
}

/** A problem described in our own words, safe to show. */
class FeedProblem extends Error {}

interface FeedMeta {
	etag?: string;
	lastModified?: string;
	fetchedAt: number;
	count: number;
	/** Size of the `.hosts` file as written, to notice a missing or damaged one. */
	bytes?: number;
}

/** A feed larger than this is refused (a misconfigured URL must not exhaust memory). */
const MAX_FEED_BYTES = 64 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;
/** Below this many hosts a list is too small for a drop in size to mean anything. */
const MIN_COUNT_TO_COMPARE = 20;

export class BlocklistCache {
	private readonly feeds: readonly FeedSpec[];
	private readonly deps: CacheDeps;

	constructor(feeds: readonly FeedSpec[], deps: CacheDeps) {
		this.feeds = feeds;
		this.deps = deps;
	}

	/** The enabled feeds whose URL can be built (keyed feeds need their variable set). */
	private active(): { spec: FeedSpec; url: string }[] {
		const env = this.deps.env ?? process.env;
		const out: { spec: FeedSpec; url: string }[] = [];
		for (const spec of this.feeds) {
			if (spec.enabled === false) continue;
			const url = fillTemplate(spec.url, env);
			if (url !== undefined) out.push({ spec, url });
		}
		return out;
	}

	/** Load every cached feed into a fresh set. Missing or unreadable caches are simply absent. */
	load(): BlocklistSet {
		const set = new BlocklistSet();
		for (const spec of this.feeds) {
			if (spec.enabled === false) continue;
			try {
				const text = readFileSync(this.hostsPath(spec.name), "utf8");
				set.add(spec.name, text.split("\n").filter(Boolean), spec.format);
			} catch {
				// no cache yet
			}
		}
		return set;
	}

	/** True when any active feed has no intact cache or was last fetched more than `hours` ago. */
	isStale(hours: number): boolean {
		return this.staleFeeds(hours).length > 0;
	}

	staleFeeds(hours: number): string[] {
		const limit = hours * 3600_000;
		return this.active()
			.map(({ spec }) => spec.name)
			.filter((name) => {
				const meta = this.readMeta(name);
				if (!meta || !this.intact(name, meta)) return true;
				const age = this.deps.now() - meta.fetchedAt;
				return age > limit || age < 0;
			});
	}

	/** Whether the cached host file is the one the metadata describes. */
	private intact(name: string, meta: FeedMeta): boolean {
		try {
			const size = statSync(this.hostsPath(name)).size;
			return meta.bytes === undefined || meta.bytes === size;
		} catch {
			return false;
		}
	}

	/** Status per feed, for `/blocklist`. */
	status(): { name: string; enabled: boolean; fetchedAt?: number; count?: number }[] {
		const activeNames = new Set(this.active().map((a) => a.spec.name));
		return this.feeds.map((f) => {
			const meta = this.readMeta(f.name);
			return {
				name: f.name,
				enabled: activeNames.has(f.name),
				fetchedAt: meta?.fetchedAt,
				count: meta?.count,
			};
		});
	}

	/** Refresh every active feed. Never throws; problems come back as warnings. */
	async refresh(opts: RefreshOptions = {}): Promise<RefreshResult> {
		const res: RefreshResult = { updated: [], unchanged: [], skipped: [], warnings: [], failed: [] };
		const env = this.deps.env ?? process.env;
		for (const spec of this.feeds) {
			if (spec.enabled !== false && fillTemplate(spec.url, env) === undefined) res.skipped.push(spec.name);
		}
		try {
			mkdirSync(this.deps.dir, { recursive: true });
		} catch {
			res.warnings.push(`blocklist cache directory unavailable: ${this.deps.dir}`);
			res.failed.push(...this.active().map((a) => a.spec.name));
			return res;
		}
		for (const { spec, url } of this.active()) {
			if (opts.only && !opts.only(spec.name)) continue;
			try {
				const outcome = await this.refreshOne(spec, url, opts.acceptSmaller === true);
				res[outcome].push(spec.name);
			} catch (err) {
				res.failed.push(spec.name);
				res.warnings.push(`blocklist feed ${spec.name} not refreshed: ${describe(err)}`);
			}
		}
		return res;
	}

	private async refreshOne(
		spec: FeedSpec,
		url: string,
		acceptSmaller: boolean,
	): Promise<"updated" | "unchanged"> {
		const meta = this.readMeta(spec.name);
		const headers: Record<string, string> = {};
		const intact = meta !== undefined && this.intact(spec.name, meta);
		if (intact) {
			if (meta.etag) headers["If-None-Match"] = meta.etag;
			if (meta.lastModified) headers["If-Modified-Since"] = meta.lastModified;
		}
		const response = await this.deps.fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		if (response.status === 304 && intact) {
			this.writeMeta(spec.name, { ...meta, fetchedAt: this.deps.now() });
			return "unchanged";
		}
		if (!response.ok) throw new FeedProblem(`HTTP ${Number(response.status)}`);
		const text = await readCapped(response);
		const hosts = [...new Set(parseFeed(text, spec.format))];
		if (!looksLikeList(text, hosts.length))
			throw new FeedProblem("the server's answer was not a list of sites");
		const before = meta?.count ?? 0;
		if (!acceptSmaller && before >= MIN_COUNT_TO_COMPARE && hosts.length < before / 2) {
			throw new FeedProblem(
				`the new list has ${hosts.length} sites, down from ${before} (/blocklist refresh smaller accepts it)`,
			);
		}
		const body = `${hosts.join("\n")}\n`;
		atomicWrite(this.hostsPath(spec.name), body);
		this.writeMeta(spec.name, {
			etag: response.headers.get("etag") ?? undefined,
			lastModified: response.headers.get("last-modified") ?? undefined,
			fetchedAt: this.deps.now(),
			count: hosts.length,
			bytes: Buffer.byteLength(body),
		});
		return "updated";
	}

	private hostsPath(name: string): string {
		return join(this.deps.dir, `${safeName(name)}.hosts`);
	}

	private metaPath(name: string): string {
		return join(this.deps.dir, `${safeName(name)}.json`);
	}

	private readMeta(name: string): FeedMeta | undefined {
		try {
			const m = JSON.parse(readFileSync(this.metaPath(name), "utf8")) as FeedMeta;
			return typeof m.fetchedAt === "number" ? m : undefined;
		} catch {
			return undefined;
		}
	}

	private writeMeta(name: string, meta: FeedMeta): void {
		atomicWrite(this.metaPath(name), `${JSON.stringify(meta, null, 2)}\n`);
	}
}

/** Fill `{VAR}` placeholders from the environment; undefined when any is unset or empty. */
function fillTemplate(url: string, env: Record<string, string | undefined>): string | undefined {
	let missing = false;
	const filled = url.replace(/\{([A-Z0-9_]+)\}/g, (_, name: string) => {
		const v = env[name];
		if (!v) missing = true;
		return encodeURIComponent(v ?? "");
	});
	return missing ? undefined : filled;
}

function safeName(name: string): string {
	return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function atomicWrite(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, text, "utf8");
	renameSync(tmp, path);
}

/** The body as text, stopping the download once it passes the limit. */
async function readCapped(response: Response): Promise<string> {
	const tooBig = () => new FeedProblem(`the list is larger than ${MAX_FEED_BYTES} bytes`);
	if (Number(response.headers.get("content-length") ?? "0") > MAX_FEED_BYTES) {
		await response.body?.cancel().catch(() => {});
		throw tooBig();
	}
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_FEED_BYTES) {
			await reader.cancel().catch(() => {});
			throw tooBig();
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Whether a download is a list: not markup or JSON, and at least half its lines name a host. */
function looksLikeList(text: string, hostCount: number): boolean {
	if (hostCount === 0 || /^[\s\uFEFF]*[<{]/.test(text)) return false;
	let lines = 0;
	let named = 0;
	for (const line of text.split("\n")) {
		const s = line.trim();
		if (s === "" || s.startsWith("#") || s.startsWith("!")) continue;
		lines++;
		if (/[^\s.]\.[^\s.]|::/.test(s) && !/^[^\s"',]+(?:\s+[^\s#]+){2}/.test(s)) named++;
	}
	return named * 2 >= lines;
}

/** Error codes worth showing. Anything else an error says may quote the URL, and with it the key. */
const NETWORK_CODE =
	/^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|ENOSPC|EACCES|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UND_ERR_[A-Z_]+)$/;

function describe(err: unknown): string {
	if (err instanceof FeedProblem) return err.message;
	const e = err as
		| { name?: unknown; code?: unknown; message?: unknown; cause?: { code?: unknown } }
		| undefined;
	if (e?.name === "TimeoutError" || e?.name === "AbortError") return "it took too long";
	const code = [e?.cause?.code, e?.code, e?.message].find(
		(c): c is string => typeof c === "string" && NETWORK_CODE.test(c),
	);
	return code ? `network error (${code})` : "network error";
}
