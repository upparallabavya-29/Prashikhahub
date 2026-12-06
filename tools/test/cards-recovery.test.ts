import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { progress, verifyAll } from '../lib/cards-helpers';
import { connectPlatform } from '../lib/platform';
import { scenario4 } from '../lib/scenario4';
import { startPlatform } from './harness';

interface Reconciled {
  repair: boolean;
  checked: number;
  damaged: number;
  damagedSample: { applicantId: string; reason: string }[];
  waitingChunksQueued: number;
  objectsScanned: number;
  orphanObjects: number;
  orphanSample: string[];
}

describe('admit cards: lost files, damaged files and unrecorded files (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('rebuilds a missing and a corrupted card without raising its version, and reports a file nobody recorded', async () => {
    const report = await scenario4(platform.config, { seed: 21, scale: 60 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);

    const api = await connectPlatform(platform.config);
    const cards = await platform.cards.execute(sql`select applicant_id, object_key, checksum, ready_version, desired_version from admit_cards order by applicant_id limit 3`);
    const rows = (cards as unknown as { rows: { applicant_id: string; object_key: string; checksum: string; ready_version: number }[] }).rows;
    const [lost, damaged, intact] = rows;
    expect(rows).toHaveLength(3);

    platform.store.remove(lost!.object_key); // the file vanished
    await platform.store.put(damaged!.object_key, new TextEncoder().encode('half-written')); // the file is wrong
    await platform.store.put('cards/ghost/v1-0000000000000000.pdf', new TextEncoder().encode('x')); // written, never committed

    // A dry run reports and changes nothing.
    const dry = await api.cards<Reconciled>('controller', 'POST', '/api/admin/cards/reconcile', { repair: false });
    expect(dry.damaged).toBe(2);
    expect(dry.damagedSample.map((d) => d.reason).sort()).toEqual(['checksum mismatch', 'missing object']);
    expect(dry.orphanObjects).toBe(1);
    expect(dry.orphanSample).toEqual(['cards/ghost/v1-0000000000000000.pdf']);
    const before = await progress(api);
    expect(before.ready).toBe(before.total);

    // The real run makes the two files again, in the background.
    const fixed = await api.cards<Reconciled>('controller', 'POST', '/api/admin/cards/reconcile', {});
    expect(fixed.damaged).toBe(2);
    await api.until('the two repaired cards', async () => {
      const p = await progress(api);
      return p.ready === p.total ? p : undefined;
    });

    const verified = await verifyAll(api);
    expect(verified.missingObjects).toBe(0);
    expect(verified.mismatchCount).toBe(0);
    expect(verified.versionsGeneratedTwice).toBe(0); // a repair is not a duplicate
    expect(verified.candidatesWithReplacedCards).toBe(0); // and it did not replace the card

    const lostNow = await platform.cards.execute(sql`select ready_version, desired_version, checksum from admit_cards where applicant_id = ${lost!.applicant_id}`);
    const after = (lostNow as unknown as { rows: { ready_version: number; desired_version: number; checksum: string }[] }).rows[0]!;
    expect(after.ready_version).toBe(lost!.ready_version); // same version, so its QR code was never invalidated
    expect(after.checksum).toBe(lost!.checksum); // the same bytes
    const history = await api.cards<{ history: { action: string }[] }>('controller', 'GET', `/api/admin/cards/${lost!.applicant_id}`);
    expect(history.history.map((h) => h.action)).toEqual(['generated', 'repaired', 'generated']);
    const untouched = await api.cards<{ history: { action: string }[] }>('controller', 'GET', `/api/admin/cards/${intact!.applicant_id}`);
    expect(untouched.history.map((h) => h.action)).toEqual(['generated']);

    // Repeating changes nothing, and the unrecorded file is still reported, never deleted.
    const again = await api.cards<Reconciled>('controller', 'POST', '/api/admin/cards/reconcile', {});
    expect(again.damaged).toBe(0);
    expect(again.waitingChunksQueued).toBe(0);
    expect(again.orphanObjects).toBe(1);
    expect(platform.store.keys()).toContain('cards/ghost/v1-0000000000000000.pdf');
  }, 120_000);

  it('refuses to reconcile without a controller sign-in', async () => {
    expect((await fetch(`${platform.config.cardsUrl}/api/admin/cards/reconcile`, { method: 'POST' })).status).toBe(401);
  });
});
