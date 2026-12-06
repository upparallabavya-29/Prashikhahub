import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario4 } from '../lib/scenario4';
import { scenario5 } from '../lib/scenario5';
import { startPlatform } from './harness';

describe('scenario 4: admit cards with a killed worker (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('finishes every card after the worker dies mid-run, with no gaps or duplicates', async () => {
    const report = await scenario4(platform.config, { seed: 4, scale: 240 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.candidates).toBeGreaterThan(200);
  }, 120_000);
});

describe('scenario 5: a photo change replaces one card at once (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('makes the new card urgently, invalidates the old QR and leaves others alone', async () => {
    const report = await scenario5(platform.config, { seed: 5, scale: 100 });
    expect(report.checks.length).toBeGreaterThanOrEqual(8);
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
  }, 120_000);
});
