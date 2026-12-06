import { randomUUID } from 'node:crypto';
import { asc, eq, gt, sql } from 'drizzle-orm';
import { chunk, queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent, parsePayload, type EligibleApplicant, type Envelope } from '../../../packages/shared/src/events';
import type { Logger } from '../../../packages/shared/src/logger';
import { consumeOnce, enqueue } from '../../../packages/shared/src/outbox';
import {
  ALGORITHM_VERSION,
  allocate,
  inputHash,
  outputHash,
  type CentreShift,
  type ShiftPolicy,
} from './domain/allocation';
import { describeAllocation } from './domain/report';
import {
  activeAllocation,
  allocationRuns,
  capacityVersions,
  centreCapacity,
  eligibleApplicants,
  seatAssignments,
  seatPublications,
} from './schema';

const SERVICE = 'exam';

export async function applyEligibility(db: Db, envelope: Envelope) {
  const { applicants } = parsePayload('applicants.eligible', envelope);
  await consumeOnce(db, 'exam.eligibility', envelope.id, async (tx) => {
    await tx
      .insert(eligibleApplicants)
      .values(
        applicants.map((a) => ({
          applicantId: a.applicantId,
          appliedAt: a.appliedAt,
          preference1: a.preferences[0],
          preference2: a.preferences[1],
          preference3: a.preferences[2],
          needsGroundFloor: a.needsGroundFloor,
          needsScribe: a.needsScribe,
        })),
      )
      .onConflictDoNothing();
  });
}

export async function eligibleCount(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(eligibleApplicants);
  return row!.count;
}

export async function isEligible(db: Db, applicantId: string): Promise<boolean> {
  const rows = await db.select().from(eligibleApplicants).where(eq(eligibleApplicants.applicantId, applicantId));
  return rows.length === 1;
}

/** Capacity is immutable: a change is a new version. */
export async function createCapacityVersion(db: Db, label: string, rows: CentreShift[]): Promise<number> {
  return db.transaction(async (tx) => {
    const [version] = await tx.insert(capacityVersions).values({ label }).returning({ id: capacityVersions.id });
    for (const batch of chunk(rows, 1000)) {
      await tx.insert(centreCapacity).values(
        batch.map((r) => ({
          versionId: version!.id,
          centre: r.centre,
          district: r.district,
          shift: r.shift,
          seatsB: r.seats.B,
          seatsG: r.seats.G,
          seatsS: r.seats.S,
          seatsU: r.seats.U,
        })),
      );
    }
    return version!.id;
  });
}

export async function requestAllocation(db: Db, capacityVersionId: number, shiftPolicy: ShiftPolicy) {
  const runId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(allocationRuns).values({
      id: runId,
      capacityVersionId,
      shiftPolicy,
      status: 'requested',
      algorithmVersion: ALGORITHM_VERSION,
    });
    await enqueue(tx as unknown as Db, createEvent(SERVICE, 'allocation.requested', { runId }));
  });
  return runId;
}

export async function getRun(db: Db, runId: string) {
  const [run] = await db.select().from(allocationRuns).where(eq(allocationRuns.id, runId));
  return run;
}

export async function activeRun(db: Db) {
  const [row] = await db
    .select({ run: allocationRuns })
    .from(activeAllocation)
    .innerJoin(allocationRuns, eq(activeAllocation.runId, allocationRuns.id));
  return row?.run;
}

async function loadInput(db: Db, capacityVersionId: number) {
  return db.transaction(
    async (tx) => {
      const applicants: EligibleApplicant[] = [];
      let after = '';
      for (;;) {
        const page = await tx
          .select()
          .from(eligibleApplicants)
          .where(gt(eligibleApplicants.applicantId, after))
          .orderBy(asc(eligibleApplicants.applicantId))
          .limit(20_000);
        if (page.length === 0) break;
        for (const r of page) {
          applicants.push({
            applicantId: r.applicantId,
            appliedAt: r.appliedAt,
            preferences: [r.preference1, r.preference2, r.preference3],
            needsGroundFloor: r.needsGroundFloor,
            needsScribe: r.needsScribe,
          });
        }
        after = page[page.length - 1]!.applicantId;
      }
      const rows = await tx.select().from(centreCapacity).where(eq(centreCapacity.versionId, capacityVersionId));
      const capacity: CentreShift[] = rows.map((r) => ({
        centre: r.centre,
        district: r.district,
        shift: r.shift,
        seats: { B: r.seatsB, G: r.seatsG, S: r.seatsS, U: r.seatsU },
      }));
      return { applicants, capacity };
    },
    { isolationLevel: 'repeatable read' },
  );
}

/**
 * Computes a requested run and activates it. All writes happen in one
 * transaction: a crash at any point leaves the previous allocation in force and
 * the run still "requested", so redelivery simply computes it again.
 */
export async function runAllocation(db: Db, runId: string, log: Logger) {
  const run = await getRun(db, runId);
  if (!run) throw new Error(`Unknown allocation run ${runId}`);
  if (run.status !== 'requested') return;

  const { applicants, capacity } = await loadInput(db, run.capacityVersionId);
  const digest = inputHash(applicants, capacity, run.shiftPolicy);
  const result = allocate(applicants, capacity, run.shiftPolicy);
  const hash = result.status === 'allocated' ? outputHash(result.assignments) : null;

  await db.transaction(async (tx) => {
    // Serialises concurrent deliveries of the same run.
    const [locked] = await tx.select().from(allocationRuns).where(eq(allocationRuns.id, runId)).for('update');
    if (locked!.status !== 'requested') return;
    const finished = { inputHash: digest, applicantCount: applicants.length, finishedAt: new Date() };

    if (result.status === 'blocked') {
      await tx
        .update(allocationRuns)
        .set({ ...finished, status: 'blocked', report: { shortages: result.shortages } })
        .where(eq(allocationRuns.id, runId));
      log.error({ runId, shortages: result.shortages }, 'allocation blocked: insufficient capacity');
      return;
    }

    for (const batch of chunk(result.assignments, 2000)) {
      await tx.insert(seatAssignments).values(batch.map((a) => ({ runId, ...a })));
    }
    // Rows inserted in this transaction have no statistics yet; without them the
    // planner can pick a quadratic plan for the checks at full size.
    await tx.execute(sql`analyze seat_assignments`);
    const violations = await findViolations(tx as unknown as Db, runId, run.capacityVersionId);
    if (violations.length > 0) throw new Error(`Allocation rejected: ${violations.join('; ')}`);

    const [current] = await tx
      .select({ seq: allocationRuns.seq, runId: allocationRuns.id })
      .from(activeAllocation)
      .innerJoin(allocationRuns, eq(activeAllocation.runId, allocationRuns.id))
      .for('update');
    // A run requested later must never be replaced by one requested earlier.
    const stale = current !== undefined && current.seq > locked!.seq;
    const report = describeAllocation(applicants, capacity, result.assignments);
    if (report.orderViolations > 0) throw new Error(`Allocation rejected: order_violations=${report.orderViolations}`);
    await tx
      .update(allocationRuns)
      .set({ ...finished, outputHash: hash, report, status: stale ? 'superseded' : 'active' })
      .where(eq(allocationRuns.id, runId));
    if (stale) return;
    if (current) {
      await tx.update(allocationRuns).set({ status: 'superseded' }).where(eq(allocationRuns.id, current.runId));
    }
    await tx
      .insert(activeAllocation)
      .values({ id: 1, runId })
      .onConflictDoUpdate({ target: activeAllocation.id, set: { runId } });
    await enqueue(
      tx as unknown as Db,
      createEvent(SERVICE, 'allocation.published', {
        runId,
        outputHash: hash!,
        applicantCount: result.assignments.length,
      }),
    );
    await tx.insert(seatPublications).values({ runId }).onConflictDoNothing();
  });
  // Announce every seat to the services that need it. Resumable: see emitSeats.
  await emitSeats(db, runId);
  log.info({ runId, status: result.status, applicants: applicants.length, outputHash: hash }, 'allocation run finished');
}

/**
 * Announces the seats of an active run in batches (event `allocation.seats`). The cursor moves in
 * the same transaction that stores each batch's event, so a crash resumes without gaps or repeats.
 */
export async function emitSeats(db: Db, runId: string, batchSize = 1000): Promise<number> {
  let total = 0;
  for (;;) {
    const sent = await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      const [publication] = await t.select().from(seatPublications).where(eq(seatPublications.runId, runId)).for('update');
      if (!publication || publication.done) return -1;
      const [run] = await t.select().from(allocationRuns).where(eq(allocationRuns.id, runId));
      if (!run || run.status !== 'active') {
        // A newer run replaced this one before it was fully announced; its seats no longer matter.
        await t.update(seatPublications).set({ done: true }).where(eq(seatPublications.runId, runId));
        return -1;
      }
      const page = await queryRows<{ applicant_id: string; centre: string; shift: number; seat_no: number }>(
        t,
        sql`select applicant_id, centre, shift, seat_no from seat_assignments
            where run_id = ${runId} and not refused and applicant_id > ${publication.cursor ?? ''}
            order by applicant_id limit ${batchSize}`,
      );
      if (page.length > 0) {
        await enqueue(
          t,
          createEvent(SERVICE, 'allocation.seats', {
            runId,
            runSeq: run.seq,
            seats: page.map((p) => ({ applicantId: p.applicant_id, centre: p.centre, shift: p.shift, seatNo: p.seat_no })),
          }),
        );
      }
      await t
        .update(seatPublications)
        .set({ cursor: page.length > 0 ? page[page.length - 1]!.applicant_id : publication.cursor, done: page.length < batchSize })
        .where(eq(seatPublications.runId, runId));
      return page.length;
    });
    if (sent < 0) return total;
    total += sent;
    if (sent < batchSize) return total;
  }
}

/** Runs whose seats were not fully announced, for the periodic sweeper. */
export async function unfinishedSeatRuns(db: Db): Promise<string[]> {
  const rows = await db.select({ runId: seatPublications.runId }).from(seatPublications).where(eq(seatPublications.done, false));
  return rows.map((r) => r.runId);
}

/** Independent re-check in SQL of what the algorithm claims. */
export async function findViolations(db: Db, runId: string, capacityVersionId: number): Promise<string[]> {
  const [row] = await queryRows<{
    unseated: number;
    overfilled: number;
    bad_seat_numbers: number;
    unmet_needs: number;
  }>(
    db,
    sql`
      with mine as not materialized (select * from seat_assignments where run_id = ${runId}),
      cap as (select * from centre_capacity where version_id = ${capacityVersionId}),
      pools as (
        select centre, shift, seat_type, count(*)::int as used
        from mine group by centre, shift, seat_type
      )
      select
        (select count(*)::int from eligible_applicants e
           where not exists (select 1 from mine m where m.applicant_id = e.applicant_id)) as unseated,
        (select count(*)::int from pools p left join cap c using (centre, shift)
           where c.centre is null or p.used > case p.seat_type
             when 'B' then c.seats_b when 'G' then c.seats_g
             when 'S' then c.seats_s else c.seats_u end) as overfilled,
        (select count(*)::int from mine m join cap c using (centre, shift)
           where m.seat_no < 1 or m.seat_no > c.seats_b + c.seats_g + c.seats_s + c.seats_u) as bad_seat_numbers,
        (select count(*)::int from mine m join eligible_applicants e using (applicant_id)
           where (e.needs_ground_floor and m.seat_type not in ('B', 'G'))
              or (e.needs_scribe and m.seat_type not in ('B', 'S'))) as unmet_needs
    `,
  );
  return Object.entries(row!)
    .filter(([, count]) => Number(count) > 0)
    .map(([name, count]) => `${name}=${count}`);
}

export async function verifyRun(db: Db, runId: string) {
  const run = await getRun(db, runId);
  if (!run) return undefined;
  const [seated] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(seatAssignments)
    .where(eq(seatAssignments.runId, runId));
  return {
    status: run.status,
    applicants: run.applicantCount,
    seated: seated!.count,
    inputHash: run.inputHash,
    outputHash: run.outputHash,
    violations: run.status === 'blocked' ? [] : await findViolations(db, runId, run.capacityVersionId),
  };
}
