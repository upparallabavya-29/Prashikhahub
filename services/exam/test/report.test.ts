import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { EligibleApplicant } from '../../../packages/shared/src/events';
import { allocate, type CentreShift } from '../src/domain/allocation';
import { countOrderViolations, describeAllocation } from '../src/domain/report';

const district = fc.constantFrom('D01', 'D02', 'D03');
const people = fc
  .array(
    fc.record({
      appliedAt: fc.integer({ min: 0, max: 3 }),
      preferences: fc.tuple(district, district, district),
      needsGroundFloor: fc.boolean(),
      needsScribe: fc.boolean(),
    }),
    { maxLength: 10 },
  )
  .map((list) => list.map((p, i): EligibleApplicant => ({ applicantId: `a${i}`, ...p })));
const rooms = fc
  .uniqueArray(
    fc.record({
      n: fc.integer({ min: 1, max: 3 }),
      shift: fc.integer({ min: 1, max: 3 }),
      seats: fc.record({ B: fc.nat(3), G: fc.nat(3), S: fc.nat(3), U: fc.nat(4) }),
    }),
    { minLength: 1, maxLength: 6, selector: (r) => `${r.n}/${r.shift}` },
  )
  .map((list) => list.map((r): CentreShift => ({ centre: `C${r.n}`, district: `D0${r.n}`, shift: r.shift, seats: r.seats })));

describe('queue order within each round', () => {
  it('never passes over an earlier applicant (5,000 random inputs)', () => {
    let withLaterRounds = 0;
    fc.assert(
      fc.property(people, rooms, (applicants, capacity) => {
        const result = allocate(applicants, capacity);
        if (result.status !== 'allocated') return;
        if (result.assignments.some((a) => a.preferenceRank > 1 && !a.refused)) withLaterRounds += 1;
        expect(countOrderViolations(applicants, capacity, result.assignments)).toBe(0);
      }),
      { seed: 777, numRuns: 5000 },
    );
    expect(withLaterRounds).toBeGreaterThan(500);
  });

  it('detects a result that favours a later applicant', () => {
    const applicant = (applicantId: string, appliedAt: number): EligibleApplicant => ({
      applicantId,
      appliedAt,
      preferences: ['D01', 'D02', 'D03'],
      needsGroundFloor: false,
      needsScribe: false,
    });
    const applicants = [applicant('early', 1), applicant('late', 2)];
    const capacity: CentreShift[] = [
      { centre: 'C1', district: 'D01', shift: 1, seats: { B: 0, G: 0, S: 0, U: 1 } },
      { centre: 'C2', district: 'D02', shift: 1, seats: { B: 0, G: 0, S: 0, U: 1 } },
    ];
    const result = allocate(applicants, capacity);
    if (result.status !== 'allocated') throw new Error('expected allocation');
    expect(countOrderViolations(applicants, capacity, result.assignments)).toBe(0);
    const swapped = result.assignments.map((a, i, all) => ({ ...all[1 - i]!, applicantId: a.applicantId }));
    expect(countOrderViolations(applicants, capacity, swapped)).toBe(1);
  });

  it('breaks fallback down by need and district', () => {
    const applicants: EligibleApplicant[] = [0, 1, 2].map((i) => ({
      applicantId: `a${i}`,
      appliedAt: i,
      preferences: ['D01', 'D01', 'D01'],
      needsGroundFloor: i === 2,
      needsScribe: false,
    }));
    const capacity: CentreShift[] = [
      { centre: 'C1', district: 'D01', shift: 1, seats: { B: 0, G: 0, S: 0, U: 1 } },
      { centre: 'C2', district: 'D02', shift: 1, seats: { B: 0, G: 1, S: 0, U: 1 } },
    ];
    const result = allocate(applicants, capacity);
    if (result.status !== 'allocated') throw new Error('expected allocation');
    const report = describeAllocation(applicants, capacity, result.assignments);
    expect(report.byPreferenceRank).toEqual({ '1': 1, '2': 0, '3': 0, '4': 2 });
    expect(report.byNeed.ground).toEqual({ applicants: 1, fallback: 1, refused: 0 });
    expect(report.byDistrict[1]).toMatchObject({ district: 'D02', fallbackReceived: 2 });
    expect(report.byDistrict[0]).toMatchObject({ firstChoiceDemand: 3, fallbackWithThisFirstChoice: 2 });
  });
});
