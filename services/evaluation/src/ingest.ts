import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { queryRows, chunk, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { HttpError } from '../../../packages/shared/src/http';
import type { ObjectStore } from '../../../packages/shared/src/objectstore';
import { enqueue } from '../../../packages/shared/src/outbox';
import { pngProblem } from '../../../packages/shared/src/png';
import { ABSENT_NOTE, absentAmong, lockCandidate } from './attendance';
import { validateSheet } from './domain/scoring';
import { audit, latestReleaseId, SERVICE } from './keys';
import { scanBatches, scanOutcomes, scanParts, sheets, subjects, type ManifestSheet } from './schema';

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const partKey = (hash: string) => `scans/${hash}`;

/** What the scanner wrote next to each image: who the sheet belongs to and what the machine read. */
export interface OmrReading {
  applicantId: string;
  shift: number;
  readable: boolean;
  answers: string | null;
}

/** Compares manifests regardless of key order (the database does not preserve it). */
const canonical = (manifest: ManifestSheet[]) =>
  JSON.stringify(
    [...manifest]
      .sort((a, b) => (a.sheetId < b.sheetId ? -1 : a.sheetId > b.sheetId ? 1 : 0))
      .map((m) => [m.sheetId, m.imageSha256, m.imageBytes, m.omrSha256, m.omrBytes]),
  );

/** Registers a batch. Sending the same batch again returns it unchanged; a different batch under the same ID is refused. */
export async function openBatch(db: Db, hubId: string, batchId: string, manifest: ManifestSheet[]) {
  if (new Set(manifest.map((m) => m.sheetId)).size !== manifest.length) throw new HttpError(400, 'Duplicate sheet IDs in the manifest');
  const insert = await db
    .insert(scanBatches)
    .values({ batchId, hubId, manifest, sheetCount: manifest.length, status: 'open' })
    .onConflictDoNothing()
    .returning({ batchId: scanBatches.batchId });
  if (insert.length === 0) {
    const [existing] = await db.select().from(scanBatches).where(eq(scanBatches.batchId, batchId));
    if (!existing || canonical(existing.manifest) !== canonical(manifest)) {
      throw new HttpError(409, 'This batch ID was already used with different contents');
    }
    return { batchId, created: false };
  }
  await audit(db, 'info', hubId, 'batch.opened', { batchId, sheets: manifest.length });
  return { batchId, created: true };
}

async function loadBatch(db: Db, batchId: string) {
  const [batch] = await db.select().from(scanBatches).where(eq(scanBatches.batchId, batchId));
  if (!batch) throw new HttpError(404, 'No such batch');
  return batch;
}

/** What is still missing, so an interrupted upload can resume exactly where it stopped. */
export async function batchStatus(db: Db, batchId: string) {
  const batch = await loadBatch(db, batchId);
  const received = await db.select().from(scanParts).where(eq(scanParts.batchId, batchId));
  const have = new Set(received.map((r) => `${r.sheetId}/${r.part}`));
  const missing = batch.manifest.flatMap((m) =>
    (['image', 'omr'] as const).filter((part) => !have.has(`${m.sheetId}/${part}`)).map((part) => ({ sheetId: m.sheetId, part })),
  );
  const outcomes = await queryRows<{ outcome: string; n: number }>(
    db,
    sql`select outcome, count(*)::int as n from scan_outcomes where batch_id = ${batchId} group by outcome`,
  );
  return {
    batchId,
    hubId: batch.hubId,
    status: batch.status,
    sheets: batch.sheetCount,
    partsExpected: batch.sheetCount * 2,
    partsReceived: received.length,
    missing: missing.slice(0, 1000),
    missingCount: missing.length,
    outcomes: Object.fromEntries(outcomes.map((o) => [o.outcome, o.n])),
  };
}

/** Stores one file of one sheet after checking its size and checksum against the manifest. Safe to repeat. */
export async function receivePart(db: Db, store: ObjectStore, batchId: string, sheetId: string, part: 'image' | 'omr', body: Buffer) {
  const batch = await loadBatch(db, batchId);
  const entry = batch.manifest.find((m) => m.sheetId === sheetId);
  if (!entry) throw new HttpError(404, 'That sheet is not in this batch');
  const expectedHash = part === 'image' ? entry.imageSha256 : entry.omrSha256;
  const expectedBytes = part === 'image' ? entry.imageBytes : entry.omrBytes;
  if (body.length !== expectedBytes || sha256(body) !== expectedHash) {
    throw new HttpError(422, 'The file does not match the manifest (size or checksum); send it again');
  }
  const key = partKey(expectedHash);
  const existed = await store.head(key);
  if (!existed) await store.put(key, body, part === 'image' ? 'image/png' : 'application/json');
  const inserted = await db
    .insert(scanParts)
    .values({ batchId, sheetId, part, sha256: expectedHash, bytes: body.length })
    .onConflictDoNothing()
    .returning({ sheetId: scanParts.sheetId });
  return { stored: true, duplicate: inserted.length === 0 };
}

/** Closes the upload once every part has arrived and announces the batch exactly once. */
export async function completeBatch(db: Db, batchId: string) {
  const status = await batchStatus(db, batchId);
  if (status.status !== 'open') return { status: status.status, announced: false };
  if (status.missingCount > 0) throw new HttpError(409, `${status.missingCount} files are still missing`);
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const changed = await t
      .update(scanBatches)
      .set({ status: 'uploaded', completedAt: sql`now()` })
      .where(and(eq(scanBatches.batchId, batchId), eq(scanBatches.status, 'open')))
      .returning({ batchId: scanBatches.batchId });
    if (changed.length === 0) return { status: 'uploaded', announced: false };
    await enqueue(t, createEvent(SERVICE, 'scans.batch-uploaded', { batchId }));
    return { status: 'uploaded', announced: true };
  });
}

interface Decision {
  sheetId: string;
  applicantId: string;
  shift: number;
  imageSha256: string;
  answers: string | null;
  status: 'ingested' | 'unreadable' | 'corrupt' | 'flagged';
  note: string | null;
}

async function decide(store: ObjectStore, entry: ManifestSheet, known: Map<string, { shift: number | null }>): Promise<Decision> {
  const base = { sheetId: entry.sheetId, applicantId: 'unknown', shift: 0, imageSha256: entry.imageSha256, answers: null };
  const [omrBytes, imageBytes] = await Promise.all([store.get(partKey(entry.omrSha256)), store.get(partKey(entry.imageSha256))]);
  if (!omrBytes || sha256(omrBytes) !== entry.omrSha256) return { ...base, status: 'corrupt', note: 'reading file missing or damaged' };
  let omr: OmrReading;
  try {
    omr = JSON.parse(Buffer.from(omrBytes).toString('utf8')) as OmrReading;
    if (typeof omr.applicantId !== 'string' || !Number.isInteger(omr.shift)) throw new Error('shape');
  } catch {
    return { ...base, status: 'corrupt', note: 'reading file damaged' };
  }
  const identified = { ...base, applicantId: omr.applicantId, shift: omr.shift };
  if (!imageBytes || sha256(imageBytes) !== entry.imageSha256) return { ...identified, status: 'corrupt', note: 'image missing or damaged' };
  const problem = pngProblem(imageBytes);
  if (problem) return { ...identified, status: 'corrupt', note: `image damaged: ${problem}` };
  if (!omr.readable || omr.answers === null || validateSheet(omr.answers)) {
    return { ...identified, status: 'unreadable', note: 'the machine could not read the marks' };
  }
  const subject = known.get(omr.applicantId);
  if (!subject || subject.shift === null) return { ...identified, answers: omr.answers, status: 'flagged', note: 'no seat on record for this candidate' };
  if (subject.shift !== omr.shift) return { ...identified, answers: omr.answers, status: 'flagged', note: `sheet says shift ${omr.shift}, candidate was seated in shift ${subject.shift}` };
  return { ...identified, answers: omr.answers, status: 'ingested', note: null };
}

export interface IngestHooks {
  /** Test and fault-injection point, called before each group of sheets is written. */
  beforeGroup?: (index: number) => Promise<void>;
}

/**
 * Turns an uploaded batch into sheet records. Repeating it, or ingesting another batch holding
 * the same sheets, never creates a second record or a second score.
 */
export async function ingestBatch(db: Db, store: ObjectStore, batchId: string, hooks: IngestHooks = {}) {
  const batch = await loadBatch(db, batchId);
  if (batch.status === 'ingested') return { status: 'ingested', repeated: true };
  if (batch.status === 'open') throw new HttpError(409, 'The batch is not completely uploaded');

  const groups = chunk(batch.manifest, 100);
  for (const [index, group] of groups.entries()) {
    await hooks.beforeGroup?.(index);
    const readings = await Promise.all(group.map(async (m) => ({ m, omr: await peekApplicant(store, m) })));
    const ids = readings.flatMap((r) => (r.omr ? [r.omr] : []));
    const known = new Map<string, { shift: number | null }>();
    if (ids.length > 0) {
      const rows = await db.select({ applicantId: subjects.applicantId, shift: subjects.shift }).from(subjects).where(inArray(subjects.applicantId, ids));
      for (const r of rows) known.set(r.applicantId, { shift: r.shift });
    }
    const decided = await Promise.all(group.map((m) => decide(store, m, known)));
    await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      const touched: number[] = [];
      // Attendance is read after taking the candidates' locks, so a mark that is being applied right now is either
      // seen here or applies to the sheet written below: a sheet for an absent candidate cannot slip through between.
      const candidates = [...new Set(decided.map((d) => d.applicantId))].sort();
      for (const id of candidates) await lockCandidate(t, id);
      const absent = await absentAmong(t, candidates);
      const decisions = decided.map((d): Decision => (d.status === 'ingested' && absent.has(d.applicantId) ? { ...d, status: 'flagged', note: ABSENT_NOTE } : d));
      for (const d of decisions) {
        const [existing] = await t.select().from(sheets).where(eq(sheets.sheetId, d.sheetId));
        let outcome: 'new' | 'duplicate' | 'replaced' | 'conflict' | 'corrupt' | 'unreadable' | 'flagged';
        if (!existing) {
          let status: Decision['status'] = d.status;
          let note = d.note;
          if (status === 'ingested') {
            const [other] = await t
              .select({ sheetId: sheets.sheetId })
              .from(sheets)
              .where(and(eq(sheets.applicantId, d.applicantId), sql`${sheets.status} in ('ingested','resolved')`));
            if (other) {
              status = 'flagged';
              note = `candidate already has sheet ${other.sheetId}`;
            }
          }
          const [row] = await t
            .insert(sheets)
            .values({
              sheetId: d.sheetId,
              applicantId: d.applicantId,
              shift: d.shift,
              batchId,
              imageKey: partKey(d.imageSha256),
              imageSha256: d.imageSha256,
              answers: d.answers,
              status,
              note,
            })
            .onConflictDoNothing()
            .returning({ ordinal: sheets.ordinal });
          outcome = status === 'ingested' ? 'new' : status;
          if (row && status === 'ingested') touched.push(row.ordinal);
        } else if (existing.imageSha256 === d.imageSha256 && (existing.answers ?? null) === d.answers) {
          outcome = 'duplicate';
        } else if (['corrupt', 'unreadable', 'flagged'].includes(existing.status) && d.status === 'ingested') {
          // The earlier copy was never scored, so a good rescan may take its place.
          await t
            .update(sheets)
            .set({ batchId, imageKey: partKey(d.imageSha256), imageSha256: d.imageSha256, answers: d.answers, status: 'ingested', note: 'replaced by a good rescan' })
            .where(eq(sheets.sheetId, d.sheetId));
          outcome = 'replaced';
          touched.push(existing.ordinal);
        } else {
          outcome = 'conflict';
        }
        await t.insert(scanOutcomes).values({ batchId, sheetId: d.sheetId, outcome }).onConflictDoNothing();
      }
      const release = await latestReleaseId(t);
      if (release !== undefined && touched.length > 0) {
        await enqueue(
          t,
          createEvent(SERVICE, 'scoring.requested', {
            releaseId: release,
            fromOrdinal: Math.min(...touched),
            toOrdinal: Math.max(...touched) + 1,
          }),
        );
      }
    });
  }

  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const done = await t
      .update(scanBatches)
      .set({ status: 'ingested', ingestedAt: sql`now()` })
      .where(and(eq(scanBatches.batchId, batchId), sql`${scanBatches.status} <> 'ingested'`))
      .returning({ batchId: scanBatches.batchId });
    if (done.length === 0) return { status: 'ingested', repeated: true };
    const outcomes = await queryRows<{ outcome: string; n: number }>(
      t,
      sql`select outcome, count(*)::int as n from scan_outcomes where batch_id = ${batchId} group by outcome`,
    );
    const summary = Object.fromEntries(outcomes.map((o) => [o.outcome, o.n]));
    await audit(t, 'info', 'ingestion-worker', 'batch.ingested', { batchId, ...summary });
    const problems = ['corrupt', 'unreadable', 'flagged', 'conflict'].filter((k) => (summary[k] ?? 0) > 0);
    if (problems.length > 0) {
      const sample = await queryRows<{ sheet_id: string; outcome: string }>(
        t,
        sql`select sheet_id, outcome from scan_outcomes where batch_id = ${batchId} and outcome in ('corrupt','unreadable','flagged','conflict') order by sheet_id limit 20`,
      );
      await audit(t, 'alert', 'ingestion-worker', 'batch.needs-attention', { batchId, summary, sample });
    }
    return { status: 'ingested', repeated: false, summary };
  });
}

/** The candidate a sheet claims to belong to, read cheaply from its reading file. */
async function peekApplicant(store: ObjectStore, entry: ManifestSheet): Promise<string | undefined> {
  const bytes = await store.get(partKey(entry.omrSha256));
  if (!bytes) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as { applicantId?: unknown };
    return typeof parsed.applicantId === 'string' ? parsed.applicantId : undefined;
  } catch {
    return undefined;
  }
}

/** The review queue: sheets a person must look at. */
export async function reviewQueue(db: Db, status: string, limit = 100) {
  return db
    .select({ sheetId: sheets.sheetId, applicantId: sheets.applicantId, shift: sheets.shift, status: sheets.status, note: sheets.note, batchId: sheets.batchId })
    .from(sheets)
    .where(sql`${sheets.status} = ${status}`)
    .orderBy(sheets.ordinal)
    .limit(limit);
}

/** A person keys in the answers of a sheet the machine could not read. */
export async function resolveSheet(db: Db, actor: string, sheetId: string, answers: string) {
  const problem = validateSheet(answers);
  if (problem) throw new HttpError(400, problem);
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [sheet] = await t.select().from(sheets).where(eq(sheets.sheetId, sheetId)).for('update');
    if (!sheet) throw new HttpError(404, 'No such sheet');
    if (!['unreadable', 'flagged'].includes(sheet.status)) throw new HttpError(409, `A sheet that is ${sheet.status} cannot be resolved by keying`);
    if (sheet.note === ABSENT_NOTE) throw new HttpError(409, 'This candidate is marked absent; the attendance must be corrected first, or the sheet rejected');
    await t.update(sheets).set({ answers, status: 'resolved', resolvedBy: actor }).where(eq(sheets.sheetId, sheetId));
    await audit(t, 'info', actor, 'sheet.resolved', { sheetId, applicantId: sheet.applicantId });
    const release = await latestReleaseId(t);
    if (release !== undefined) {
      await enqueue(t, createEvent(SERVICE, 'scoring.requested', { releaseId: release, fromOrdinal: sheet.ordinal, toOrdinal: sheet.ordinal + 1 }));
    }
    return { sheetId, status: 'resolved' };
  });
}

/** A person decides a sheet is not to be scored at all (for example, a sheet for a candidate who was absent). It stays on record. */
export async function rejectSheet(db: Db, actor: string, sheetId: string, reason: string) {
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [sheet] = await t.select().from(sheets).where(eq(sheets.sheetId, sheetId)).for('update');
    if (!sheet) throw new HttpError(404, 'No such sheet');
    if (!['unreadable', 'corrupt', 'flagged'].includes(sheet.status)) throw new HttpError(409, `A sheet that is ${sheet.status} cannot be rejected`);
    await t.update(sheets).set({ status: 'rejected', note: reason, resolvedBy: actor }).where(eq(sheets.sheetId, sheetId));
    await audit(t, 'info', actor, 'sheet.rejected', { sheetId, applicantId: sheet.applicantId, was: sheet.status, reason });
    return { sheetId, status: 'rejected' };
  });
}
