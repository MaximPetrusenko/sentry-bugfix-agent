import type { RedisClient } from '../store/redis.js';

export interface DedupStore {
  /**
   * Atomically claim an issue. Resolves true when this caller is the first to
   * claim it and should proceed, false when it was already claimed.
   *
   * This is deliberately a single operation rather than a separate
   * has/mark pair: with a store shared between instances, a check followed by
   * a mark is a check-then-act race in which two instances both observe
   * "unprocessed" and both dispatch an agent run for the same issue.
   */
  markIfNew(issueId: string): Promise<boolean>;
}

/**
 * In-memory dedup store. State does not survive a restart and is not shared
 * between instances — use {@link createRedisDedupStore} for multi-instance
 * deployments.
 */
export function createInMemoryDedupStore(maxSize = 50_000): DedupStore {
  const processed = new Set<string>();
  const insertionOrder: string[] = [];

  return {
    markIfNew(issueId: string): Promise<boolean> {
      if (processed.has(issueId)) return Promise.resolve(false);

      processed.add(issueId);
      insertionOrder.push(issueId);

      // Evict oldest entries when we exceed maxSize
      while (insertionOrder.length > maxSize) {
        const oldest = insertionOrder.shift();
        if (oldest !== undefined) processed.delete(oldest);
      }

      return Promise.resolve(true);
    },
  };
}

export interface RedisDedupOptions {
  /** How long a claim is remembered. Defaults to 7 days. */
  ttlSeconds?: number;
  keyPrefix?: string;
}

/**
 * Redis-backed dedup store, shared across instances and durable across
 * restarts.
 *
 * The claim is a single `SET key value EX <ttl> NX`, which Redis executes
 * atomically — exactly one caller can observe the key as absent, so exactly
 * one instance proceeds with a given issue.
 */
export function createRedisDedupStore(
  redis: RedisClient,
  options: RedisDedupOptions = {},
): DedupStore {
  const ttlSeconds = options.ttlSeconds ?? 7 * 24 * 60 * 60;
  const keyPrefix = options.keyPrefix ?? 'bugfix-agent';

  return {
    async markIfNew(issueId: string): Promise<boolean> {
      const result = await redis.set(
        `${keyPrefix}:dedup:${issueId}`,
        new Date().toISOString(),
        'EX',
        ttlSeconds,
        'NX',
      );
      return result === 'OK';
    },
  };
}
