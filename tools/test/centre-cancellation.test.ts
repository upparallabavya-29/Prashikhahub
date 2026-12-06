import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { queryRows } from '../../packages/shared/src/db';
import { createEvent } from '../../packages/shared/src/events';
import { emitCancellation } from '../../services/exam/src/cancellation-service';
import { scenario3 } from '../lib/scenario3';
import { startPlatform } from './harness';

describe('scenario 3: a centre cancels (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('moves only the cancelled centre’s candidates, reissues their cards, invalidates the old QR and tells each once', async () => {
    const report = await scenario3(platform.config, { seed: 3, scale: 300 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.moved).toBeGreaterThan(5);
    expect(report.checks.length).toBeGreaterThanOrEqual(15);
  }, 240_000);

  it('announcing the cancellation again, or delivering the same news twice, changes nothing', async () => {
    const [cancellation] = await queryRows<{ run_id: string }>(platform.exam, sql`select run_id from centre_cancellations limit 1`);
    expect(await emitCancellation(platform.exam, cancellation!.run_id)).toBe(0); // already announced

    // A second copy of the same news under a new message ID (as a producer restart might send).
    const count = async () => (await queryRows<{ n: number }>(platform.notifyDb, sql`select count(*)::int as n from notifications where kind = 'seat'`))[0]!.n;
    const before = await count();
    const [one] = await queryRows<{ applicant_id: string; detail: { centre: string; reason: string; fromCentre: string; fromShift: number; toCentre: string; toShift: number; seatNo: number } }>(platform.notifyDb, sql`select applicant_id, detail from notifications where kind = 'seat' order by id limit 1`);
    const [run] = await queryRows<{ seq: number; id: string }>(platform.exam, sql`select seq, id from allocation_runs where algorithm_version like '%cancel%' limit 1`);
    const copy = createEvent('exam', 'allocation.centre-cancelled', {
      runId: run!.id,
      runSeq: run!.seq,
      centre: one!.detail.centre,
      reason: one!.detail.reason,
      moves: [{ applicantId: one!.applicant_id, fromCentre: one!.detail.fromCentre, fromShift: one!.detail.fromShift, toCentre: one!.detail.toCentre, toShift: one!.detail.toShift, seatNo: one!.detail.seatNo }],
    });
    await platform.broker.publish(copy);
    await platform.broker.drain();
    const after = await count();
    expect(after).toBe(before);
  }, 60_000);
});
