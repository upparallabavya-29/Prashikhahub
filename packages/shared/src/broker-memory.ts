import type { Broker, Handler } from './broker';
import { PoisonMessageError, type Envelope } from './events';
import { queues, type QueueName, type QueueSpec } from './topology';
import { withTrace } from './trace';

interface Item {
  envelope: Envelope;
  attempt: number;
}

/**
 * In-process broker for tests: same routing and dead-letter rules, no delays. Like the real
 * broker, every queue is consumed independently, one message at a time (prefetch 1), so a slow or
 * paused consumer on one queue does not hold up the others.
 */
export function createMemoryBroker() {
  const pending = new Map<QueueName, Item[]>();
  const handlers = new Map<QueueName, Handler>();
  const active = new Set<QueueName>();
  const dead: { queue: QueueName; envelope: Envelope; reason: string }[] = [];
  let delivered = 0;

  async function deliver(queue: QueueName, item: Item) {
    delivered += 1;
    try {
      await withTrace(item.envelope.traceId, () => handlers.get(queue)!(item.envelope));
    } catch (error) {
      const spec: QueueSpec = queues[queue];
      if (!(error instanceof PoisonMessageError) && item.attempt < spec.retryDelaysMs.length) {
        (pending.get(queue) ?? []).push({ envelope: item.envelope, attempt: item.attempt + 1 });
      } else {
        dead.push({ queue, envelope: item.envelope, reason: (error as Error).message });
      }
    }
  }

  function kick(queue: QueueName) {
    if (active.has(queue) || !handlers.has(queue)) return;
    active.add(queue);
    void (async () => {
      try {
        for (;;) {
          const item = pending.get(queue)?.shift();
          if (!item) return;
          await deliver(queue, item);
        }
      } finally {
        active.delete(queue);
      }
    })();
  }

  const broker: Broker = {
    async publish(envelope) {
      for (const [name, spec] of Object.entries(queues) as [QueueName, QueueSpec][]) {
        if (!(spec.types as string[]).includes(envelope.type)) continue;
        const list = pending.get(name) ?? [];
        list.push({ envelope: structuredClone(envelope), attempt: 0 });
        pending.set(name, list);
        kick(name);
      }
    },
    async consume(queue, handler) {
      handlers.set(queue, handler);
      if (!pending.has(queue)) pending.set(queue, []);
      kick(queue);
    },
    async close() {},
  };

  /** Waits until every queue with a consumer is empty and idle; returns messages delivered meanwhile. */
  async function drain(): Promise<number> {
    const before = delivered;
    for (;;) {
      const busy = active.size > 0 || [...pending].some(([queue, list]) => list.length > 0 && handlers.has(queue));
      if (!busy) return delivered - before;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /** Messages waiting on a queue (not counting one being handled). */
  const depth = (queue: QueueName) => pending.get(queue)?.length ?? 0;

  return { ...broker, drain, dead, depth };
}
