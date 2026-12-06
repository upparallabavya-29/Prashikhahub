import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { chunk, queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { HttpError } from '../../../packages/shared/src/http';
import { enqueue } from '../../../packages/shared/src/outbox';
import { findViolations } from './allocation-service';
import { lineageHash, reallocateMovers, type KeptSeats, type Mover } from './domain/cancellation';
import type { CentreShift } from './domain/allocation';
import { ALGORITHM_VERSION } from './domain/allocation';
import {
  activeAllocation,
  allocationRuns,
  capacityVersions,
  centreCancellations,
  centreCapacity,
  seatAssignments,
  seatPublications,
} from './schema';

const SERVICE = 'exam';
export const CANCELLATION_ALGORITHM = 'cancel-1';

/**
 * Takes a centre out of service. Only the candidates seated there move; every other seat stays exactly as it was.
 *
 * Everything happens in one transaction: a new immutable capacity version (the centre has no seats), a new run that
 * copies every untouched seat and places the movers, the independent SQL check of all invariants, the switch of the
 * "in force" pointer, and the record that the news must still be announced. If anything fails nothing changes.
 *
 * DECISION (docs/solution.md): this is deliberately NOT a full rerun of the allocation. A full rerun on the changed
 * capacity would be deterministic but would reshuffle thousands of people who need not move, which the controller
 * forbids. The cancellation run is itself a deterministic function of (the run in force, the centre).
 */
export async function cancelCentre(db: Db, actor: string, centre: string, reason: string) {
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [current] = await t
      .select({ run: allocationRuns })
      .from(activeAllocation)
      .innerJoin(allocationRuns, eq(activeAllocation.runId, allocationRuns.id))
      .for('update');
    if (!current) throw new HttpError(409, 'No allocation is in force');
    const old = current.run;

    const already = await t.select().from(centreCancellations).where(eq(centreCancellations.centre, centre));
    if (already.length > 0) throw new HttpError(409, `Centre ${centre} is already cancelled`);

    const capacityRows = await t.select().from(centreCapacity).where(eq(centreCapacity.versionId, old.capacityVersionId));
    if (!capacityRows.some((r) => r.centre === centre)) throw new HttpError(404, `No such centre ${centre}`);
    const capacity: CentreShift[] = capacityRows.map((r) => ({
      centre: r.centre,
      district: r.district,
      shift: r.shift,
      seats: { B: r.seatsB, G: r.seatsG, S: r.seatsS, U: r.seatsU },
    }));
    const newCapacity = capacity.map((c) => (c.centre === centre ? { ...c, seats: { B: 0, G: 0, S: 0, U: 0 } } : c));

    const moverRows = await queryRows<{
      applicant_id: string; applied_at: string; p1: string; p2: string; p3: string; ground: boolean; scribe: boolean; previous_shift: number;
    }>(
      t,
      sql`select a.applicant_id, e.applied_at::text as applied_at, e.preference_1 as p1, e.preference_2 as p2, e.preference_3 as p3,
                 e.needs_ground_floor as ground, e.needs_scribe as scribe, a.shift as previous_shift
          from seat_assignments a join eligible_applicants e on e.applicant_id = a.applicant_id
          where a.run_id = ${old.id} and a.centre = ${centre} order by a.applicant_id`,
    );
    const movers: Mover[] = moverRows.map((r) => ({
      applicantId: r.applicant_id,
      appliedAt: Number(r.applied_at),
      preferences: [r.p1, r.p2, r.p3],
      needsGroundFloor: r.ground,
      needsScribe: r.scribe,
      previousShift: r.previous_shift,
    }));
    const keptRows = await queryRows<{ centre: string; shift: number; seat_type: 'B' | 'G' | 'S' | 'U'; n: number }>(
      t,
      sql`select centre, shift, seat_type, count(*)::int as n from seat_assignments where run_id = ${old.id} and centre <> ${centre} group by centre, shift, seat_type`,
    );
    const kept: KeptSeats[] = keptRows.map((r) => ({ centre: r.centre, shift: r.shift, seatType: r.seat_type, count: r.n }));

    const result = reallocateMovers(movers, kept, newCapacity);
    if (result.status === 'blocked') {
      throw new HttpError(409, `The ${movers.length} candidates of ${centre} cannot all be seated elsewhere: ${JSON.stringify(result.shortages)}`);
    }

    const [version] = await t.insert(capacityVersions).values({ label: `${centre} cancelled: ${reason}`.slice(0, 200) }).returning({ id: capacityVersions.id });
    for (const batch of chunk(newCapacity, 1000)) {
      await t.insert(centreCapacity).values(
        batch.map((r) => ({ versionId: version!.id, centre: r.centre, district: r.district, shift: r.shift, seatsB: r.seats.B, seatsG: r.seats.G, seatsS: r.seats.S, seatsU: r.seats.U })),
      );
    }

    const runId = randomUUID();
    const digest = lineageHash(old.outputHash, centre, result.assignments);
    const [run] = await t
      .insert(allocationRuns)
      .values({
        id: runId,
        capacityVersionId: version!.id,
        shiftPolicy: old.shiftPolicy,
        status: 'active',
        algorithmVersion: `${ALGORITHM_VERSION}+${CANCELLATION_ALGORITHM}`,
        inputHash: old.inputHash,
        outputHash: digest,
        applicantCount: old.applicantCount,
        report: { cancelledCentre: centre, reason, previousRun: old.id, moved: movers.length, byPreferenceRank: countBy(result.assignments.map((a) => a.preferenceRank)) },
        finishedAt: new Date(),
      })
      .returning({ seq: allocationRuns.seq });

    // Every seat that does not change is copied as it is.
    await t.execute(
      sql`insert into seat_assignments (run_id, applicant_id, centre, shift, seat_type, seat_no, preference_rank, refused)
          select ${runId}, applicant_id, centre, shift, seat_type, seat_no, preference_rank, refused
          from seat_assignments where run_id = ${old.id} and centre <> ${centre}`,
    );
    for (const batch of chunk(result.assignments, 2000)) await t.insert(seatAssignments).values(batch.map((a) => ({ runId, ...a })));
    await t.execute(sql`analyze seat_assignments`);

    const violations = await findViolations(t, runId, version!.id);
    if (violations.length > 0) throw new Error(`Cancellation rejected: ${violations.join('; ')}`);

    await t.update(allocationRuns).set({ status: 'superseded' }).where(eq(allocationRuns.id, old.id));
    await t.update(activeAllocation).set({ runId }).where(eq(activeAllocation.id, 1));
    // The full-run announcement is not needed: only the movers are announced, by `emitCancellation`.
    await t.insert(seatPublications).values({ runId, done: true });
    await t.insert(centreCancellations).values({ runId, previousRunId: old.id, centre, reason, requestedBy: actor, moved: movers.length, done: movers.length === 0 });
    await enqueue(t, createEvent(SERVICE, 'allocation.published', { runId, outputHash: digest, applicantCount: old.applicantCount ?? 0 }));
    return { runId, runSeq: run!.seq, capacityVersionId: version!.id, centre, moved: movers.length, previousRunId: old.id, outputHash: digest };
  });
}

const countBy = (values: number[]) => Object.fromEntries([...new Set(values)].sort().map((v) => [String(v), values.filter((x) => x === v).length]));

/**
 * Announces the movers of a cancellation in batches: their new seats (so cards are reissued and the old QR codes
 * invalidated) and one notice each (so each is told once). The cursor moves in the same transaction as the events,
 * so a crash resumes with no gaps and no repeats, and a repeat of an event is ignored by its consumer anyway.
 */
export async function emitCancellation(db: Db, runId: string, batchSize = 500): Promise<number> {
  let total = 0;
  for (;;) {
    const sent = await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      const [row] = await t.select().from(centreCancellations).where(eq(centreCancellations.runId, runId)).for('update');
      if (!row || row.done) return -1;
      const [run] = await t.select({ seq: allocationRuns.seq }).from(allocationRuns).where(eq(allocationRuns.id, runId));
      const page = await queryRows<{ applicant_id: string; to_centre: string; to_shift: number; seat_no: number; from_centre: string; from_shift: number }>(
        t,
        sql`select n.applicant_id, n.centre as to_centre, n.shift as to_shift, n.seat_no, o.centre as from_centre, o.shift as from_shift
            from seat_assignments n join seat_assignments o on o.run_id = ${row.previousRunId} and o.applicant_id = n.applicant_id
            where n.run_id = ${runId} and o.centre = ${row.centre} and n.applicant_id > ${row.cursor ?? ''}
            order by n.applicant_id limit ${batchSize}`,
      );
      if (page.length > 0) {
        await enqueue(
          t,
          createEvent(SERVICE, 'allocation.seats', {
            runId,
            runSeq: run!.seq,
            seats: page.map((p) => ({ applicantId: p.applicant_id, centre: p.to_centre, shift: p.to_shift, seatNo: p.seat_no })),
          }),
          createEvent(SERVICE, 'allocation.centre-cancelled', {
            runId,
            runSeq: run!.seq,
            centre: row.centre,
            reason: row.reason,
            moves: page.map((p) => ({ applicantId: p.applicant_id, fromCentre: p.from_centre, fromShift: p.from_shift, toCentre: p.to_centre, toShift: p.to_shift, seatNo: p.seat_no })),
          }),
        );
      }
      await t
        .update(centreCancellations)
        .set({ cursor: page.length > 0 ? page[page.length - 1]!.applicant_id : row.cursor, done: page.length < batchSize })
        .where(eq(centreCancellations.runId, runId));
      return page.length;
    });
    if (sent < 0) return total;
    total += sent;
    if (sent < batchSize) return total;
  }
}

/** Cancellations whose announcement was interrupted, for the periodic sweeper. */
export async function unfinishedCancellations(db: Db): Promise<string[]> {
  const rows = await db.select({ runId: centreCancellations.runId }).from(centreCancellations).where(eq(centreCancellations.done, false));
  return rows.map((r) => r.runId);
}

export async function listCancellations(db: Db) {
  return db.select().from(centreCancellations).orderBy(centreCancellations.createdAt);
}
