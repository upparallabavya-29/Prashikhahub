import { sql } from 'drizzle-orm';
import { chunk, queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { enqueue } from '../../../packages/shared/src/outbox';

const SERVICE = 'exam';

export interface AttendanceMark {
  applicantId: string;
  status: 'present' | 'absent';
  /** ISO time the invigilator made the mark, by the centre's own clock. */
  markedAt: string;
}

/**
 * Takes attendance reported by a centre, possibly hours late, in any order, with repeats.
 *
 * Every accepted mark is stored as it arrived. What is believed about a candidate is decided by when the mark was
 * *made*, never by when it was delivered: the latest mark wins, and if two say different things at the very same
 * instant "present" wins (wrongly marking someone absent costs them far more than the opposite mistake, and it is
 * reviewed by a person either way). The result does not depend on batching, order or repetition.
 *
 * A mark for someone who is not seated at the reporting centre in the allocation in force is refused, and said so.
 * Only candidates whose believed state actually changed are announced, in the same transaction.
 */
export async function recordAttendance(db: Db, centre: string, marks: AttendanceMark[]) {
  const accepted: AttendanceMark[] = [];
  const rejected: { applicantId: string; reason: string }[] = [];
  const seatedHere = new Set<string>();
  for (const part of chunk(marks, 1000)) {
    const rows = await queryRows<{ applicant_id: string }>(
      db,
      sql`select a.applicant_id from seat_assignments a join active_allocation x on x.run_id = a.run_id
          where a.centre = ${centre} and a.applicant_id in (${sql.join(part.map((m) => sql`${m.applicantId}`), sql`, `)})`,
    );
    for (const r of rows) seatedHere.add(r.applicant_id);
  }
  for (const m of marks) {
    if (seatedHere.has(m.applicantId)) accepted.push(m);
    else rejected.push({ applicantId: m.applicantId, reason: `not seated at ${centre}` });
  }

  let stored = 0;
  const changed: AttendanceMark[] = [];
  for (const part of chunk(accepted, 500)) {
    await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      // Marks for one candidate are applied one at a time and in a fixed order of candidates, so concurrent
      // deliveries from two devices cannot deadlock or interleave.
      const sorted = [...part].sort((a, b) => (a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : a.markedAt < b.markedAt ? -1 : 1));
      const touched = new Map<string, AttendanceMark>();
      for (const m of sorted) {
        await t.execute(sql`select pg_advisory_xact_lock(hashtext(${'attendance:' + m.applicantId}))`);
        const inserted = await queryRows<{ n: number }>(
          t,
          sql`insert into attendance_marks (applicant_id, centre, status, marked_at) values (${m.applicantId}, ${centre}, ${m.status}, ${m.markedAt})
              on conflict do nothing returning 1 as n`,
        );
        if (inserted.length > 0) stored += 1;
        // Move the believed state forward only: a newer mark replaces it; at the same instant "present" beats "absent".
        const won = await queryRows<{ status: string; marked_at: Date }>(
          t,
          sql`insert into attendance_state (applicant_id, status, marked_at) values (${m.applicantId}, ${m.status}, ${m.markedAt})
              on conflict (applicant_id) do update set status = excluded.status, marked_at = excluded.marked_at
              where attendance_state.marked_at < excluded.marked_at
                 or (attendance_state.marked_at = excluded.marked_at and attendance_state.status = 'absent' and excluded.status = 'present')
              returning status, marked_at`,
        );
        if (won.length > 0) touched.set(m.applicantId, { applicantId: m.applicantId, status: won[0]!.status as AttendanceMark['status'], markedAt: new Date(won[0]!.marked_at).toISOString() });
      }
      const announce = [...touched.values()];
      for (const group of chunk(announce, 1000)) await enqueue(t, createEvent(SERVICE, 'attendance.recorded', { records: group }));
      changed.push(...announce);
    });
  }
  return { received: marks.length, accepted: accepted.length, stored, duplicates: accepted.length - stored, rejected, changed: changed.length };
}

/** The believed attendance of one candidate and every mark that led to it. */
export async function attendanceOf(db: Db, applicantId: string) {
  const [state] = await queryRows<{ status: string; marked_at: Date }>(db, sql`select status, marked_at from attendance_state where applicant_id = ${applicantId}`);
  const marks = await queryRows<{ centre: string; status: string; marked_at: Date; received_at: Date }>(
    db,
    sql`select centre, status, marked_at, received_at from attendance_marks where applicant_id = ${applicantId} order by marked_at, received_at`,
  );
  return {
    applicantId,
    current: state ? { status: state.status, markedAt: new Date(state.marked_at).toISOString() } : null,
    marks: marks.map((m) => ({ centre: m.centre, status: m.status, markedAt: new Date(m.marked_at).toISOString(), receivedAt: new Date(m.received_at).toISOString() })),
  };
}

export async function attendanceSummary(db: Db) {
  const rows = await queryRows<{ status: string; n: number }>(db, sql`select status, count(*)::int as n from attendance_state group by status`);
  const [marks] = await queryRows<{ n: number }>(db, sql`select count(*)::int as n from attendance_marks`);
  return { believed: Object.fromEntries(rows.map((r) => [r.status, r.n])), marksStored: marks?.n ?? 0 };
}
