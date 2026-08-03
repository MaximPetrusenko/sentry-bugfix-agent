import { randomUUID } from 'crypto';
import type { RedisClient } from '../store/redis.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RateLimiterConfig {
  maxPerHour: number;
  maxPerDay: number;
}

export interface RateLimiterStats {
  hourCount: number;
  dayCount: number;
}

export interface RateLimiter {
  checkAndConsume(): Promise<boolean>;
  getStats(): Promise<RateLimiterStats>;
}

/**
 * Sliding-window rate limiter held in process memory. Counts are lost on
 * restart and are per-instance, so N instances each allow the configured
 * limit — use {@link createRedisRateLimiter} for multi-instance deployments.
 */
export function createRateLimiter(config: RateLimiterConfig): RateLimiter {
  const hourly: number[] = [];
  const daily: number[] = [];

  function prune(timestamps: number[], windowMs: number): void {
    const cutoff = Date.now() - windowMs;
    let i = 0;
    while (i < timestamps.length && (timestamps[i] ?? 0) < cutoff) i++;
    timestamps.splice(0, i);
  }

  return {
    checkAndConsume(): Promise<boolean> {
      const now = Date.now();
      prune(hourly, HOUR_MS);
      prune(daily, DAY_MS);

      if (hourly.length >= config.maxPerHour) return Promise.resolve(false);
      if (daily.length >= config.maxPerDay) return Promise.resolve(false);

      hourly.push(now);
      daily.push(now);
      return Promise.resolve(true);
    },

    getStats(): Promise<RateLimiterStats> {
      prune(hourly, HOUR_MS);
      prune(daily, DAY_MS);
      return Promise.resolve({ hourCount: hourly.length, dayCount: daily.length });
    },
  };
}

/**
 * Both windows are tracked in a single sorted set keyed by timestamp: the day
 * count is the whole set (entries older than a day are trimmed first) and the
 * hour count is the subset scored within the last hour.
 *
 * Running this as a script keeps the trim/count/insert sequence atomic, so
 * concurrent instances cannot both read an under-limit count and both insert.
 */
const CONSUME_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local maxHour = tonumber(ARGV[2])
local maxDay = tonumber(ARGV[3])
local member = ARGV[4]
local hourMs = tonumber(ARGV[5])
local dayMs = tonumber(ARGV[6])

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - dayMs)
local dayCount = redis.call('ZCARD', key)
local hourCount = redis.call('ZCOUNT', key, now - hourMs, '+inf')

if hourCount >= maxHour or dayCount >= maxDay then
  return {0, hourCount, dayCount}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, dayMs)
return {1, hourCount + 1, dayCount + 1}
`;

const STATS_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local hourMs = tonumber(ARGV[2])
local dayMs = tonumber(ARGV[3])

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - dayMs)
return {redis.call('ZCOUNT', key, now - hourMs, '+inf'), redis.call('ZCARD', key)}
`;

export interface RedisRateLimiterOptions {
  keyPrefix?: string;
}

/**
 * Redis-backed sliding-window rate limiter with the same semantics as the
 * in-memory one, but with the window shared across every instance.
 */
export function createRedisRateLimiter(
  redis: RedisClient,
  config: RateLimiterConfig,
  options: RedisRateLimiterOptions = {},
): RateLimiter {
  const key = `${options.keyPrefix ?? 'bugfix-agent'}:ratelimit:agent-runs`;

  return {
    async checkAndConsume(): Promise<boolean> {
      const result = (await redis.eval(
        CONSUME_SCRIPT,
        1,
        key,
        Date.now(),
        config.maxPerHour,
        config.maxPerDay,
        randomUUID(),
        HOUR_MS,
        DAY_MS,
      )) as [number, number, number];

      return result[0] === 1;
    },

    async getStats(): Promise<RateLimiterStats> {
      const result = (await redis.eval(STATS_SCRIPT, 1, key, Date.now(), HOUR_MS, DAY_MS)) as [
        number,
        number,
      ];

      return { hourCount: result[0], dayCount: result[1] };
    },
  };
}
