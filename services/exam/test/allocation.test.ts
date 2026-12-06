import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { allocate, outputHash, type CentreShift, type ShiftPolicy } from '../src/domain/allocation';
import { isFeasible, shortages, type SeatCounts } from '../src/domain/feasibility';
import type { EligibleApplicant } from '../../../packages/shared/src/events';
import { buildSeats, canSeatEveryone, referenceAllocate } from './reference-allocator';

const person = (id: string, over: Partial<EligibleApplicant> = {}): EligibleApplicant => ({
  applicantId: id,
  appliedAt: 1,
  preferences: ['D01', 'D02', 'D03'],
  needsGroundFloor: false,
  needsScribe: false,
  ...over,
});

const room = (centre: string, district: string, seats: Partial<SeatCounts>, shift = 1): CentreShift => ({
  centre,
  district,
  shift,
  seats: { B: 0, G: 0, S: 0, U: 0, ...seats },
});

const needs = (ground: boolean, scribe: boolean) => ({ needsGroundFloor: ground, needsScribe: scribe });

function assigned(result: ReturnType<typeof allocate>) {
  if (result.status !== 'allocated') throw new Error('expected an allocation');
  return new Map(result.assignments.map((a) => [a.applicantId, a]));
}

describe('feasibility conditions', () => {
  it('agree with exhaustive search for every demand and supply from 0 to 3 (65,536 cases)', () => {
    let mismatches = 0;
    for (let code = 0; code < 4 ** 8; code += 1) {
      const d = Array.from({ length: 8 }, (_, i) => (code >> (2 * i)) & 3) as number[];
      const free = { B: d[0]!, G: d[1]!, S: d[2]!, U: d[3]! };
      const demand = { both: d[4]!, ground: d[5]!, scribe: d[6]!, none: d[7]! };
      const people = [
        ...Array.from({ length: demand.both }, () => needs(true, true)),
        ...Array.from({ length: demand.ground }, () => needs(true, false)),
        ...Array.from({ length: demand.scribe }, () => needs(false, true)),
        ...Array.from({ length: demand.none }, () => needs(false, false)),
      ].map((n, i) => person(`p${i}`, n));
      const truth = canSeatEveryone(people, buildSeats([room('C1', 'D01', free)]));
      if (isFeasible(free, demand) !== truth || (shortages(free, demand).length === 0) !== truth) mismatches += 1;
    }
    expect(mismatches).toBe(0);
  });
});

describe('allocation order', () => {
  it('serves all first preferences by application time before any second preference', () => {
    const result = assigned(
      allocate(
        [
          person('early', { appliedAt: 1, preferences: ['D02', 'D01', 'D03'] }),
          person('mid', { appliedAt: 2, preferences: ['D02', 'D01', 'D03'] }),
          person('late', { appliedAt: 3, preferences: ['D01', 'D02', 'D03'] }),
        ],
        [room('C1', 'D01', { U: 1 }), room('C2', 'D02', { U: 1 }), room('C3', 'D03', { U: 1 })],
      ),
    );
    expect(result.get('early')!.centre).toBe('C2');
    expect(result.get('late')!.centre).toBe('C1'); // its first preference beats mid's second
    expect(result.get('mid')).toMatchObject({ centre: 'C3', preferenceRank: 3 });
  });

  it('does not move an accessibility applicant ahead in the queue', () => {
    const result = assigned(
      allocate(
        [person('first', { appliedAt: 1 }), person('wheelchair', { appliedAt: 2, needsGroundFloor: true })],
        [room('C1', 'D01', { G: 1 }), room('C2', 'D02', { G: 1 })],
      ),
    );
    expect(result.get('first')).toMatchObject({ centre: 'C1', preferenceRank: 1 });
    expect(result.get('wheelchair')).toMatchObject({ centre: 'C2', preferenceRank: 2 });
  });

  it('withholds a seat only when taking it would strand an accessibility need, and records it', () => {
    const result = assigned(
      allocate(
        [person('first', { appliedAt: 1 }), person('wheelchair', { appliedAt: 2, needsGroundFloor: true })],
        [room('C1', 'D01', { G: 1 }), room('C2', 'D02', { U: 1 })],
      ),
    );
    expect(result.get('first')).toMatchObject({ centre: 'C2', refused: true });
    expect(result.get('wheelchair')).toMatchObject({ centre: 'C1', seatType: 'G' });
  });

  it('treats ground floor and scribe as separate needs', () => {
    const result = assigned(allocate([person('writer', needs(false, true))], [room('C1', 'D01', { S: 1, G: 1 })]));
    expect(result.get('writer')!.seatType).toBe('S');
  });
});

describe('insufficient capacity', () => {
  const cases: [string, EligibleApplicant[], Partial<SeatCounts>, string][] = [
    ['ground and scribe', [person('a', needs(true, true))], { G: 5, S: 5, U: 5 }, 'ground floor and scribe'],
    ['ground floor', [person('a', needs(true, false))], { S: 5, U: 5 }, 'ground floor'],
    ['scribe', [person('a', needs(false, true))], { G: 5, U: 5 }, 'scribe'],
    [
      'accessible seats combined',
      [person('a', needs(true, false)), person('b', needs(false, true)), person('c', needs(true, false))],
      { B: 2, U: 5 },
      'any accessible seat',
    ],
    ['total seats', [person('a'), person('b')], { U: 1 }, 'any seat'],
  ];

  it.each(cases)('blocks and names the shortage: %s', (_name, people, seats, condition) => {
    const rooms = [room('C1', 'D01', seats)];
    const result = allocate(people, rooms);
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.shortages.map((s) => s.condition)).toContain(condition);
    expect(canSeatEveryone(people, buildSeats(rooms))).toBe(false);
  });

  it('allocates when capacity is an exact fit', () => {
    const people = [person('a', needs(true, true)), person('b', needs(true, false)), person('c', needs(false, true)), person('d')];
    expect(allocate(people, [room('C1', 'D01', { B: 1, G: 1, S: 1, U: 1 })]).status).toBe('allocated');
  });
});

const districtArb = fc.constantFrom('D01', 'D02', 'D03');
const peopleArb = fc
  .array(
    fc.record({
      appliedAt: fc.integer({ min: 0, max: 3 }),
      preferences: fc.tuple(districtArb, districtArb, districtArb),
      needsGroundFloor: fc.boolean(),
      needsScribe: fc.boolean(),
    }),
    { minLength: 0, maxLength: 7 },
  )
  .map((list) => list.map((p, i) => ({ applicantId: `a${i}`, ...p })));
const seatArb = fc.record({
  B: fc.nat(2),
  G: fc.nat(2),
  S: fc.nat(2),
  U: fc.nat(3),
});
const roomsArb = fc
  .uniqueArray(
    fc.record({ centre: fc.constantFrom('C1', 'C2', 'C3'), shift: fc.constantFrom(1, 2, 3), seats: seatArb }),
    { minLength: 1, maxLength: 5, selector: (r) => `${r.centre}/${r.shift}` },
  )
  .map((list) => list.map((r) => ({ ...r, district: `D0${r.centre.slice(1)}` })));
const policyArb = fc.constantFrom<ShiftPolicy>('balanced', 'in-order');

describe('random inputs (invariants 2 and 3)', () => {
  it('matches the exhaustive-search reference allocator seat for seat', () => {
    const seen = { allocated: 0, blocked: 0, withRefusal: 0, withFallback: 0 };
    fc.assert(
      fc.property(peopleArb, roomsArb, policyArb, (people, rooms, policy) => {
        const actual = allocate(people, rooms, policy);
        const expected = referenceAllocate(people, rooms, policy);
        expect(actual.status).toBe(expected.status);
        seen[actual.status] += 1;
        if (actual.status === 'allocated' && expected.status === 'allocated') {
          expect(actual.assignments).toEqual(expected.assignments);
          if (actual.assignments.some((a) => a.refused)) seen.withRefusal += 1;
          if (actual.assignments.some((a) => a.preferenceRank === 4)) seen.withFallback += 1;
        }
      }),
      { seed: 20261205, numRuns: 16000 },
    );
    // Guards against a generator that rarely reaches the interesting paths.
    console.info('allocation paths covered', seen);
    expect(seen.allocated).toBeGreaterThan(1000);
    expect(seen.blocked).toBeGreaterThan(1000);
    expect(seen.withRefusal).toBeGreaterThan(100);
    expect(seen.withFallback).toBeGreaterThan(100);
  });

  it('never overfills, seats everyone exactly once, meets needs, and ignores input order', () => {
    fc.assert(
      fc.property(peopleArb, roomsArb, policyArb, (people, rooms, policy) => {
        const result = allocate(people, rooms, policy);
        if (result.status === 'blocked') {
          expect(canSeatEveryone(people, buildSeats(rooms))).toBe(false);
          return;
        }
        expect(new Set(result.assignments.map((a) => a.applicantId)).size).toBe(people.length);
        expect(new Set(result.assignments.map((a) => `${a.centre}/${a.shift}/${a.seatNo}`)).size).toBe(people.length);
        const seats = buildSeats(rooms);
        for (const a of result.assignments) {
          const seat = seats.find((s) => s.centre === a.centre && s.shift === a.shift && s.seatNo === a.seatNo);
          const who = people.find((p) => p.applicantId === a.applicantId)!;
          expect(seat?.type).toBe(a.seatType);
          expect(!who.needsGroundFloor || seat!.ground).toBe(true);
          expect(!who.needsScribe || seat!.scribe).toBe(true);
        }
        const again = allocate([...people].reverse(), [...rooms].reverse(), policy);
        expect(again.status === 'allocated' && outputHash(again.assignments)).toBe(outputHash(result.assignments));
      }),
      { seed: 424242, numRuns: 2000 },
    );
  });
});
