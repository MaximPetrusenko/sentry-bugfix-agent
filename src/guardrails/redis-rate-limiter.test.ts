/**
 * Unit tests for the Redis rate limiter's JavaScript half: the arguments handed
 * to EVAL and the parsing of its reply.
 *
 * These do NOT execute the Lua script — the fake returns canned replies. The
 * script's own logic is covered by redis-rate-limiter.integration.test.ts,
 * which runs against a real Redis.
 */
import { describe, it, expect } from 'vitest';
import { createRedisRateLimiter } from './rate-limiter.js';
import type { RedisClient } from '../store/redis.js';

interface EvalCall {
  script: string;
  numKeys: number;
  args: Array<string | number>;
}

function createFakeRedis(reply: unknown): RedisClient & { calls: EvalCall[] } {
  const calls: EvalCall[] = [];
  return {
    calls,
    set(): Promise<string | null> {
      throw new Error('not used by the rate limiter');
    },
    del(): Promise<number> {
      throw new Error('not used by the rate limiter');
    },
    eval(script, numKeys, ...args): Promise<unknown> {
      calls.push({ script, numKeys, args });
      return Promise.resolve(reply);
    },
  };
}

const config = { maxPerHour: 5, maxPerDay: 20 };

describe('createRedisRateLimiter', () => {
  it('allows the run when the script reports the slot was taken', async () => {
    const limiter = createRedisRateLimiter(createFakeRedis([1, 1, 1]), config);
    expect(await limiter.checkAndConsume()).toBe(true);
  });

  it('denies the run when the script reports the limit was hit', async () => {
    const limiter = createRedisRateLimiter(createFakeRedis([0, 5, 9]), config);
    expect(await limiter.checkAndConsume()).toBe(false);
  });

  it('passes the configured limits and window sizes to the script', async () => {
    const redis = createFakeRedis([1, 1, 1]);
    const limiter = createRedisRateLimiter(redis, config);
    await limiter.checkAndConsume();

    const call = redis.calls[0];
    expect(call?.numKeys).toBe(1);
    // key, now, maxHour, maxDay, member, hourMs, dayMs
    expect(call?.args[0]).toBe('bugfix-agent:ratelimit:agent-runs');
    expect(call?.args[2]).toBe(5);
    expect(call?.args[3]).toBe(20);
    expect(call?.args[5]).toBe(60 * 60 * 1000);
    expect(call?.args[6]).toBe(24 * 60 * 60 * 1000);
  });

  it('uses a distinct sorted-set member per run so entries do not collide', async () => {
    const redis = createFakeRedis([1, 1, 1]);
    const limiter = createRedisRateLimiter(redis, config);
    await limiter.checkAndConsume();
    await limiter.checkAndConsume();

    expect(redis.calls[0]?.args[4]).not.toBe(redis.calls[1]?.args[4]);
  });

  it('namespaces the key by prefix', async () => {
    const redis = createFakeRedis([1, 1, 1]);
    const limiter = createRedisRateLimiter(redis, config, { keyPrefix: 'acme' });
    await limiter.checkAndConsume();

    expect(redis.calls[0]?.args[0]).toBe('acme:ratelimit:agent-runs');
  });

  it('maps the stats reply onto hour and day counts', async () => {
    const limiter = createRedisRateLimiter(createFakeRedis([2, 7]), config);
    expect(await limiter.getStats()).toEqual({ hourCount: 2, dayCount: 7 });
  });
});
