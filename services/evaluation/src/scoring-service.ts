import { asc, eq, sql } from 'drizzle-orm';
import type { Clock } from '../../../packages/shared/src/clock';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { HttpError } from '../../../packages/shared/src/http';
import { enqueue } from '../../../packages/shared/src/outbox';
import {
  emptyGroup,
  explainKeyChange,
  normaliseCenti,
  scoreSheet,
  statsOf,
  type Group,
} from './domain/scoring';
import { audit, getRelease, latestReleaseId, SERVICE } from './keys';
import {
  answerKeys,
  releaseResults,
  releaseStats,
  resultRevisions,
  revisionExplanations,
  scores,
  sheets,
} from './schema';

/** Sheets scored per database round trip; the environment can lower it so a test can stop a worker halfway. */
const batchSize = () => Math.max(1, Number(process.env.SCORING_BATCH_SIZE) || 500);

export interface ScoringHooks {
  /** Fault-injection point, called before each batch of sheets is scored. */
  beforeBatch?: (scoredSoFar: number) => Promise<void>;
}

/**
 * Scores the sheets in an ordinal range against the key version this release names for
 * each sheet's shift. Sheets already scored under that key are skipped, so a repeated or
 * resumed message does the remaining work and nothing twice.
 */
export async function scoreRange(db: Db, releaseId: number, fromOrdinal: number, toOrdinal: number, hooks: ScoringHooks = {}) {
  const release = await getRelease(db, releaseId);
  const keyIds = Object.values(release.keys);
  const keys = new Map<number, string[]>();
  for (const id of keyIds) {
    const [row] = await db.select().from(answerKeys).where(eq(answerKeys.id, id));
    keys.set(id, row!.answers);
  }
  let cursor = fromOrdinal;
  let scored = 0;
  for (;;) {
    await hooks.beforeBatch?.(scored);
    const rows = await queryRows<{ ordinal: number; sheet_id: string; applicant_id: string; shift: number; answers: string }>(
      db,
      sql`select s.ordinal, s.sheet_id, s.applicant_id, s.shift, s.answers
          from sheets s
          join key_release_items i on i.release_id = ${releaseId} and i.shift = s.shift
          where s.ordinal >= ${cursor} and s.ordinal < ${toOrdinal}
            and s.status in ('ingested', 'resolved') and s.answers is not null
            and not exists (select 1 from scores sc where sc.sheet_id = s.sheet_id and sc.answer_key_id = i.answer_key_id)
          order by s.ordinal
          limit ${batchSize()}`,
    );
    if (rows.length === 0) return scored;
    const values = rows.map((r) => {
      const keyId = release.keys[r.shift]!;
      const s = scoreSheet(r.answers, keys.get(keyId)!);
      return { sheetId: r.sheet_id, answerKeyId: keyId, applicantId: r.applicant_id, shift: r.shift, ...s };
    });
    const inserted = await db.insert(scores).values(values).onConflictDoNothing().returning({ sheetId: scores.sheetId });
    scored += inserted.length;
    cursor = Number(rows[rows.length - 1]!.ordinal) + 1;
  }
}

export interface Progress {
  releaseId: number;
  sheets: number;
  scoreable: number;
  scored: number;
  missing: number;
  /** Sheets a person must resolve before anything can be published. */
  blocking: { unreadable: number; corrupt: number; flagged: number };
  normalised: boolean;
  /** Normalised results that rest on a sheet since held back (for example its candidate turned out to be absent): the release must be redone. */
  staleResults: number;
  /** Every sheet is scored under this release and nothing is waiting for a person. */
  complete: boolean;
}

export async function releaseProgress(db: Db, releaseId: number): Promise<Progress> {
  await getRelease(db, releaseId);
  const [row] = await queryRows<Record<string, number>>(
    db,
    sql`select count(*)::int as sheets,
          (count(*) filter (where s.status in ('ingested','resolved')))::int as scoreable,
          (count(*) filter (where s.status in ('ingested','resolved') and sc.sheet_id is not null))::int as scored,
          (count(*) filter (where s.status = 'unreadable'))::int as unreadable,
          (count(*) filter (where s.status = 'corrupt'))::int as corrupt,
          (count(*) filter (where s.status = 'flagged'))::int as flagged
        from sheets s
        left join key_release_items i on i.release_id = ${releaseId} and i.shift = s.shift
        left join scores sc on sc.sheet_id = s.sheet_id and sc.answer_key_id = i.answer_key_id`,
  );
  const [stats] = await db.select().from(releaseStats).where(eq(releaseStats.releaseId, releaseId)).limit(1);
  const [stale] = await queryRows<{ n: number }>(
    db,
    sql`select count(*)::int as n from release_results x join sheets s on s.sheet_id = x.sheet_id where x.release_id = ${releaseId} and s.status not in ('ingested','resolved')`,
  );
  const r = row!;
  const missing = r.scoreable! - r.scored!;
  const blocking = { unreadable: r.unreadable!, corrupt: r.corrupt!, flagged: r.flagged! };
  return {
    releaseId,
    sheets: r.sheets!,
    scoreable: r.scoreable!,
    scored: r.scored!,
    missing,
    blocking,
    normalised: stats !== undefined,
    staleResults: stale?.n ?? 0,
    complete: r.sheets! > 0 && missing === 0 && (stale?.n ?? 0) === 0 && blocking.unreadable + blocking.corrupt + blocking.flagged === 0,
  };
}

/**
 * Computes shift and overall statistics and every candidate's normalised marks and rank for
 * a release, in one transaction. Refuses unless every sheet is scored under this release.
 *
 * `faultyShift` exists only for a scenario: it makes that shift's statistics use half its sheets, the kind of mistake
 * that is found after publication and corrected by a new release.
 */
export async function normaliseRelease(db: Db, actor: string, releaseId: number, faultyShift?: number) {
  const progress = await releaseProgress(db, releaseId);
  if (progress.normalised) return { ...progress, repeated: true };
  if (!progress.complete) {
    throw new HttpError(409, `Not every sheet is scored under this release: ${JSON.stringify({ missing: progress.missing, blocking: progress.blocking, sheets: progress.sheets })}`);
  }
  const release = await getRelease(db, releaseId);
  await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const existing = await t.select().from(releaseStats).where(eq(releaseStats.releaseId, releaseId)).limit(1);
    if (existing.length > 0) return;

    const rows = await queryRows<{ shift: number; n: number; sum_q: string; sum_sq_q: string }>(
      t,
      sql`select sc.shift, count(*)::int as n, sum(sc.quarters)::text as sum_q, sum(sc.quarters::bigint * sc.quarters)::text as sum_sq_q
          from scores sc
          join key_release_items i on i.release_id = ${releaseId} and i.shift = sc.shift and i.answer_key_id = sc.answer_key_id
          join sheets sh on sh.sheet_id = sc.sheet_id and sh.status in ('ingested', 'resolved')
          ${faultyShift === undefined ? sql`` : sql`where sc.shift <> ${faultyShift} or sh.ordinal % 2 = 0`}
          group by sc.shift`,
    );
    const overall: Group = emptyGroup();
    const byShift = new Map<number, ReturnType<typeof statsOf>>();
    const stored: (typeof releaseStats.$inferInsert)[] = [];
    for (const r of rows) {
      const group: Group = { n: r.n, sumQ: BigInt(r.sum_q), sumSqQ: BigInt(r.sum_sq_q) };
      overall.n += group.n;
      overall.sumQ += group.sumQ;
      overall.sumSqQ += group.sumSqQ;
      const stats = statsOf(group);
      byShift.set(r.shift, stats);
      stored.push({ releaseId, shift: r.shift, n: r.n, sumQ: Number(group.sumQ), sumSqQ: Number(group.sumSqQ), mean: stats.mean, sd: stats.sd });
    }
    const overallStats = statsOf(overall);
    stored.push({ releaseId, shift: 0, n: overall.n, sumQ: Number(overall.sumQ), sumSqQ: Number(overall.sumSqQ), mean: overallStats.mean, sd: overallStats.sd });
    await t.insert(releaseStats).values(stored);

    // One result per candidate, from the score under exactly the key this release names.
    let cursor = '';
    for (;;) {
      const page = await queryRows<{ sheet_id: string; applicant_id: string; shift: number; answer_key_id: number; quarters: number; correct: number; wrong: number; blank: number }>(
        t,
        sql`select sc.sheet_id, sc.applicant_id, sc.shift, sc.answer_key_id, sc.quarters, sc.correct, sc.wrong, sc.blank
            from scores sc
            join key_release_items i on i.release_id = ${releaseId} and i.shift = sc.shift and i.answer_key_id = sc.answer_key_id
            join sheets sh on sh.sheet_id = sc.sheet_id and sh.status in ('ingested', 'resolved')
            where sc.sheet_id > ${cursor}
            order by sc.sheet_id
            limit 2000`,
      );
      if (page.length === 0) break;
      await t.insert(releaseResults).values(
        page.map((p) => ({
          releaseId,
          applicantId: p.applicant_id,
          sheetId: p.sheet_id,
          shift: p.shift,
          answerKeyId: p.answer_key_id,
          normalisationVersion: release.normalisationVersion,
          rawQuarters: p.quarters,
          normalisedCenti: normaliseCenti(p.quarters, byShift.get(p.shift)!, overallStats),
          correct: p.correct,
          wrong: p.wrong,
          blank: p.blank,
        })),
      );
      cursor = page[page.length - 1]!.sheet_id;
    }
    await t.execute(sql`
      update release_results r set rank = x.rank
      from (
        select r2.applicant_id,
               row_number() over (order by r2.normalised_centi desc, r2.wrong asc,
                                  coalesce(s.date_of_birth, '9999-12-31') collate "C" asc, r2.applicant_id collate "C" asc) as rank
        from release_results r2
        left join subjects s on s.applicant_id = r2.applicant_id
        where r2.release_id = ${releaseId}
      ) x
      where r.release_id = ${releaseId} and r.applicant_id = x.applicant_id`);
    await audit(t, 'info', actor, 'release.normalised', { releaseId, candidates: overall.n, normalisationVersion: release.normalisationVersion });
  });
  return { ...(await releaseProgress(db, releaseId)), repeated: false };
}

export interface Explanation {
  revision: number;
  previousRevision: number;
  reason: string;
  rawBefore: number;
  rawAfter: number;
  normalisedBefore: number;
  normalisedAfter: number;
  rankBefore: number | null;
  rankAfter: number | null;
  changes: ReturnType<typeof explainKeyChange>;
  /** Plain-language summary for the candidate and the helpdesk. */
  summary: string;
}

/**
 * Schedules a numbered revision of the results for a release. Refused unless the release is
 * the latest one, every sheet is scored under it and the minute is not in the past.
 */
export async function scheduleRevision(
  db: Db,
  clock: Clock,
  actor: string,
  input: { releaseId: number; publishAt: Date; reason: string },
) {
  const now = await clock.now();
  if (input.publishAt.getTime() < now.getTime()) throw new HttpError(400, 'The publication minute is in the past');
  const progress = await releaseProgress(db, input.releaseId);
  if (!progress.normalised) throw new HttpError(409, 'The release has not been normalised');
  if (!progress.complete) throw new HttpError(409, 'Not every sheet is scored against this release');
  const latest = await latestReleaseId(db);
  if (latest !== input.releaseId) throw new HttpError(409, `Release ${latest} is newer: results may only be published from the final key release`);

  const revision = await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    await t.execute(sql`select pg_advisory_xact_lock(2000)`);
    const [previous] = await t.select().from(resultRevisions).orderBy(sql`revision desc`).limit(1);
    if (previous) {
      if (previous.releaseId === input.releaseId) throw new HttpError(409, 'This release has already been published as a revision');
      if (previous.publishAt.getTime() > now.getTime()) throw new HttpError(409, `Revision ${previous.revision} is scheduled and not yet live`);
    }
    const [created] = await t
      .insert(resultRevisions)
      .values({ releaseId: input.releaseId, reason: input.reason, publishAt: input.publishAt, createdBy: actor })
      .returning();
    if (previous) await explainChanges(t, created!.revision, previous.revision, previous.releaseId, input.releaseId, input.reason);
    await audit(t, 'info', actor, 'revision.scheduled', { revision: created!.revision, releaseId: input.releaseId, publishAt: input.publishAt.toISOString(), reason: input.reason });
    return created!;
  });
  await emitRevision(db, revision.revision);
  return { revision: revision.revision, publishAt: revision.publishAt.toISOString() };
}

/** For every candidate whose marks or rank differ from the previous revision, records exactly why. */
async function explainChanges(t: Db, revision: number, previousRevision: number, previousRelease: number, release: number, reason: string) {
  const prevKeys = new Map<number, string[]>();
  const keyAnswers = async (id: number) => {
    if (!prevKeys.has(id)) {
      const [row] = await t.select().from(answerKeys).where(eq(answerKeys.id, id));
      prevKeys.set(id, row!.answers);
    }
    return prevKeys.get(id)!;
  };
  let cursor = '';
  for (;;) {
    const page = await queryRows<{
      applicant_id: string; sheet_id: string; answers: string | null;
      raw_before: number; raw_after: number; norm_before: number; norm_after: number;
      rank_before: number | null; rank_after: number | null; key_before: number; key_after: number;
    }>(
      t,
      sql`select a.applicant_id, a.sheet_id, sh.answers,
            p.raw_quarters as raw_before, a.raw_quarters as raw_after,
            p.normalised_centi as norm_before, a.normalised_centi as norm_after,
            p.rank as rank_before, a.rank as rank_after, p.answer_key_id as key_before, a.answer_key_id as key_after
          from release_results a
          join release_results p on p.release_id = ${previousRelease} and p.applicant_id = a.applicant_id
          join sheets sh on sh.sheet_id = a.sheet_id
          where a.release_id = ${release} and a.applicant_id > ${cursor}
            and (p.raw_quarters <> a.raw_quarters or p.normalised_centi <> a.normalised_centi or p.rank <> a.rank)
          order by a.applicant_id
          limit 1000`,
    );
    if (page.length === 0) return;
    const rows = [];
    for (const r of page) {
      const changes =
        r.answers && r.key_before !== r.key_after
          ? explainKeyChange(r.answers, await keyAnswers(r.key_before), await keyAnswers(r.key_after))
          : [];
      const marks = (q: number) => (q / 4).toFixed(2);
      const parts: string[] = [];
      if (r.raw_before !== r.raw_after) parts.push(`Your raw marks changed from ${marks(r.raw_before)} to ${marks(r.raw_after)} because of ${changes.length} revised question${changes.length === 1 ? '' : 's'}.`);
      else if (r.key_before !== r.key_after) parts.push('The answer key for your shift was revised, but none of your answers were affected.');
      if (r.norm_before !== r.norm_after) parts.push(`Normalised marks changed from ${(r.norm_before / 100).toFixed(2)} to ${(r.norm_after / 100).toFixed(2)}${r.raw_before === r.raw_after ? ' because shift averages were recalculated' : ''}.`);
      if (r.rank_before !== r.rank_after) parts.push(`Your rank moved from ${r.rank_before} to ${r.rank_after}.`);
      const explanation: Explanation = {
        revision, previousRevision, reason,
        rawBefore: r.raw_before / 4, rawAfter: r.raw_after / 4,
        normalisedBefore: r.norm_before / 100, normalisedAfter: r.norm_after / 100,
        rankBefore: r.rank_before, rankAfter: r.rank_after,
        changes, summary: parts.join(' '),
      };
      rows.push({ revision, applicantId: r.applicant_id, explanation });
    }
    await t.insert(revisionExplanations).values(rows);
    cursor = page[page.length - 1]!.applicant_id;
  }
}

/**
 * Announces a revision to the read model in batches. Progress is a cursor written with
 * each batch's event, so a crash resumes where it stopped and repeats nothing.
 */
export async function emitRevision(db: Db, revision: number, batchSize = 500): Promise<number> {
  let total = 0;
  for (;;) {
    const sent = await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      const [rev] = await t.select().from(resultRevisions).where(eq(resultRevisions.revision, revision)).for('update');
      if (!rev || rev.emitDone) return -1;
      const [{ total }] = (await queryRows<{ total: number }>(
        t,
        sql`select count(*)::int as total from release_results where release_id = ${rev.releaseId}`,
      )) as [{ total: number }];
      const page = await queryRows<{
        applicant_id: string; date_of_birth: string | null; shift: number; raw_quarters: number; normalised_centi: number;
        rank: number; correct: number; wrong: number; blank: number; explanation: unknown;
      }>(
        t,
        sql`select r.applicant_id, s.date_of_birth, r.shift, r.raw_quarters, r.normalised_centi, r.rank, r.correct, r.wrong, r.blank, e.explanation
            from release_results r
            left join subjects s on s.applicant_id = r.applicant_id
            left join revision_explanations e on e.revision = ${revision} and e.applicant_id = r.applicant_id
            where r.release_id = ${rev.releaseId} and r.applicant_id > ${rev.emitCursor ?? ''}
            order by r.applicant_id
            limit ${batchSize}`,
      );
      if (page.length > 0) {
        await enqueue(
          t,
          createEvent(SERVICE, 'results.revision-published', {
            revision,
            publishAt: rev.publishAt.toISOString(),
            reason: rev.reason,
            total,
            results: page.map((p) => ({
              applicantId: p.applicant_id,
              dateOfBirth: p.date_of_birth ?? '1900-01-01',
              shift: p.shift,
              rawQuarters: p.raw_quarters,
              normalised: p.normalised_centi / 100,
              rank: p.rank,
              correct: p.correct,
              wrong: p.wrong,
              blank: p.blank,
              releaseId: rev.releaseId,
              ...(p.explanation ? { explanation: p.explanation } : {}),
            })),
          }),
        );
      }
      await t
        .update(resultRevisions)
        .set({ emitCursor: page.length > 0 ? page[page.length - 1]!.applicant_id : rev.emitCursor, emitDone: page.length < batchSize })
        .where(eq(resultRevisions.revision, revision));
      return page.length;
    });
    if (sent < 0) return total;
    total += sent;
    if (sent < batchSize) return total;
  }
}

/**
 * Announces a published revision again from the Evaluation service's own records (release results and
 * explanations), for a read model that was lost or deleted. Nothing is changed here: the revision, its reason, its
 * minute and every mark are read back exactly as they were stored. Consumers ignore what they already hold.
 */
export async function reannounceRevision(db: Db, actor: string, revision: number) {
  const reset = await db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [rev] = await t.select().from(resultRevisions).where(eq(resultRevisions.revision, revision)).for('update');
    if (!rev) throw new HttpError(404, 'No such revision');
    if (!rev.emitDone) throw new HttpError(409, 'This revision is still being announced for the first time');
    await t.update(resultRevisions).set({ emitCursor: null, emitDone: false }).where(eq(resultRevisions.revision, revision));
    await audit(t, 'info', actor, 'revision.reannounced', { revision });
    return rev;
  });
  const sent = await emitRevision(db, revision);
  return { revision, releaseId: reset.releaseId, results: sent };
}

/** Revisions whose announcement was interrupted, for the periodic sweeper. */
export async function unfinishedRevisions(db: Db): Promise<number[]> {
  const rows = await db.select({ revision: resultRevisions.revision }).from(resultRevisions).where(eq(resultRevisions.emitDone, false)).orderBy(asc(resultRevisions.revision));
  return rows.map((r) => r.revision);
}

/** Everything that produced one candidate's marks: sheet image, key versions and normalisation version. */
export async function traceMarks(db: Db, applicantId: string) {
  const [sheet] = await db.select().from(sheets).where(eq(sheets.applicantId, applicantId)).limit(1);
  const results = await queryRows<Record<string, unknown>>(
    db,
    sql`select r.release_id, r.raw_quarters, r.normalised_centi, r.rank, r.normalisation_version, k.id as answer_key_id, k.shift, k.version as key_version
        from release_results r join answer_keys k on k.id = r.answer_key_id
        where r.applicant_id = ${applicantId} order by r.release_id`,
  );
  const revisions = await queryRows<Record<string, unknown>>(
    db,
    sql`select v.revision, v.release_id, v.reason, v.publish_at from result_revisions v
        join release_results r on r.release_id = v.release_id and r.applicant_id = ${applicantId} order by v.revision`,
  );
  return { applicantId, sheet: sheet ? { sheetId: sheet.sheetId, imageKey: sheet.imageKey, imageSha256: sheet.imageSha256, batchId: sheet.batchId, status: sheet.status } : null, results, revisions };
}
