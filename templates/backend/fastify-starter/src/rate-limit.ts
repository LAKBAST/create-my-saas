import { createClient, type RedisClientType } from 'redis';
import type { Config } from './config.js';

type Bucket = { timestamps: number[]; expiresAt: number };
type RateLimitPolicy = { limit: number; windowSeconds: number };
export type RateLimitResult = 'allowed' | 'limited' | 'unavailable';
const incrementScript = "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end; return count";
const within = <T>(operation: Promise<T>, timeoutMs: number): Promise<T> => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Redis timeout')), timeoutMs);
  operation.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});
const redisCommandTimeoutMs = 300;
const redisConnectTimeoutMs = 1_000;
const maxMemoryBuckets = 10_000;

/** A shared node-redis connection backs all instances; memory is development/test fallback only. */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private nextExpirationAt = Number.POSITIVE_INFINITY;
  private client?: RedisClientType;
  private connecting?: Promise<RedisClientType | undefined>;
  private retryAfter = 0;
  constructor(
    private readonly config: Config,
    private readonly maxEntries = maxMemoryBuckets,
  ) {}

  async consume(key: string, policy?: RateLimitPolicy): Promise<RateLimitResult> {
    if (!this.config.RATE_LIMIT_ENABLED) return 'allowed';
    const limit = policy?.limit ?? this.config.RATE_LIMIT_REQUESTS;
    const seconds = policy?.windowSeconds ?? this.config.RATE_LIMIT_WINDOW_SECONDS;
    const redis = await this.consumeRedis(key, limit, seconds);
    if (redis !== undefined) return redis ? 'allowed' : 'limited';
    if (this.config.environment === 'production' || this.config.environment === 'staging') return 'unavailable';
    return this.consumeMemory(key, limit, seconds);
  }

  async isRedisAvailable(timeoutMs = 500): Promise<boolean> {
    const client = await this.redis(timeoutMs);
    if (!client) return false;
    try { return (await within(client.ping(), timeoutMs)) === 'PONG'; }
    catch { this.markUnavailable(); return false; }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.connecting = undefined;
    if (client?.isOpen) await client.close();
  }

  private purgeExpiredBuckets(now: number): void {
    let earliest = Number.POSITIVE_INFINITY;
    for (const [entryKey, bucket] of this.buckets.entries()) {
      if (bucket.expiresAt <= now) this.buckets.delete(entryKey);
      else if (bucket.expiresAt < earliest) earliest = bucket.expiresAt;
    }
    this.nextExpirationAt = earliest;
  }

  private consumeMemory(key: string, limit: number, seconds: number): RateLimitResult {
    const now = Date.now();
    if (now >= this.nextExpirationAt) this.purgeExpiredBuckets(now);

    const cutoff = now - seconds * 1_000;
    const existing = this.buckets.get(key);
    const bucket = existing ?? { timestamps: [], expiresAt: now + seconds * 1_000 };
    while (bucket.timestamps[0] !== undefined && bucket.timestamps[0] <= cutoff) bucket.timestamps.shift();

    if (limit <= 0) {
      if (existing) this.buckets.delete(key);
      return 'limited';
    }
    if (bucket.timestamps.length >= limit) {
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
      return 'limited';
    }
    if (!existing) {
      while (this.buckets.size >= this.maxEntries) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
    } else {
      this.buckets.delete(key);
    }

    bucket.timestamps.push(now);
    bucket.expiresAt = now + seconds * 1_000;
    this.buckets.set(key, bucket);
    if (bucket.expiresAt < this.nextExpirationAt) this.nextExpirationAt = bucket.expiresAt;
    return 'allowed';
  }

  private async consumeRedis(key: string, limit: number, seconds: number): Promise<boolean | undefined> {
    const client = await this.redis(this.client?.isReady ? redisCommandTimeoutMs : redisConnectTimeoutMs);
    if (!client) return undefined;
    try {
      const window = Math.floor(Date.now() / (seconds * 1_000));
      const count = await within(client.eval(incrementScript, { keys: [`${this.config.RATE_LIMIT_PREFIX}:${key}:${window}`], arguments: [String(seconds)] }) as Promise<number>, redisCommandTimeoutMs);
      return Number(count) <= limit;
    } catch { this.markUnavailable(); return undefined; }
  }

  private async redis(timeoutMs: number): Promise<RedisClientType | undefined> {
    const url = this.config.REDIS_URL;
    if (!url || Date.now() < this.retryAfter) return undefined;
    try { if (!['redis:', 'rediss:'].includes(new URL(url).protocol)) return undefined; } catch { return undefined; }
    if (this.client?.isReady) return this.client;
    if (!this.client) {
      this.client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: redisConnectTimeoutMs, reconnectStrategy: (retries) => Math.min(50 * 2 ** retries, 1_000) } });
      this.client.on('error', () => undefined);
    }
    if (!this.connecting) {
      const client = this.client;
      this.connecting = this.waitForReady(client).catch(() => { this.markUnavailable(); return undefined; }).finally(() => { this.connecting = undefined; });
    }
    return within(this.connecting, timeoutMs).catch(() => { this.markUnavailable(); return undefined; });
  }

  private async waitForReady(client: RedisClientType): Promise<RedisClientType> {
    if (client.isReady) return client;
    if (!client.isOpen) await client.connect();
    if (client.isReady) return client;
    return new Promise<RedisClientType>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('Redis connection timeout')), redisConnectTimeoutMs);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        client.off('ready', ready);
        client.off('error', failed);
        error ? reject(error) : resolve(client);
      };
      const ready = () => finish();
      const failed = (error: Error) => finish(error);
      client.once('ready', ready);
      client.once('error', failed);
    });
  }

  private markUnavailable(): void { this.retryAfter = Date.now() + 250; }
}
