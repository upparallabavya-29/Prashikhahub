import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { chunk, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { HttpError } from '../../../packages/shared/src/http';
import type { ObjectStore } from '../../../packages/shared/src/objectstore';
import { enqueue } from '../../../packages/shared/src/outbox';
import { pngProblem } from '../../../packages/shared/src/png';
import { demoApplicants } from './demo';
import { applicants, feeWaivers, feePayments } from './schema';

const SERVICE = 'registration';

/** The announced shape of an eligible applicant (event `applicants.eligible`, version 2). */
export const toEligible = (r: typeof applicants.$inferSelect) => ({
  applicantId: r.applicantId,
  appliedAt: r.appliedAt,
  preferences: [r.preference1, r.preference2, r.preference3] as [string, string, string],
  needsGroundFloor: r.needsGroundFloor,
  needsScribe: r.needsScribe,
  fullName: r.fullName,
  dateOfBirth: r.dateOfBirth,
  photoVersion: r.photoVersion,
});

/**
 * The shape this process announces. A deployment is rolled out one process at a time, so for a while old and new
 * producers announce side by side; version 1 is what the old one sent (no profile). Only a scenario changes it, and
 * only through the test controls.
 */
let producerVersion: 1 | 2 = 2;
export const setProducerVersion = (version: 1 | 2) => void (producerVersion = version);
export const getProducerVersion = () => producerVersion;

/** The `applicants.eligible` event for these applicants, in the shape this process currently announces. */
export function eligibleEvent(rows: (typeof applicants.$inferSelect)[]) {
  if (producerVersion === 1) {
    const old = rows.map((r) => ({
      applicantId: r.applicantId,
      appliedAt: r.appliedAt,
      preferences: [r.preference1, r.preference2, r.preference3] as [string, string, string],
      needsGroundFloor: r.needsGroundFloor,
      needsScribe: r.needsScribe,
    }));
    return createEvent(SERVICE, 'applicants.eligible', { applicants: old }, undefined, 1);
  }
  return createEvent(SERVICE, 'applicants.eligible', { applicants: rows.map(toEligible) });
}

/**
 * Announces these applicants' profiles again, in the current shape. Used after an upgrade, so that services that
 * could not use the old shape's missing fields learn them. Safe to repeat: consumers keep the same data.
 */
export async function reannounceEligible(db: Db, ids: string[]) {
  let sent = 0;
  for (const part of chunk(ids, 1000)) {
    await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(applicants)
        .where(and(inArray(applicants.applicantId, part), ne(applicants.feeStatus, 'unpaid')))
        .orderBy(asc(applicants.applicantId));
      if (rows.length === 0) return;
      await enqueue(tx as unknown as Db, eligibleEvent(rows));
      sent += rows.length;
    });
  }
  return sent;
}

/** Inserts synthetic fee-paid or waived applicants. Safe to repeat. */
export async function seedApplicants(db: Db, seed: number, from: number, count: number, districts = 30) {
  let inserted = 0;
  for (const batch of chunk(demoApplicants(seed, from, count, districts), 2000)) {
    const rows = await db
      .insert(applicants)
      .values(
        batch.map((a) => ({
          applicantId: a.applicantId,
          fullName: a.fullName,
          dateOfBirth: a.dateOfBirth,
          appliedAt: a.appliedAt,
          preference1: a.preferences[0],
          preference2: a.preferences[1],
          preference3: a.preferences[2],
          needsGroundFloor: a.needsGroundFloor,
          needsScribe: a.needsScribe,
          feeStatus: a.feeStatus,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: applicants.applicantId });
    inserted += rows.length;
  }
  return inserted;
}

/**
 * Announces newly eligible applicants in batches. Each batch is marked and its
 * event stored in one transaction, so a crash loses and repeats nothing.
 */
export async function announceEligible(db: Db, batchSize = 1000, maxBatches = Infinity): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const sent = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(applicants)
        .where(and(ne(applicants.feeStatus, 'unpaid'), eq(applicants.eligibilityAnnounced, false)))
        .orderBy(asc(applicants.applicantId))
        .limit(batchSize)
        .for('update', { skipLocked: true });
      if (rows.length === 0) return 0;
      await enqueue(tx as unknown as Db, eligibleEvent(rows));
      await tx
        .update(applicants)
        .set({ eligibilityAnnounced: true })
        .where(inArray(applicants.applicantId, rows.map((r) => r.applicantId)));
      return rows.length;
    });
    if (sent === 0) break;
    total += sent;
  }
  return total;
}

/**
 * Replaces a candidate's photo. The new version number and its announcement commit together, so the
 * cards service always hears of a photo that exists, and each change is a new, numbered version.
 */
export async function updatePhoto(db: Db, store: ObjectStore, applicantId: string, bytes: Buffer) {
  const problem = pngProblem(bytes);
  if (problem) throw new HttpError(400, `The photo is not a valid PNG image: ${problem}`);
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [current] = await t.select().from(applicants).where(eq(applicants.applicantId, applicantId)).for('update');
    if (!current) throw new HttpError(404, 'No such applicant');
    // The same picture sent again (a retry, a double click) is not a change: no new version, no new card.
    if (current.photoKey) {
      const existing = await store.get(current.photoKey);
      if (existing && Buffer.compare(Buffer.from(existing), bytes) === 0) return { applicantId, photoVersion: current.photoVersion };
    }
    const photoVersion = current.photoVersion + 1;
    const photoKey = `photos/${applicantId}/v${photoVersion}.png`;
    await store.put(photoKey, bytes, 'image/png');
    await t.update(applicants).set({ photoVersion, photoKey }).where(eq(applicants.applicantId, applicantId));
    await enqueue(t, createEvent(SERVICE, 'applicant.photo-updated', { applicantId, photoVersion, photoKey }));
    return { applicantId, photoVersion };
  });
}

export async function applicantSummary(db: Db) {
  return db
    .select({
      feeStatus: applicants.feeStatus,
      announced: applicants.eligibilityAnnounced,
      count: sql<number>`count(*)::int`,
    })
    .from(applicants)
    .groupBy(applicants.feeStatus, applicants.eligibilityAnnounced);
}

/**
 * Waives the exam fee for an eligible applicant (the brief: "a full waiver for eligible applicants").
 * The waiver is recorded, the applicant becomes eligible and the exam service is told, all in one transaction,
 * exactly as for a confirmed payment. Repeating it changes nothing.
 *
 * Refused once any payment attempt exists: a late gateway callback could still charge the applicant, who
 * would then be both waived and charged. Such a case needs a person to decide, not this endpoint.
 */
export async function grantWaiver(db: Db, applicantId: string, actor: string, reason: string) {
  return db.transaction(async (tx) => {
    const [applicant] = await tx.select().from(applicants).where(eq(applicants.applicantId, applicantId)).for('update');
    if (!applicant) throw new HttpError(404, 'No such applicant');
    if (applicant.feeStatus === 'waived') return { applicantId, feeStatus: 'waived' as const, changed: false };
    if (applicant.feeStatus === 'paid') throw new HttpError(409, 'The fee is already paid; a waiver cannot undo a charge');
    const [attempt] = await tx.select({ status: feePayments.status }).from(feePayments).where(eq(feePayments.applicantId, applicantId));
    if (attempt) throw new HttpError(409, `A payment attempt exists (${attempt.status}); it must be resolved by a person before a waiver`);
    await tx.insert(feeWaivers).values({ applicantId, grantedBy: actor, reason });
    const [updated] = await tx
      .update(applicants)
      .set({ feeStatus: 'waived', eligibilityAnnounced: true })
      .where(eq(applicants.applicantId, applicantId))
      .returning();
    await enqueue(tx as unknown as Db, eligibleEvent([updated!]));
    return { applicantId, feeStatus: 'waived' as const, changed: true };
  });
}
