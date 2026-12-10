/**
 * Exercises the Redis-backed stores against a real Redis. For the rate limiter
 * this is the only way to verify the Lua script's trim/count/insert sequence,
 * and for both it is the only way to verify that concurrent callers are
 * actually serialised rather than merely appearing to be under a fake.
 *
 * Skipped unless REDIS_URL is set. CI provides one; locally, run:
 *   docker compose up -d redis
 *   REDIS_URL=redis://localhost:6379 npm test
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRedisRateLimiter } from '../guardrails/rate-limiter.js';
import { createRedisDedupStore } from '../triage/dedup.js';
import { createRedisClient } from './redis.js';
import type { RedisClient } from './redis.js';

const redisUrl = process.env['REDIS_URL'];

describe.skipIf(!redisUrl)('createRedisRateLimiter against a real Redis', () => {
  let redis: RedisClient;
  // Unique per run so repeated runs do not inherit each other's windows.
  const keyPrefix = `test-${process.pid}`;

  beforeEach(async () => {
    redis ??= await createRedisClient(redisUrl!);
    // Clear the window between tests. Expressed via EVAL so the narrow
    // RedisClient interface does not need to grow a DEL just for tests.
    await redis.eval("redis.call('DEL', KEYS[1]) return 1", 1, `${keyPrefix}:ratelimit:agent-runs`);
  });

  afterAll(async () => {
    await (redis as unknown as { quit?: () => Promise<unknown> }).quit?.();
  });

  it('allows up to maxPerHour runs and then denies', async () => {
    const limiter = createRedisRateLimiter(redis, { maxPerHour: 3, maxPerDay: 100 }, { keyPrefix });

    expect(await limiter.checkAndConsume()).toBe(true);
    expect(await limiter.checkAndConsume()).toBe(true);
    expect(await limiter.checkAndConsume()).toBe(true);
    expect(await limiter.checkAndConsume()).toBe(false);
  });

  it('enforces the daily limit independently of the hourly one', async () => {
    const limiter = createRedisRateLimiter(redis, { maxPerHour: 100, maxPerDay: 2 }, { keyPrefix });

    expect(await limiter.checkAndConsume()).toBe(true);
    expect(await limiter.checkAndConsume()).toBe(true);
    expect(await limiter.checkAndConsume()).toBe(false);
  });

  it('reports counts that track consumption', async () => {
    const limiter = createRedisRateLimiter(redis, { maxPerHour: 10, maxPerDay: 10 }, { keyPrefix });

    await limiter.checkAndConsume();
    await limiter.checkAndConsume();

    expect(await limiter.getStats()).toEqual({ hourCount: 2, dayCount: 2 });
  });

  it('shares one window across separate limiter instances', async () => {
    const a = createRedisRateLimiter(redis, { maxPerHour: 2, maxPerDay: 100 }, { keyPrefix });
    const b = createRedisRateLimiter(redis, { maxPerHour: 2, maxPerDay: 100 }, { keyPrefix });

    expect(await a.checkAndConsume()).toBe(true);
    expect(await b.checkAndConsume()).toBe(true);
    // The limit is global, so the second instance sees the first's consumption.
    expect(await b.checkAndConsume()).toBe(false);
  });

  it('admits exactly maxPerHour runs under concurrent contention', async () => {
    const limiter = createRedisRateLimiter(redis, { maxPerHour: 5, maxPerDay: 100 }, { keyPrefix });

    const results = await Promise.all(Array.from({ length: 25 }, () => limiter.checkAndConsume()));

    expect(results.filter(Boolean)).toHaveLength(5);
  });
});

describe.skipIf(!redisUrl)('createRedisDedupStore against a real Redis', () => {
  let redis: RedisClient;
  const keyPrefix = `test-dedup-${process.pid}`;
  let issueCounter = 0;
  let issueId: string;

  beforeEach(async () => {
    redis ??= await createRedisClient(redisUrl!);
    // A fresh id per test, so tests never inherit each other's claims.
    issueId = `issue-${issueCounter++}`;
  });

  afterAll(async () => {
    await (redis as unknown as { quit?: () => Promise<unknown> }).quit?.();
  });

  it('claims an unseen issue', async () => {
    const store = createRedisDedupStore(redis, { keyPrefix });
    expect(await store.markIfNew(issueId)).toBe(true);
  });

  it('refuses a second claim on the same issue', async () => {
    const store = createRedisDedupStore(redis, { keyPrefix });
    await store.markIfNew(issueId);
    expect(await store.markIfNew(issueId)).toBe(false);
  });

  it('lets exactly one instance claim an issue under concurrent contention', async () => {
    // Separate store instances stand in for separate pipeline processes racing
    // on the same issue — exactly one must win, or the issue is fixed twice.
    const stores = Array.from({ length: 10 }, () => createRedisDedupStore(redis, { keyPrefix }));

    const results = await Promise.all(stores.map((store) => store.markIfNew(issueId)));

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('lets another instance claim an issue once it is released', async () => {
    const first = createRedisDedupStore(redis, { keyPrefix });
    const second = createRedisDedupStore(redis, { keyPrefix });
    await first.markIfNew(issueId);
    await first.release(issueId);

    expect(await second.markIfNew(issueId)).toBe(true);
    expect(await first.markIfNew(issueId)).toBe(false);
  });
});
