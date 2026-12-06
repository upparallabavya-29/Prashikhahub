import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadTest } from '../lib/loadtest';
import { startPlatform } from './harness';
import { preparePopulation } from '../lib/population';
import { connectPlatform } from '../lib/platform';

describe('load test tool (smoke test against the in-process stack; not a capacity measurement)', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
    await preparePopulation(await connectPlatform(platform.config), platform.config, 3, 60);
  }, 120_000);
  afterAll(() => platform.stop());

  it('sends requests and reports throughput, latency and status codes', async () => {
    const report = await loadTest(platform.config, { target: 'card-verify', users: 8, seconds: 2, sample: 20 });
    expect(report.requests).toBeGreaterThan(20);
    expect(report.errors).toBe(0);
    expect(Object.keys(report.statuses)).toEqual(['200']);
    expect(report.latencyMs.p99).toBeGreaterThanOrEqual(report.latencyMs.p50);
  }, 60_000);
});
