import { Redis } from 'ioredis';

/** "Time is something your system can be told": real time plus a shared offset. */
export interface ClockStore {
  offsetMs(): Promise<number>;
  advance(ms: number): Promise<number>;
}

export interface Clock {
  now(): Promise<Date>;
  advance(ms: number): Promise<number>;
}

export function createClock(store: ClockStore, base: () => number = Date.now): Clock {
  return {
    now: async () => new Date(base() + (await store.offsetMs())),
    advance: (ms) => {
      if (!Number.isInteger(ms) || ms < 0) throw new Error('The clock only moves forward');
      return store.advance(ms);
    },
  };
}

export function memoryClockStore(): ClockStore {
  let offset = 0;
  return { offsetMs: async () => offset, advance: async (ms) => (offset += ms) };
}

/** Shared through Redis so every process agrees on the time. */
export function redisClockStore(url: string, key = 'clock:offset-ms'): ClockStore {
  const redis = new Redis(url, { maxRetriesPerRequest: 3 });
  return {
    offsetMs: async () => Number((await redis.get(key)) ?? 0),
    advance: (ms) => redis.incrby(key, ms),
  };
}
