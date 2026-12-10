/**
 * Minimal structural interface for the Redis commands this project uses.
 *
 * The store implementations depend on this interface rather than on `ioredis`
 * directly, so they can be unit-tested against a fake and so an alternative
 * client can be substituted. The shape is ioredis-compatible.
 */
export interface RedisClient {
  /** `SET key value EX <ttl> NX` — resolves to 'OK' when set, null when the key existed. */
  set(
    key: string,
    value: string,
    mode: 'EX',
    ttlSeconds: number,
    condition: 'NX',
  ): Promise<string | null>;

  /** `DEL key` — resolves to the number of keys removed. */
  del(key: string): Promise<number>;

  /** `EVAL script numKeys ...args` — used for the atomic sliding-window rate limiter. */
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

/**
 * Construct an ioredis client from a connection URL.
 *
 * Imported lazily so that deployments which never configure Redis do not pay
 * the cost of loading the driver or opening a connection.
 */
export async function createRedisClient(url: string): Promise<RedisClient> {
  // No cast needed: ioredis structurally satisfies RedisClient, which keeps the
  // interface honest — it fails to compile if the two ever drift apart.
  const { Redis } = await import('ioredis');
  return new Redis(url);
}
