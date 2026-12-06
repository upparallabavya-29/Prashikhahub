import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario11 } from '../lib/scenario11';
import { scenario12 } from '../lib/scenario12';
import { scenario15 } from '../lib/scenario15';
import { scenario16 } from '../lib/scenario16';
import { scenario17 } from '../lib/scenario17';
import { scenario18 } from '../lib/scenario18';
import { scenario8 } from '../lib/scenario8';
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

describe('scenario 16: a corrupt sheet image does not block anything and someone is told (in-process stores)', () => {
  const platform = withPlatform();
  it('parks the corrupt sheets, scores everything behind them, raises an alert and accepts a rescan', async () => {
    const report = await scenario16(platform().config, { seed: 16, scale: 120 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.checks.length).toBeGreaterThanOrEqual(10);
  }, 180_000);
});

describe('scenario 8: unreadable sheets go to a review queue and scoring does not wait (in-process stores)', () => {
  const platform = withPlatform();
  it('scores the readable sheets at once, blocks normalisation until people have resolved the rest', async () => {
    const report = await scenario8(platform().config, { seed: 8, scale: 150 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.checks.length).toBeGreaterThanOrEqual(10);
  }, 180_000);
});

describe('scenario 11: a scoring worker crashes halfway through rescoring (in-process stores)', () => {
  const previous = process.env.SCORING_BATCH_SIZE;
  const platform = withPlatform(
    () => void (process.env.SCORING_BATCH_SIZE = '40'),
    () => (previous === undefined ? delete process.env.SCORING_BATCH_SIZE : void (process.env.SCORING_BATCH_SIZE = previous)),
  );
  it('finishes with every sheet rescored once and the right marks', async () => {
    const report = await scenario11(platform().config, { seed: 11, scale: 240, scoringBatch: 40 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.checks.map((c) => c.name)).toContain('the worker really was killed during the rescoring');
  }, 180_000);
});

describe('scenario 12: results go live at the minute and lookups survive the scoring services stopping (in-process stores)', () => {
  const platform = withPlatform();
  it('shows nothing before the minute, everything at it, and keeps answering with the Evaluation API down', async () => {
    const report = await scenario12(platform().config, { seed: 12, scale: 150, stopScoring: () => platform().stopEvaluation(), rounds: 3 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.stopped).toBe('stopped by the test hook');
  }, 180_000);
});

describe('scenario 18: the merit list is deleted and rebuilt from history (in-process stores)', () => {
  const platform = withPlatform();
  it('rebuilds the public read model from the Evaluation service’s stored revisions, identical to what was published', async () => {
    const report = await scenario18(platform().config, { seed: 18, scale: 120 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.snapshotBytes).toBeGreaterThan(10_000);
  }, 240_000);
});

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
