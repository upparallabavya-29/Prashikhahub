import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const storage = new AsyncLocalStorage<{ traceId: string }>();

/** Runs `fn` so that logs and outgoing events carry the same trace ID. */
export function withTrace<T>(traceId: string | undefined, fn: () => T): T {
  return storage.run({ traceId: traceId || randomUUID() }, fn);
}

export function currentTraceId(): string {
  return storage.getStore()?.traceId ?? randomUUID();
}
