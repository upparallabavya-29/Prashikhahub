import { describe, expect, it } from 'vitest';
import type { EligibleApplicant } from '../../../packages/shared/src/events';
import { allocate } from '../src/domain/allocation';
import { generateCapacity, stateProfile } from '../src/domain/capacity';

const total = (rows: ReturnType<typeof generateCapacity>) => rows.reduce((n, r) => n + r.seats.B + r.seats.G + r.seats.S + r.seats.U, 0);
const seatsOf = (row: { seats: { B: number; G: number; S: number; U: number } }) => row.seats.B + row.seats.G + row.seats.S + row.seats.U;
const people = (n: number): EligibleApplicant[] =>
  Array.from({ length: n }, (_, i) => ({
    applicantId: `a${String(i).padStart(5, '0')}`,
    appliedAt: i,
    preferences: [`D0${1 + (i % 3)}`, `D0${1 + ((i + 1) % 3)}`, `D0${1 + ((i + 2) % 3)}`] as [string, string, string],
    needsGroundFloor: false,
    needsScribe: false,
  }));

describe('capacity: how "200-1,200 seats" is read (an assumption the brief does not settle)', () => {
  const small = { seed: 7, centres: 9, districts: 3, minSeats: 80, maxSeats: 120 };

  it('per shift (the default) gives every shift of a centre the full figure', () => {
    const rows = generateCapacity(small);
    expect(generateCapacity({ ...small, basis: 'per-shift' })).toEqual(rows); // the default is explicit, not new behaviour
    for (let c = 0; c < small.centres; c += 1) {
      const shifts = rows.slice(c * 3, c * 3 + 3).map(seatsOf);
      expect(new Set(shifts).size).toBe(1);
      expect(shifts[0]).toBeGreaterThanOrEqual(80);
      expect(shifts[0]).toBeLessThanOrEqual(120);
    }
  });

  it('centre total splits the same figure over the three shifts', () => {
    const perShift = generateCapacity(small);
    const split = generateCapacity({ ...small, basis: 'centre-total' });
    expect(split).toHaveLength(perShift.length);
    for (let c = 0; c < small.centres; c += 1) {
      const figure = seatsOf(perShift[c * 3]!); // the same random draw: the centre's figure
      const shifts = split.slice(c * 3, c * 3 + 3).map(seatsOf);
      expect(shifts.reduce((a, b) => a + b, 0)).toBe(figure);
      expect(Math.max(...shifts) - Math.min(...shifts)).toBeLessThanOrEqual(1);
    }
  });

  it('under the centre-total reading 9 lakh can never be seated, which allocation reports instead of hiding', () => {
    // The largest possible: every one of 450 centres at 1,200 seats in total.
    expect(stateProfile.centres * stateProfile.maxSeats).toBeLessThan(900_000);
    // Same shape at small scale: more applicants than the centre totals allow, but fewer than per-shift capacity.
    const rowsPerShift = generateCapacity(small);
    const rowsTotal = generateCapacity({ ...small, basis: 'centre-total' });
    const applicants = Math.floor((total(rowsPerShift) + total(rowsTotal)) / 2);
    expect(total(rowsTotal)).toBeLessThan(applicants);
    expect(total(rowsPerShift)).toBeGreaterThan(applicants);
    const crowd = people(applicants);
    expect(allocate(crowd, rowsPerShift).status).toBe('allocated');
    const refused = allocate(crowd, rowsTotal);
    expect(refused.status).toBe('blocked');
    if (refused.status === 'blocked') expect(refused.shortages.length).toBeGreaterThan(0);
  });
});
