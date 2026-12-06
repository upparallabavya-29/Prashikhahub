import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario6 } from '../lib/scenario6';
import { startPlatform } from './harness';

describe('scenario 6: many candidates ask for admit cards while generation runs (in-process stores)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('answers every request with the queue position, never an error, and ends with everyone downloading a PDF', async () => {
    const report = await scenario6(platform.config, { seed: 6, scale: 300 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.requests).toBeGreaterThan(1000);
  }, 240_000);
});
