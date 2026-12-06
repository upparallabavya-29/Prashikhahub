import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEvent } from '../../packages/shared/src/events';
import { scenario10 } from '../lib/scenario10';
import { scenario7 } from '../lib/scenario7';
import { startPlatform } from './harness';

describe('scenario 7: scanning hub uploads (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('resumes broken uploads, ignores repeats, survives a killed ingestion worker and scores each sheet once', async () => {
    const report = await scenario7(platform.config, { seed: 7, scale: 260 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.sheets).toBeGreaterThan(200);
  });
});

describe('scenario 10: versioned keys, rescoring, normalisation and revisions (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('rescores every affected sheet after a key correction and publishes numbered revisions', async () => {
    const report = await scenario10(platform.config, { seed: 10, scale: 240 });
    expect(report.checks.length).toBeGreaterThanOrEqual(20);
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.candidates).toBeGreaterThan(200);
  }, 180_000);

  it('refuses to change or delete a recorded score', async () => {
    await expect(platform.evaluation.execute(sql`update scores set quarters = quarters + 1`)).rejects.toThrow();
    await expect(platform.evaluation.execute(sql`delete from scores`)).rejects.toThrow();
  });
});

describe('scan ingestion: a message that can never succeed (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('is retried, then parked in the dead-letter queue instead of blocking the queue or being lost', async () => {
    await platform.broker.publish(createEvent('scanning-hub', 'scans.batch-uploaded', { batchId: 'BATCH-THAT-WAS-NEVER-UPLOADED' }));
    await platform.broker.drain();
    const parked = platform.broker.dead.filter((d) => d.queue === 'evaluation.ingest');
    expect(parked).toHaveLength(1);
    expect(JSON.stringify(parked[0])).toContain('BATCH-THAT-WAS-NEVER-UPLOADED'); // kept whole, so it can be replayed once fixed
    // The queue is not stuck behind it: a real batch afterwards still goes through.
    const report = await scenario7(platform.config, { seed: 7, scale: 260 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
  }, 120_000);
});

describe('scanning hub: a batch with more files than one status answer can list (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  // The Evaluation API names at most 1,000 missing files per answer and reports the true count in `missingCount`.
  // A hub that trusted the first answer sent only 1,000 of the 1,040 files and could never complete the batch.
  it('keeps asking what is missing until the whole batch has arrived and is completed', async () => {
    const control = (path: string, body: object) =>
      fetch(`${platform.config.hubUrl}/control${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-operator-token': platform.config.operatorToken },
        body: JSON.stringify(body),
      }).then((r) => r.json() as Promise<{ completed?: boolean; sent?: number; response?: unknown }>);
    const sheets = Array.from({ length: 520 }, (_, i) => ({ applicantId: `NOBODY-${i}`, shift: 1 + (i % 3) }));
    await control('/generate', { batchId: 'BATCH-OVER-1000-FILES', seed: 5, sheets });
    const upload = await control('/upload', { batchId: 'BATCH-OVER-1000-FILES' });
    expect(upload.completed).toBe(true);
    expect(upload.sent).toBe(1040);
  }, 120_000);
});
