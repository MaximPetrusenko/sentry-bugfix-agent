import { describe, it, expect } from 'vitest';
import { createInMemoryDedupStore, createRedisDedupStore } from './dedup.js';
import type { RedisClient } from '../store/redis.js';

/** Fake implementing the SET NX EX semantics the dedup store relies on. */
function createFakeRedis(): RedisClient & { keys: Map<string, { value: string; ttl: number }> } {
  const keys = new Map<string, { value: string; ttl: number }>();
  return {
    keys,
    set(key, value, _mode, ttlSeconds, _condition): Promise<string | null> {
      if (keys.has(key)) return Promise.resolve(null);
      keys.set(key, { value, ttl: ttlSeconds });
      return Promise.resolve('OK');
    },
    eval(): Promise<unknown> {
      throw new Error('not used by the dedup store');
    },
  };
}

describe('createInMemoryDedupStore', () => {
  it('claims an unseen issue', async () => {
    const store = createInMemoryDedupStore();
    expect(await store.markIfNew('issue-1')).toBe(true);
  });

  it('refuses a second claim on the same issue', async () => {
    const store = createInMemoryDedupStore();
    await store.markIfNew('issue-1');
    expect(await store.markIfNew('issue-1')).toBe(false);
  });

  it('tracks issues independently', async () => {
    const store = createInMemoryDedupStore();
    await store.markIfNew('issue-1');
    expect(await store.markIfNew('issue-2')).toBe(true);
  });

  it('evicts the oldest entry beyond maxSize', async () => {
    const store = createInMemoryDedupStore(3);
    await store.markIfNew('a');
    await store.markIfNew('b');
    await store.markIfNew('c');
    await store.markIfNew('d'); // evicts 'a'

    // 'b' is still remembered (a refused claim does not mutate the store)
    expect(await store.markIfNew('b')).toBe(false);
    // 'a' was evicted, so it is claimable again
    expect(await store.markIfNew('a')).toBe(true);
  });
});

describe('createRedisDedupStore', () => {
  it('claims an unseen issue', async () => {
    const store = createRedisDedupStore(createFakeRedis());
    expect(await store.markIfNew('issue-1')).toBe(true);
  });

  it('lets exactly one of several concurrent callers claim an issue', async () => {
    const store = createRedisDedupStore(createFakeRedis());

    const results = await Promise.all([
      store.markIfNew('issue-1'),
      store.markIfNew('issue-1'),
      store.markIfNew('issue-1'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('namespaces keys by prefix and applies the configured ttl', async () => {
    const redis = createFakeRedis();
    const store = createRedisDedupStore(redis, { keyPrefix: 'acme', ttlSeconds: 60 });
    await store.markIfNew('issue-1');

    expect(redis.keys.get('acme:dedup:issue-1')?.ttl).toBe(60);
  });
});
