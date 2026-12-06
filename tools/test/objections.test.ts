import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario9 } from '../lib/scenario9';
import { startPlatform } from './harness';

describe('scenario 9: objections and refunds exactly once (in-process stores, real HTTP simulators)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('charges each objection once and refunds each upheld one exactly once', async () => {
    const report = await scenario9(platform.config, { seed: 9, scale: 150, objectors: 90 });
    expect(report.checks.length).toBeGreaterThanOrEqual(10);
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
  }, 240_000);
});
