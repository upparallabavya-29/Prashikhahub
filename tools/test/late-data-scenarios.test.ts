import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario14 } from '../lib/scenario14';
import { scenario15 } from '../lib/scenario15';
import { scenario17 } from '../lib/scenario17';
import { startPlatform } from './harness';

type Platform = Awaited<ReturnType<typeof startPlatform>>;

function withPlatform(setup?: () => void, teardown?: () => void) {
  const ref: { current?: Platform } = {};
  beforeAll(async () => {
    setup?.();
    ref.current = await startPlatform();
  });
  afterAll(async () => {
    await ref.current?.stop();
    teardown?.();
  });
  return () => ref.current!;
}

describe('scenario 15: attendance arrives hours late and out of order; a sheet for an absent candidate is flagged, not scored (in-process stores)', () => {
  const platform = withPlatform();
  it('decides by when marks were made, holds back absent candidates’ sheets and never edits stored results', async () => {
    const report = await scenario15(platform().config, { seed: 15, scale: 120 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.checks.length).toBeGreaterThanOrEqual(15);
  }, 180_000);
});

describe('scenario 17: an event type changes shape and old and new producers run side by side (in-process stores)', () => {
  const platform = withPlatform();
  it('takes both shapes, sets aside what no consumer understands and blocks nothing behind it', async () => {
    const report = await scenario17(platform().config, { seed: 17, scale: 80, deadLetters: async () => platform().broker.dead.length });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.checks.length).toBeGreaterThanOrEqual(9);
  }, 240_000);
});

describe('scenario 14: one shift’s normalisation is found wrong after publication (in-process stores)', () => {
  const platform = withPlatform();
  it('publishes a numbered correction, changes ranks and tells every department, including one that was down', async () => {
    const report = await scenario14(platform().config, { seed: 14, scale: 150, departments: 8 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.checks.length).toBeGreaterThanOrEqual(13);
  }, 240_000);
});
