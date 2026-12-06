import { Redis } from 'ioredis';

/** A cache never holds the only copy of anything: losing it only makes reads slower. */
export interface Cache {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
}

export function memoryCache(now: () => number = Date.now): Cache & { size(): number } {
  const entries = new Map<string, { value: string; expires: number }>();
  return {
    async get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expires <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    async set(key, value, ttlSeconds) {
      entries.set(key, { value, expires: now() + ttlSeconds * 1000 });
    },
    async del(key) {
      entries.delete(key);
    },
    size: () => entries.size,
  };
}

/** Redis cache. If Redis is down, reads fall through to the database instead of failing. */
export function redisCache(url: string): Cache {
  const redis = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
  redis.on('error', () => {});
  return {
    async get(key) {
      try {
        return (await redis.get(`cache:${key}`)) ?? undefined;
      } catch {
        return undefined;
      }
    },
    async set(key, value, ttlSeconds) {
      try {
        await redis.set(`cache:${key}`, value, 'EX', ttlSeconds);
      } catch {
        /* a cache failure is not a request failure */
      }
    },
    async del(key) {
      try {
        await redis.del(`cache:${key}`);
      } catch {
        /* see above */
      }
    },
  };
}
