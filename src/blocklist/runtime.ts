/**
 * The per-process blocklist runtime: load the cached set once, and refresh it in the
 * background when the cache is older than `refreshHours`. Concurrent refresh requests share one run;
 * the new set replaces the old one when it finishes. Lookups always use the set already in memory,
 * so a check never waits on the network. A feed that fails is left alone for a while (five minutes,
 * doubling up to six hours) and warned about once until it works again.
 */

import type { BlocklistConfig } from "../config.ts";
import { BlocklistCache, type CacheDeps, type RefreshResult } from "./cache.ts";
import { BlocklistSet } from "./feeds.ts";

const FIRST_RETRY_MS = 5 * 60_000;
const LAST_RETRY_MS = 6 * 3600_000;

export class BlocklistRuntime {
	private current: BlocklistSet | undefined;
	private currentKey = "";
	private running: Promise<void> | undefined;

	/** Feeds that failed: how often in a row, and when to try again. */
	private readonly failures = new Map<string, { count: number; until: number }>();

	private readonly deps: CacheDeps;

	constructor(deps: CacheDeps) {
		this.deps = deps;
	}

	private cache(cfg: BlocklistConfig): BlocklistCache {
		return new BlocklistCache(cfg.feeds, this.deps);
	}

	/** The in-memory set for this config (loaded from the cache on first use). Empty when disabled. */
	set(cfg: BlocklistConfig): BlocklistSet {
		if (!cfg.enabled) return new BlocklistSet();
		const key = JSON.stringify(cfg.feeds);
		if (!this.current || key !== this.currentKey) {
			this.current = this.cache(cfg).load();
			this.currentKey = key;
		}
		return this.current;
	}

	/** Start a refresh if the cache is stale and none is running. Resolves when it finishes. */
	maybeRefresh(cfg: BlocklistConfig, warn: (message: string) => void): Promise<void> {
		if (!cfg.enabled) return Promise.resolve();
		if (this.running) return this.running;
		const cache = this.cache(cfg);
		const due = new Set(
			cache
				.staleFeeds(cfg.refreshHours)
				.filter((name) => this.deps.now() >= (this.failures.get(name)?.until ?? 0)),
		);
		if (due.size === 0) return Promise.resolve();
		this.running = (async () => {
			try {
				const res = await cache.refresh({ only: (name) => due.has(name) });
				const news = res.failed.some((name) => !this.failures.has(name));
				this.recordOutcome(res);
				if (news) for (const w of res.warnings) warn(w);
				if (res.updated.length > 0 || !this.current) {
					this.current = cache.load();
					this.currentKey = JSON.stringify(cfg.feeds);
				}
			} catch {
				this.recordOutcome({ updated: [], unchanged: [], failed: [...due] });
				warn("blocklist refresh failed");
			} finally {
				this.running = undefined;
			}
		})();
		return this.running;
	}

	private recordOutcome(res: Pick<RefreshResult, "updated" | "unchanged" | "failed">): void {
		for (const name of [...res.updated, ...res.unchanged]) this.failures.delete(name);
		for (const name of res.failed) {
			const count = (this.failures.get(name)?.count ?? 0) + 1;
			const wait = Math.min(FIRST_RETRY_MS * 2 ** (count - 1), LAST_RETRY_MS);
			this.failures.set(name, { count, until: this.deps.now() + wait });
		}
	}

	/** Force a refresh regardless of age or back-off (for `/blocklist refresh [smaller]`). */
	async refreshNow(
		cfg: BlocklistConfig,
		opts: { acceptSmaller?: boolean } = {},
	): Promise<{ warnings: string[]; updated: string[]; skipped: string[] }> {
		const cache = this.cache(cfg);
		const res = await cache.refresh(opts);
		this.recordOutcome(res);
		this.current = cache.load();
		this.currentKey = JSON.stringify(cfg.feeds);
		return res;
	}

	status(cfg: BlocklistConfig): ReturnType<BlocklistCache["status"]> {
		return this.cache(cfg).status();
	}
}
