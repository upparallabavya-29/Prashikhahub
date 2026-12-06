import { desc, eq, inArray, sql } from 'drizzle-orm';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { HttpError } from '../../../packages/shared/src/http';
import { enqueue } from '../../../packages/shared/src/outbox';
import { NORMALISATION_VERSION, validateKey } from './domain/scoring';
import { answerKeys, auditLog, keyReleaseItems, keyReleases } from './schema';

export const SERVICE = 'evaluation';
export const SCORING_CHUNK = 2000;

export async function audit(tx: Db, level: 'info' | 'alert', actor: string, action: string, detail?: unknown) {
  await tx.insert(auditLog).values({ level, actor, action, detail: detail ?? null });
}

/** Adds a new key version for one shift's paper. Existing versions are never edited. */
export async function addKey(db: Db, actor: string, shift: number, answers: string[], reason: string) {
  const problem = validateKey(answers);
  if (problem) throw new HttpError(400, problem);
  return db.transaction(async (tx) => {
    // Serialises version numbering for this shift.
    await tx.execute(sql`select pg_advisory_xact_lock(${1000 + shift})`);
    const [{ latest }] = await queryRows<{ latest: number | null }>(
      tx as unknown as Db,
      sql`select max(version) as latest from answer_keys where shift = ${shift}`,
    ).then((rows) => rows as [{ latest: number | null }]);
    const version = (latest ?? 0) + 1;
    const [row] = await tx.insert(answerKeys).values({ shift, version, answers, reason, createdBy: actor }).returning();
    await audit(tx as unknown as Db, 'info', actor, 'key.added', { shift, version, id: row!.id, reason });
    return { id: row!.id, shift, version };
  });
}

export async function latestReleaseId(db: Db): Promise<number | undefined> {
  const [row] = await db.select({ id: keyReleases.id }).from(keyReleases).orderBy(desc(keyReleases.id)).limit(1);
  return row?.id;
}

/** Announces scoring work for every sheet received so far, in chunks. Safe to repeat: scoring skips scored sheets. */
export async function enqueueScoring(tx: Db, releaseId: number, fromOrdinal = 0, toOrdinal?: number) {
  let top = toOrdinal;
  if (top === undefined) {
    const rows = await queryRows<{ top: number | null }>(tx, sql`select max(ordinal) as top from sheets`);
    top = Number(rows[0]?.top ?? 0) + 1;
  }
  for (let from = fromOrdinal; from < top; from += SCORING_CHUNK) {
    await enqueue(
      tx,
      createEvent(SERVICE, 'scoring.requested', { releaseId, fromOrdinal: from, toOrdinal: Math.min(from + SCORING_CHUNK, top) }),
    );
  }
}

/**
 * A release names one key version per shift. Creating it starts rescoring: every sheet
 * whose shift now has a different key version gets a new, additional score.
 */
export async function createRelease(
  db: Db,
  actor: string,
  input: { label: string; reason: string; keys: Record<1 | 2 | 3, number>; normalisationVersion?: string },
) {
  const ids = [input.keys[1], input.keys[2], input.keys[3]];
  const found = await db.select().from(answerKeys).where(inArray(answerKeys.id, ids));
  for (const shift of [1, 2, 3] as const) {
    const key = found.find((k) => k.id === input.keys[shift]);
    if (!key) throw new HttpError(400, `No answer key ${input.keys[shift]}`);
    if (key.shift !== shift) throw new HttpError(400, `Key ${key.id} is for shift ${key.shift}, not shift ${shift}`);
  }
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [release] = await t
      .insert(keyReleases)
      .values({ label: input.label, reason: input.reason, normalisationVersion: input.normalisationVersion ?? NORMALISATION_VERSION, createdBy: actor })
      .returning();
    await t.insert(keyReleaseItems).values([1, 2, 3].map((shift) => ({ releaseId: release!.id, shift, answerKeyId: input.keys[shift as 1 | 2 | 3] })));
    await audit(t, 'info', actor, 'release.created', { releaseId: release!.id, keys: input.keys, reason: input.reason, normalisationVersion: release!.normalisationVersion });
    await enqueueScoring(t, release!.id);
    return { releaseId: release!.id };
  });
}

export async function getRelease(db: Db, releaseId: number) {
  const [release] = await db.select().from(keyReleases).where(eq(keyReleases.id, releaseId));
  if (!release) throw new HttpError(404, 'No such release');
  const items = await db.select().from(keyReleaseItems).where(eq(keyReleaseItems.releaseId, releaseId));
  return { ...release, keys: Object.fromEntries(items.map((i) => [i.shift, i.answerKeyId])) as Record<number, number> };
}
