import { Redis } from 'ioredis';

/**
 * Small shared switches (fault injection, throttles). Redis in the platform,
 * memory in tests. Workers read them while running, so a scenario can
 * ask a worker to die at an exact point.
 */
export interface FlagStore {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  /** Atomically decrements a counter flag and returns the new value; undefined if unset. */
  countdown(name: string): Promise<number | undefined>;
  clear(name: string): Promise<void>;
}

/** Thrown by a test worker instead of exiting, so a test can "kill" a worker and restart it. */
export class SimulatedCrash extends Error {
  override name = 'SimulatedCrash';
}

/**
 * A place in a worker where a scenario may kill it. `after` is how many passes to allow
 * before dying; the flag is cleared when it fires, so the restarted worker carries on.
 * In the platform `die` exits the process without cleanup, like SIGKILL.
 */
export function crashPoint(flags: FlagStore, name: string, die: () => never = () => process.exit(137)) {
  return async () => {
    const left = await flags.countdown(`crash:${name}`);
    if (left !== undefined && left <= 0) {
      await flags.clear(`crash:${name}`);
      die();
    }
  };
}

export function memoryFlagStore(): FlagStore {
  const flags = new Map<string, string>();
  return {
    async get(name) {
      return flags.get(name);
    },
    async set(name, value) {
      flags.set(name, value);
    },
    async countdown(name) {
      const current = flags.get(name);
      if (current === undefined) return undefined;
      const next = Number(current) - 1;
      flags.set(name, String(next));
      return next;
    },
    async clear(name) {
      flags.delete(name);
    },
  };
}

export function redisFlagStore(url: string): FlagStore {
  const redis = new Redis(url, { maxRetriesPerRequest: 3 });
  const key = (name: string) => `flag:${name}`;
  return {
    async get(name) {
      return (await redis.get(key(name))) ?? undefined;
    },
    async set(name, value) {
      await redis.set(key(name), value);
    },
    async countdown(name) {
      // Only counts down a flag that exists, so unset stays unset.
      const script = `if redis.call('exists', KEYS[1]) == 1 then return redis.call('decr', KEYS[1]) end return nil`;
      const result = await redis.eval(script, 1, key(name));
      return result === null ? undefined : Number(result);
    },
    async clear(name) {
      await redis.del(key(name));
    },
  };
}
