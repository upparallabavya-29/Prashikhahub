import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario13 } from '../lib/scenario13';
import { startPlatform } from './harness';

describe('scenario 13: result notifications through a lossy SMS vendor (in-process stores, real HTTP simulators)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('reaches every candidate once per channel, falls back for the dropped, and tells every department', async () => {
    const report = await scenario13(platform.config, { seed: 13, scale: 400, departments: 40 });
    expect(report.checks.length).toBeGreaterThanOrEqual(12);
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
  }, 300_000);
});
