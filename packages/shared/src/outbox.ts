import { asc, inArray, isNull, sql } from 'drizzle-orm';
import type { Broker } from './broker';
import type { Db } from './db';
import type { Envelope } from './events';
import type { Logger } from './logger';
import { inbox, outbox } from './messaging-schema';

/** Call inside the transaction that changes the state being announced. */
export async function enqueue(tx: Db, ...envelopes: Envelope[]) {
  if (envelopes.length === 0) return;
  await tx.insert(outbox).values(envelopes.map((e) => ({ id: e.id, type: e.type, envelope: e })));
}

/**
 * Publishes one batch of unsent events. If we die after publishing but before
 * committing, the batch is published again and consumers discard the repeat.
 */
export async function relayOutbox(db: Db, broker: Broker, batchSize = 50): Promise<number> {
  return db.transaction(async (tx) => {
    const batch = await tx
      .select({ seq: outbox.seq, envelope: outbox.envelope })
      .from(outbox)
      .where(isNull(outbox.sentAt))
      .orderBy(asc(outbox.seq))
      .limit(batchSize)
      .for('update', { skipLocked: true });
    for (const row of batch) await broker.publish(row.envelope as Envelope);
    if (batch.length > 0) {
      await tx
        .update(outbox)
        .set({ sentAt: sql`now()` })
        .where(inArray(outbox.seq, batch.map((row) => row.seq)));
    }
    return batch.length;
  });
}

export function startOutboxRelay(db: Db, broker: Broker, log: Logger, idleMs = 250) {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        if ((await relayOutbox(db, broker)) > 0) continue;
      } catch (error) {
        log.error({ error }, 'outbox relay failed; will retry');
      }
      await new Promise((resolve) => setTimeout(resolve, idleMs));
    }
  })();
  return async () => {
    stopped = true;
    await loop;
  };
}

/** Applies a message's effect exactly once per consumer. */
export async function consumeOnce(
  db: Db,
  consumer: string,
  messageId: string,
  apply: (tx: Db) => Promise<void>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(inbox)
      .values({ consumer, messageId })
      .onConflictDoNothing()
      .returning({ messageId: inbox.messageId });
    if (inserted.length === 0) return false;
    await apply(tx as unknown as Db);
    return true;
  });
}
