import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addToGroup,
  compareMerit,
  DROPPED,
  emptyGroup,
  explainKeyChange,
  normaliseCenti,
  QUESTIONS,
  roundCenti,
  scoreSheet,
  statsOf,
  validateKey,
  validateSheet,
} from '../src/domain/scoring';

const letters = ['A', 'B', 'C', 'D'] as const;
const blankKey = (letter = 'A') => Array.from({ length: QUESTIONS }, () => letter);
const sheetOf = (fn: (i: number) => string) => Array.from({ length: QUESTIONS }, (_, i) => fn(i)).join('');

describe('scoring a sheet', () => {
  it('gives +1, -0.25 and 0, accepts any of several correct answers and gives a dropped question to everyone', () => {
    const key = blankKey('A');
    key[1] = 'BC'; // two correct answers
    key[2] = DROPPED;
    // Q1 right, Q2 uses the second correct answer, Q3 blank but dropped, Q4 wrong, Q5 blank, rest blank.
    const answers = sheetOf((i) => ['A', 'C', '-', 'D', '-'][i] ?? '-');
    expect(scoreSheet(answers, key)).toEqual({ quarters: 4 + 4 + 4 - 1, correct: 2, wrong: 1, blank: 146, dropped: 1 });
  });

  it('validates keys and sheets', () => {
    expect(validateKey(blankKey())).toBeUndefined();
    expect(validateKey(blankKey().slice(1))).toMatch(/150/);
    expect(validateKey([...blankKey().slice(1), 'E'])).toMatch(/Question 150/);
    expect(validateSheet(sheetOf(() => '-'))).toBeUndefined();
    expect(validateSheet('ABC')).toMatch(/150/);
  });

  const keyArb = fc.array(fc.oneof(fc.constantFrom(...letters), fc.constant('AB'), fc.constant('CD'), fc.constant(DROPPED)), {
    minLength: QUESTIONS,
    maxLength: QUESTIONS,
  });
  const sheetArb = fc
    .array(fc.constantFrom('A', 'B', 'C', 'D', '-'), { minLength: QUESTIONS, maxLength: QUESTIONS })
    .map((a) => a.join(''));

  it('counts add up and marks follow the formula (property)', () => {
    fc.assert(
      fc.property(sheetArb, keyArb, (sheet, key) => {
        const s = scoreSheet(sheet, key);
        expect(s.correct + s.wrong + s.blank + s.dropped).toBe(QUESTIONS);
        expect(s.quarters).toBe(4 * (s.correct + s.dropped) - s.wrong);
      }),
      { seed: 7, numRuns: 500 },
    );
  });

  it('the explanation of a key change adds up to the change in marks (property)', () => {
    fc.assert(
      fc.property(sheetArb, keyArb, keyArb, (sheet, before, after) => {
        const changes = explainKeyChange(sheet, before, after);
        const total = changes.reduce((sum, c) => sum + c.deltaQuarters, 0);
        expect(total).toBe(scoreSheet(sheet, after).quarters - scoreSheet(sheet, before).quarters);
      }),
      { seed: 8, numRuns: 500 },
    );
  });

  it('a revised key that changes 3 answers and drops 1 explains exactly those questions', () => {
    const before = blankKey('A');
    const after = [...before];
    after[9] = 'B';
    after[19] = 'C';
    after[29] = 'AD';
    after[39] = DROPPED;
    const sheet = sheetOf((i) => (i === 9 ? 'B' : i === 19 ? 'A' : i === 29 ? 'D' : i === 39 ? '-' : 'A'));
    const changes = explainKeyChange(sheet, before, after);
    expect(changes.map((c) => [c.question, c.deltaQuarters])).toEqual([
      [10, 5], // was wrong (-1), now right (+4)
      [20, -5], // was right, now wrong
      [30, 5], // now accepts D
      [40, 4], // dropped: blank now earns the mark
    ]);
    expect(changes[3]!.why).toMatch(/dropped/);
  });
});

describe('normalisation', () => {
  it('rounds to two decimals, halves away from zero', () => {
    expect(roundCenti(1.005)).toBe(101);
    expect(roundCenti(-1.005)).toBe(-101);
    expect(roundCenti(2.344)).toBe(234);
    expect(roundCenti(2.346)).toBe(235);
  });

  it('matches a naive calculation of mean and standard deviation', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -150, max: 600 }), { minLength: 1, maxLength: 200 }), (values) => {
        const group = emptyGroup();
        for (const v of values) addToGroup(group, v);
        const marks = values.map((v) => v / 4);
        const mean = marks.reduce((a, b) => a + b, 0) / marks.length;
        const sd = Math.sqrt(marks.reduce((a, b) => a + (b - mean) ** 2, 0) / marks.length);
        const stats = statsOf(group);
        expect(stats.mean).toBeCloseTo(mean, 9);
        expect(stats.sd).toBeCloseTo(sd, 7);
      }),
      { seed: 9, numRuns: 300 },
    );
  });

  it('applies the formula and aligns every shift to the overall mean and spread (property)', () => {
    const shiftArb = fc.array(fc.integer({ min: -100, max: 600 }), { minLength: 5, maxLength: 60 });
    fc.assert(
      fc.property(fc.tuple(shiftArb, shiftArb, shiftArb), (shifts) => {
        const overall = emptyGroup();
        const groups = shifts.map((values) => {
          const g = emptyGroup();
          for (const v of values) {
            addToGroup(g, v);
            addToGroup(overall, v);
          }
          return g;
        });
        const all = statsOf(overall);
        shifts.forEach((values, index) => {
          const s = statsOf(groups[index]!);
          const normalised = values.map((v) => normaliseCenti(v, s, all) / 100);
          const mean = normalised.reduce((a, b) => a + b, 0) / normalised.length;
          // Each value is rounded to 0.005 at most, so the shift mean is within that of the overall mean.
          if (s.sd > 0) expect(Math.abs(mean - all.mean)).toBeLessThanOrEqual(0.0051);
          else expect(mean).toBeCloseTo(all.mean, 2);
        });
      }),
      { seed: 10, numRuns: 200 },
    );
  });

  it('puts a shift with no spread at the overall mean instead of dividing by zero', () => {
    expect(normaliseCenti(40, { n: 3, mean: 10, sd: 0 }, { n: 9, mean: 20.5, sd: 5 })).toBe(2050);
  });

  it('computes the formula exactly for a worked example', () => {
    // shift mean 60, shift sd 10, overall sd 12, overall mean 55; raw 72.5 -> 1.25 sd above.
    expect(normaliseCenti(290, { n: 10, mean: 60, sd: 10 }, { n: 30, mean: 55, sd: 12 })).toBe(7000);
  });
});

describe('merit order', () => {
  it('breaks ties by fewer wrong answers, then earlier date of birth', () => {
    const rows = [
      { applicantId: 'c', normalisedCenti: 5000, wrong: 3, dateOfBirth: '1999-01-01' },
      { applicantId: 'b', normalisedCenti: 5000, wrong: 2, dateOfBirth: '2000-01-01' },
      { applicantId: 'a', normalisedCenti: 5000, wrong: 2, dateOfBirth: '1999-06-01' },
      { applicantId: 'd', normalisedCenti: 5100, wrong: 9, dateOfBirth: '2001-01-01' },
    ];
    expect(rows.sort(compareMerit).map((r) => r.applicantId)).toEqual(['d', 'a', 'b', 'c']);
  });
});
