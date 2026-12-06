import { sql } from 'drizzle-orm';
import type { Db } from '../../../packages/shared/src/db';
import { parsePayload, type Envelope } from '../../../packages/shared/src/events';
import { consumeOnce } from '../../../packages/shared/src/outbox';
import { applyAttendance } from './attendance';
import { subjects } from './schema';

const CONSUMER = 'evaluation.subjects';

/**
 * Builds this service's own copy of each candidate (name, date of birth, shift) from
 * events. Messages may repeat, arrive late or in any order: profile and seat
 * fields are written independently, and an older seat run never overwrites a newer one.
 */
export async function applySubjects(db: Db, envelope: Envelope) {
  await consumeOnce(db, CONSUMER, envelope.id, async (tx) => {
    if (envelope.type === 'applicants.eligible') {
      const { applicants } = parsePayload('applicants.eligible', envelope);
      const rows = applicants.flatMap((a) =>
        'fullName' in a ? [{ applicantId: a.applicantId, fullName: a.fullName, dateOfBirth: a.dateOfBirth }] : [],
      );
      if (rows.length === 0) return;
      await tx
        .insert(subjects)
        .values(rows)
        .onConflictDoUpdate({
          target: subjects.applicantId,
          set: { fullName: sql`excluded.full_name`, dateOfBirth: sql`excluded.date_of_birth` },
        });
    } else if (envelope.type === 'allocation.seats') {
      const { runSeq, seats } = parsePayload('allocation.seats', envelope);
      await tx
        .insert(subjects)
        .values(seats.map((s) => ({ applicantId: s.applicantId, shift: s.shift, centre: s.centre, seatRunSeq: runSeq })))
        .onConflictDoUpdate({
          target: subjects.applicantId,
          set: { shift: sql`excluded.shift`, centre: sql`excluded.centre`, seatRunSeq: sql`excluded.seat_run_seq` },
          setWhere: sql`${subjects.seatRunSeq} is null or ${subjects.seatRunSeq} <= excluded.seat_run_seq`,
        });
    } else if (envelope.type === 'attendance.recorded') {
      await applyAttendance(tx, parsePayload('attendance.recorded', envelope).records);
    }
  });
}
