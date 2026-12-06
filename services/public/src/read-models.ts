import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { Cache } from '../../../packages/shared/src/cache';
import type { Clock } from '../../../packages/shared/src/clock';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { parsePayload, type Envelope } from '../../../packages/shared/src/events';
import { consumeOnce } from '../../../packages/shared/src/outbox';
import { parseQrToken } from '../../../packages/shared/src/qr';
import { cardStatus, resultRows, revisions } from './schema';

/** Cards: events may arrive twice, late or out of order; versions only move forward. */
export async function applyCardEvent(db: Db, envelope: Envelope) {
  await consumeOnce(db, 'public.cards', envelope.id, async (tx) => {
    if (envelope.type === 'admitcards.ready') {
      const { cards } = parsePayload('admitcards.ready', envelope);
      for (const c of cards) {
        await tx
          .insert(cardStatus)
          .values({ applicantId: c.applicantId, currentVersion: c.version, centre: c.centre, shift: c.shift, maskedName: c.maskedName })
          .onConflictDoUpdate({
            target: cardStatus.applicantId,
            set: {
              currentVersion: sql`greatest(${cardStatus.currentVersion}, excluded.current_version)`,
              // The details always describe the newest version seen.
              centre: sql`case when excluded.current_version >= ${cardStatus.currentVersion} then excluded.centre else ${cardStatus.centre} end`,
              shift: sql`case when excluded.current_version >= ${cardStatus.currentVersion} then excluded.shift else ${cardStatus.shift} end`,
              maskedName: sql`case when excluded.current_version >= ${cardStatus.currentVersion} then excluded.masked_name else ${cardStatus.maskedName} end`,
              updatedAt: sql`now()`,
            },
          });
      }
    } else if (envelope.type === 'admitcard.invalidated') {
      const p = parsePayload('admitcard.invalidated', envelope);
      await tx
        .insert(cardStatus)
        .values({ applicantId: p.applicantId, invalidatedUpTo: p.version })
        .onConflictDoUpdate({
          target: cardStatus.applicantId,
          set: { invalidatedUpTo: sql`greatest(${cardStatus.invalidatedUpTo}, excluded.invalidated_up_to)`, updatedAt: sql`now()` },
        });
    }
  });
}

export type CheckStatus = 'valid' | 'replaced' | 'unknown' | 'forged';

/** The public QR check. No photo, no date of birth, only initials of the name. */
export async function verifyCard(db: Db, qrSecret: string, token: string) {
  const parsed = parseQrToken(token, qrSecret);
  if (!parsed) return { status: 'forged' as CheckStatus, valid: false, message: 'This code was not issued by the board.' };
  const [row] = await db.select().from(cardStatus).where(eq(cardStatus.applicantId, parsed.applicantId));
  if (!row || row.currentVersion === 0) {
    return { status: 'unknown' as CheckStatus, valid: false, message: 'No card has been issued for this code yet.' };
  }
  const live = parsed.version === row.currentVersion && row.currentVersion > row.invalidatedUpTo;
  if (!live) {
    return {
      status: 'replaced' as CheckStatus,
      valid: false,
      message: 'This card has been replaced or withdrawn. Do not accept it.',
      latestVersion: row.currentVersion,
    };
  }
  return { status: 'valid' as CheckStatus, valid: true, message: 'Valid admit card.', name: row.maskedName, centre: row.centre, shift: row.shift, version: parsed.version };
}

export async function candidateCardState(db: Db, applicantId: string) {
  const [row] = await db.select().from(cardStatus).where(eq(cardStatus.applicantId, applicantId));
  if (!row || row.currentVersion === 0) return { state: 'not-ready' as const };
  if (row.currentVersion <= row.invalidatedUpTo) return { state: 'regenerating' as const, replacedVersion: row.invalidatedUpTo };
  return { state: 'ready' as const, version: row.currentVersion, centre: row.centre, shift: row.shift };
}

/** Results: each revision is stored whole and embargoed until its minute, and only when every row has arrived. */
export async function applyResultsEvent(db: Db, cache: Cache, envelope: Envelope) {
  const p = parsePayload('results.revision-published', envelope);
  await consumeOnce(db, 'public.results', envelope.id, async (tx) => {
    await tx
      .insert(revisions)
      .values({ revision: p.revision, publishAt: new Date(p.publishAt), reason: p.reason, total: p.total, received: 0 })
      .onConflictDoNothing();
    const inserted = await tx
      .insert(resultRows)
      .values(
        p.results.map((r) => ({
          revision: p.revision,
          applicantId: r.applicantId,
          dateOfBirth: r.dateOfBirth,
          shift: r.shift,
          rawQuarters: r.rawQuarters,
          normalised: r.normalised,
          rank: r.rank,
          correct: r.correct,
          wrong: r.wrong,
          blank: r.blank,
          releaseId: r.releaseId,
          explanation: r.explanation ?? null,
        })),
      )
      .onConflictDoNothing()
      .returning({ applicantId: resultRows.applicantId });
    await tx
      .update(revisions)
      .set({ received: sql`${revisions.received} + ${inserted.length}` })
      .where(eq(revisions.revision, p.revision));
  });
  await Promise.all(p.results.map((r) => cache.del(`results:${r.applicantId}`)));
}

export interface LookupDeps {
  clock: Clock;
  cache: Cache;
}

interface StoredRow {
  revision: number;
  dateOfBirth: string;
  shift: number;
  rawQuarters: number;
  normalised: number;
  rank: number;
  correct: number;
  wrong: number;
  blank: number;
  releaseId: number;
  explanation: unknown;
}

/** A revision is live when its minute has come and all of it has arrived. Everyone sees the same answer. */
export async function liveRevisions(db: Db, clock: Clock) {
  const now = await clock.now();
  const all = await db.select().from(revisions).orderBy(asc(revisions.revision));
  return all.filter((r) => r.publishAt.getTime() <= now.getTime() && r.received >= r.total);
}

/**
 * A candidate's results: every live revision, newest first, with the reason for each change.
 * The date of birth must match; a wrong ID and a wrong date answer identically.
 */
export async function lookupResult(db: Db, deps: LookupDeps, applicantId: string, dateOfBirth: string) {
  const live = await liveRevisions(db, deps.clock);
  if (live.length === 0) return { found: false as const, published: false as const };
  const cacheKey = `results:${applicantId}`;
  let rows: StoredRow[];
  const cached = await deps.cache.get(cacheKey);
  if (cached) rows = JSON.parse(cached) as StoredRow[];
  else {
    rows = await db
      .select({
        revision: resultRows.revision,
        dateOfBirth: resultRows.dateOfBirth,
        shift: resultRows.shift,
        rawQuarters: resultRows.rawQuarters,
        normalised: resultRows.normalised,
        rank: resultRows.rank,
        correct: resultRows.correct,
        wrong: resultRows.wrong,
        blank: resultRows.blank,
        releaseId: resultRows.releaseId,
        explanation: resultRows.explanation,
      })
      .from(resultRows)
      .where(eq(resultRows.applicantId, applicantId))
      .orderBy(asc(resultRows.revision));
    await deps.cache.set(cacheKey, JSON.stringify(rows), 60);
  }
  const liveNumbers = new Set(live.map((r) => r.revision));
  const mine = rows.filter((r) => liveNumbers.has(r.revision));
  if (mine.length === 0 || mine[0]!.dateOfBirth !== dateOfBirth) return { found: false as const, published: true as const };
  const byRevision = new Map(live.map((r) => [r.revision, r]));
  const history = mine.map((r, index) => {
    const meta = byRevision.get(r.revision)!;
    const previous = mine[index - 1];
    return {
      revision: r.revision,
      publishedAt: meta.publishAt.toISOString(),
      reason: meta.reason,
      shift: r.shift,
      rawMarks: r.rawQuarters / 4,
      normalisedMarks: r.normalised,
      rank: r.rank,
      correct: r.correct,
      wrong: r.wrong,
      blank: r.blank,
      explanation:
        r.explanation ??
        (previous ? { summary: 'Your marks, normalised marks and rank are unchanged from the previous revision.', changes: [] } : null),
    };
  });
  return { found: true as const, published: true as const, applicantId, latest: history[history.length - 1]!.revision, revisions: history.reverse() };
}

/**
 * The merit list of a live revision for a department, a page at a time, best rank first. It carries
 * only what selection needs (ID, rank, normalised marks): no names, birth dates or answers.
 */
export async function meritPage(db: Db, clock: Clock, revision: number, afterRank: number, limit: number) {
  const live = (await liveRevisions(db, clock)).find((r) => r.revision === revision);
  if (!live) return undefined;
  const rows = await db
    .select({ applicantId: resultRows.applicantId, rank: resultRows.rank, normalised: resultRows.normalised, shift: resultRows.shift })
    .from(resultRows)
    .where(and(eq(resultRows.revision, revision), gt(resultRows.rank, afterRank)))
    .orderBy(asc(resultRows.rank))
    .limit(limit);
  return { revision, total: live.total, publishedAt: live.publishAt.toISOString(), results: rows, next: rows.length === limit ? rows[rows.length - 1]!.rank : null };
}

export async function publicationStatus(db: Db, clock: Clock) {
  const now = await clock.now();
  const all = await db.select().from(revisions).orderBy(asc(revisions.revision));
  return {
    now: now.toISOString(),
    revisions: all.map((r) => ({
      revision: r.revision,
      publishAt: r.publishAt.toISOString(),
      reason: r.reason,
      live: r.publishAt.getTime() <= now.getTime() && r.received >= r.total,
      received: r.received,
      total: r.total,
    })),
  };
}

export async function cardCounts(db: Db, applicantIds: string[]) {
  if (applicantIds.length === 0) return 0;
  const rows = await db.select({ id: cardStatus.applicantId }).from(cardStatus).where(and(inArray(cardStatus.applicantId, applicantIds), sql`${cardStatus.currentVersion} > 0`));
  return rows.length;
}

export async function readModelCounts(db: Db) {
  const [row] = await queryRows<{ cards: number; results: number; revisions: number }>(
    db,
    sql`select (select count(*)::int from card_status) as cards, (select count(*)::int from result_rows) as results, (select count(*)::int from revisions) as revisions`,
  );
  return row!;
}
