import { sql } from 'drizzle-orm';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { enqueue } from '../../../packages/shared/src/outbox';
import { audit, latestReleaseId, SERVICE } from './keys';

/** The note on a sheet held back because its candidate was marked absent. Used to find exactly these sheets again. */
export const ABSENT_NOTE = 'candidate was marked absent at the centre';

/** Serialises everything that decides what happens to one candidate's sheet: ingestion and attendance both take it. */
export const lockCandidate = (t: Db, applicantId: string) => t.execute(sql`select pg_advisory_xact_lock(hashtext(${'candidate:' + applicantId}))`);

export interface AttendanceRecord {
  applicantId: string;
  status: 'present' | 'absent';
  markedAt: string;
}

/**
 * Applies attendance news from the Exam service, however late and in whatever order it arrives. The newest mark wins
 * (a record older than the one held changes nothing), so delivery order cannot matter.
 *
 * - A candidate who is now absent has any sheet already on file held back: flagged, never scored again, and left out of
 *   normalisation, until a person decides. Scores already computed are history and stay.
 * - A candidate who is present after all gets that held sheet back and it is scored.
 * - If the candidate's result is already published, nothing is changed silently: an alert goes to the audit log.
 */
export async function applyAttendance(t: Db, records: AttendanceRecord[]) {
  const sorted = [...records].sort((a, b) => (a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0));
  const restored: number[] = [];
  for (const r of sorted) {
    await lockCandidate(t, r.applicantId);
    const won = await queryRows<{ status: string }>(
      t,
      sql`insert into attendance (applicant_id, status, marked_at) values (${r.applicantId}, ${r.status}, ${r.markedAt})
          on conflict (applicant_id) do update set status = excluded.status, marked_at = excluded.marked_at
          where attendance.marked_at < excluded.marked_at
          returning status`,
    );
    if (won.length === 0) continue;
    if (r.status === 'absent') {
      const held = await queryRows<{ sheet_id: string }>(
        t,
        sql`update sheets set status = 'flagged', note = ${ABSENT_NOTE} where applicant_id = ${r.applicantId} and status in ('ingested','resolved') returning sheet_id`,
      );
      if (held.length > 0) await audit(t, 'alert', 'attendance', 'sheet.held-absent', { applicantId: r.applicantId, sheets: held.map((h) => h.sheet_id), markedAt: r.markedAt });
      const [published] = await queryRows<{ n: number }>(
        t,
        sql`select count(*)::int as n from release_results x join result_revisions v on v.release_id = x.release_id where x.applicant_id = ${r.applicantId}`,
      );
      if ((published?.n ?? 0) > 0) await audit(t, 'alert', 'attendance', 'absent-after-publication', { applicantId: r.applicantId, note: 'a result for this candidate is already published; it is not changed silently' });
    } else {
      const back = await queryRows<{ ordinal: number; sheet_id: string }>(
        t,
        sql`update sheets set status = 'ingested', note = 'attendance corrected: candidate was present' where applicant_id = ${r.applicantId} and status = 'flagged' and note = ${ABSENT_NOTE} returning ordinal, sheet_id`,
      );
      for (const b of back) restored.push(Number(b.ordinal));
      if (back.length > 0) await audit(t, 'info', 'attendance', 'sheet.released-present', { applicantId: r.applicantId, sheets: back.map((b) => b.sheet_id) });
    }
  }
  const release = await latestReleaseId(t);
  if (release !== undefined && restored.length > 0) {
    await enqueue(t, createEvent(SERVICE, 'scoring.requested', { releaseId: release, fromOrdinal: Math.min(...restored), toOrdinal: Math.max(...restored) + 1 }));
  }
}

/** Candidates, among these, whom the newest mark says were absent. */
export async function absentAmong(t: Db, applicantIds: string[]): Promise<Set<string>> {
  if (applicantIds.length === 0) return new Set();
  const rows = await queryRows<{ applicant_id: string }>(
    t,
    sql`select applicant_id from attendance where status = 'absent' and applicant_id in (${sql.join(applicantIds.map((id) => sql`${id}`), sql`, `)})`,
  );
  return new Set(rows.map((r) => r.applicant_id));
}
