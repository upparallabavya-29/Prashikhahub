import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { queryRows } from '../../../packages/shared/src/db';
import { createEvent, parsePayload } from '../../../packages/shared/src/events';
import { createLogger } from '../../../packages/shared/src/logger';
import { relayOutbox } from '../../../packages/shared/src/outbox';
import { createMemoryBroker, createTestDb } from '../../../packages/shared/src/testing';
import { announceEligible, seedApplicants } from '../../registration/src/applicants';
import {
  applyEligibility,
  createCapacityVersion,
  eligibleCount,
  getRun,
  requestAllocation,
  runAllocation,
  verifyRun,
} from '../src/allocation-service';
import { generateCapacity } from '../src/domain/capacity';

const migrations = (service: string) => fileURLToPath(new URL(`../../${service}/migrations`, import.meta.url));
const log = createLogger('test');
log.level = 'silent';

/**
 * Scenario 2 at small scale: both services' real migrations and code, with
 * in-process PostgreSQL and broker. It does not pass scenario 2, which needs
 * 9 lakh applicants on the running platform.
 */
describe('registration to allocation through events (2,000 applicants)', () => {
  let registration: Awaited<ReturnType<typeof createTestDb>>;
  let exam: Awaited<ReturnType<typeof createTestDb>>;
  const broker = createMemoryBroker();
  const capacity = generateCapacity({ seed: 7, centres: 9, districts: 3, minSeats: 80, maxSeats: 120 });
  let capacityVersion: number;

  const pump = async () => {
    for (;;) {
      const sent = (await relayOutbox(registration.db, broker)) + (await relayOutbox(exam.db, broker));
      const delivered = await broker.drain();
      if (sent === 0 && delivered === 0) return;
    }
  };

  beforeAll(async () => {
    registration = await createTestDb(migrations('registration'));
    exam = await createTestDb(migrations('exam'));
    await broker.consume('exam.eligibility', (e) => applyEligibility(exam.db, e));
    await broker.consume('exam.allocation', (e) =>
      runAllocation(exam.db, parsePayload('allocation.requested', e).runId, log),
    );
  });
  afterAll(async () => {
    await registration.close();
    await exam.close();
  });

  it('delivers every eligible applicant to the exam service exactly once', async () => {
    expect(await seedApplicants(registration.db, 3, 0, 2000, 3)).toBe(2000);
    expect(await seedApplicants(registration.db, 3, 0, 2000, 3)).toBe(0);
    expect(await announceEligible(registration.db, 250)).toBe(2000);
    expect(await announceEligible(registration.db, 250)).toBe(0);
    await pump();
    expect(await eligibleCount(exam.db)).toBe(2000);

    // A redelivered event changes nothing.
    const [row] = await queryRows<{ envelope: never }>(registration.db, sql`select envelope from outbox limit 1`);
    await applyEligibility(exam.db, row!.envelope);
    expect(await eligibleCount(exam.db)).toBe(2000);
  });

  it('allocates without violations and gives an identical rerun', async () => {
    capacityVersion = await createCapacityVersion(exam.db, 'test', capacity);
    const first = await requestAllocation(exam.db, capacityVersion, 'balanced');
    await pump();
    const second = await requestAllocation(exam.db, capacityVersion, 'balanced');
    await pump();

    const a = (await verifyRun(exam.db, first))!;
    const b = (await verifyRun(exam.db, second))!;
    expect(a).toMatchObject({ status: 'superseded', applicants: 2000, seated: 2000, violations: [] });
    expect(b).toMatchObject({ status: 'active', applicants: 2000, seated: 2000, violations: [] });
    expect(b.inputHash).toBe(a.inputHash);
    expect(b.outputHash).toBe(a.outputHash);
    expect(broker.dead).toEqual([]);
  });

  it('ignores a repeated allocation request', async () => {
    const before = await queryRows<{ n: number }>(exam.db, sql`select count(*)::int as n from seat_assignments`);
    const [active] = await queryRows<{ run_id: string }>(exam.db, sql`select run_id from active_allocation`);
    await runAllocation(exam.db, active!.run_id, log);
    const after = await queryRows<{ n: number }>(exam.db, sql`select count(*)::int as n from seat_assignments`);
    expect(after).toEqual(before);
  });

  it('blocks on insufficient capacity and leaves the active allocation untouched', async () => {
    const [before] = await queryRows<{ run_id: string }>(exam.db, sql`select run_id from active_allocation`);
    const small = await createCapacityVersion(exam.db, 'too small', capacity.slice(0, 3));
    const runId = await requestAllocation(exam.db, small, 'balanced');
    await pump();
    const run = (await getRun(exam.db, runId))!;
    expect(run.status).toBe('blocked');
    expect(JSON.stringify(run.report)).toContain('any seat');
    expect((await verifyRun(exam.db, runId))!.seated).toBe(0);
    const [after] = await queryRows<{ run_id: string }>(exam.db, sql`select run_id from active_allocation`);
    expect(after).toEqual(before);
  });

  it('dead-letters an unreadable event instead of retrying it forever', async () => {
    const bad = createEvent('registration', 'applicants.eligible', { applicants: [] as never });
    await broker.publish(bad);
    await broker.drain();
    expect(broker.dead.map((d) => d.queue)).toEqual(['exam.eligibility']);
  });
});
