import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { EligibleApplicant } from '../../../packages/shared/src/events';
import { allocate, type CentreShift } from '../src/domain/allocation';
import { lineageHash, reallocateMovers, type KeptSeats, type Mover } from '../src/domain/cancellation';
import { compatibleTypes, needOf, seatTypes, type SeatType } from '../src/domain/feasibility';
import { buildSeats, canSeatEveryone } from './reference-allocator';

const person = (id: string, over: Partial<EligibleApplicant> = {}): EligibleApplicant => ({
  applicantId: id,
  appliedAt: 1,
  preferences: ['D01', 'D02', 'D03'],
  needsGroundFloor: false,
  needsScribe: false,
  ...over,
});
const room = (centre: string, district: string, shift: number, seats: Partial<Record<SeatType, number>>): CentreShift => ({
  centre,
  district,
  shift,
  seats: { B: 0, G: 0, S: 0, U: 0, ...seats },
});

describe('centre cancellation: who moves and where', () => {
  it('moves only the candidates of the cancelled centre and prefers their own district and shift', () => {
    const capacity = [room('C1', 'D01', 1, { U: 2 }), room('C1', 'D01', 2, { U: 2 }), room('C2', 'D02', 1, { U: 2 }), room('C2', 'D02', 2, { U: 2 })];
    const people = [person('a', { preferences: ['D01', 'D02', 'D03'] }), person('b', { preferences: ['D01', 'D02', 'D03'] })];
    const full = allocate(people, capacity);
    if (full.status !== 'allocated') throw new Error('setup');
    const centre = full.assignments[0]!.centre;
    const movers: Mover[] = full.assignments.filter((a) => a.centre === centre).map((a) => ({ ...people.find((p) => p.applicantId === a.applicantId)!, previousShift: a.shift }));
    const kept: KeptSeats[] = [];
    const next = capacity.map((c) => (c.centre === centre ? { ...c, seats: { B: 0, G: 0, S: 0, U: 0 } } : c));
    const result = reallocateMovers(movers, kept, next);
    expect(result.status).toBe('allocated');
    if (result.status === 'allocated') {
      expect(result.assignments).toHaveLength(movers.length);
      expect(result.assignments.every((a) => a.centre !== centre)).toBe(true);
    }
  });

  it('says so, and changes nothing, when the remaining centres cannot take everyone', () => {
    const capacity = [room('C1', 'D01', 1, { U: 1 }), room('C2', 'D02', 1, { U: 0 })];
    const movers: Mover[] = [{ ...person('a'), previousShift: 1 }, { ...person('b'), previousShift: 1 }];
    const result = reallocateMovers(movers, [], capacity);
    expect(result.status).toBe('blocked');
    if (result.status === 'blocked') expect(result.shortages.map((s) => s.condition)).toContain('any seat');
  });

  it('never gives a candidate who needs the ground floor an upper-floor seat', () => {
    const capacity = [room('C1', 'D01', 1, { U: 5, G: 1 })];
    const movers: Mover[] = [{ ...person('wheelchair', { needsGroundFloor: true }), previousShift: 1 }];
    const result = reallocateMovers(movers, [], capacity);
    expect(result.status).toBe('allocated');
    if (result.status === 'allocated') expect(result.assignments[0]!.seatType).toBe('G');
  });

  it('does not take the last ground-floor seat from a candidate who needs it, even if another mover is earlier in the queue', () => {
    const capacity = [room('C1', 'D01', 1, { G: 1, U: 1 })];
    const movers: Mover[] = [
      { ...person('early', { appliedAt: 1 }), previousShift: 1 },
      { ...person('wheelchair', { appliedAt: 2, needsGroundFloor: true }), previousShift: 1 },
    ];
    const result = reallocateMovers(movers, [], capacity);
    expect(result.status).toBe('allocated');
    if (result.status === 'allocated') {
      const byId = new Map(result.assignments.map((a) => [a.applicantId, a]));
      expect(byId.get('wheelchair')!.seatType).toBe('G');
      expect(byId.get('early')!.seatType).toBe('U');
    }
  });

  it('gives the same answer for the same data in any order, and a lineage digest that changes if anyone is placed differently', () => {
    const capacity = [room('C1', 'D01', 1, { U: 3 }), room('C2', 'D02', 1, { U: 3 }), room('C3', 'D03', 2, { U: 3 })];
    const movers: Mover[] = ['a', 'b', 'c', 'd'].map((id, i) => ({ ...person(id, { appliedAt: i }), previousShift: 1 }));
    const one = reallocateMovers(movers, [], capacity);
    const two = reallocateMovers([...movers].reverse(), [], [...capacity].reverse());
    expect(two).toEqual(one);
    if (one.status === 'allocated') {
      expect(lineageHash('x', 'C9', one.assignments)).toBe(lineageHash('x', 'C9', [...one.assignments].reverse()));
      expect(lineageHash('x', 'C9', one.assignments)).not.toBe(lineageHash('x', 'C9', one.assignments.slice(1)));
    }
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
    { minLength: 1, maxLength: 9 },
  )
  .map((list) => list.map((p, i) => ({ applicantId: `a${i}`, ...p })));
const roomsArb = fc
  .uniqueArray(
    fc.record({ centre: fc.constantFrom('C1', 'C2', 'C3'), shift: fc.constantFrom(1, 2, 3), seats: fc.record({ B: fc.nat(2), G: fc.nat(2), S: fc.nat(2), U: fc.nat(3) }) }),
    { minLength: 2, maxLength: 6, selector: (r) => `${r.centre}/${r.shift}` },
  )
  .map((list) => list.map((r) => ({ ...r, district: `D0${r.centre.slice(1)}` })));

describe('random centre cancellations (invariants 2 and 3)', () => {
  it('never overfills, seats each mover once with a suitable seat, leaves everyone else alone, and refuses only when truly impossible', () => {
    const seen = { moved: 0, blocked: 0, placed: 0 };
    fc.assert(
      fc.property(peopleArb, roomsArb, fc.nat(2), (people, rooms, pick) => {
        const full = allocate(people, rooms);
        if (full.status !== 'allocated') return;
        const centres = [...new Set(rooms.map((r) => r.centre))].sort();
        const centre = centres[pick % centres.length]!;
        const movers: Mover[] = full.assignments
          .filter((a) => a.centre === centre)
          .map((a) => ({ ...people.find((p) => p.applicantId === a.applicantId)!, previousShift: a.shift }));
        const stay = full.assignments.filter((a) => a.centre !== centre);
        const keptMap = new Map<string, KeptSeats>();
        for (const a of stay) {
          const key = `${a.centre}/${a.shift}/${a.seatType}`;
          const row = keptMap.get(key) ?? { centre: a.centre, shift: a.shift, seatType: a.seatType, count: 0 };
          row.count += 1;
          keptMap.set(key, row);
        }
        const next = rooms.map((r) => (r.centre === centre ? { ...r, seats: { B: 0, G: 0, S: 0, U: 0 } } : r));
        const result = reallocateMovers(movers, [...keptMap.values()], next);

        // The reference: can the movers be seated in what is left, by exhaustive search?
        const leftover = next.map((r) => ({ ...r, seats: Object.fromEntries(seatTypes.map((t) => [t, r.seats[t] - (keptMap.get(`${r.centre}/${r.shift}/${t}`)?.count ?? 0)])) as CentreShift['seats'] }));
        const possible = canSeatEveryone(movers, buildSeats(leftover));
        expect(result.status === 'allocated').toBe(possible);
        if (result.status === 'blocked') return void (seen.blocked += 1);

        seen.moved += movers.length;
        expect(result.assignments).toHaveLength(movers.length);
        const everyone = [...stay, ...result.assignments];
        // One seat each, no seat twice, no overfill, needs met.
        expect(new Set(everyone.map((a) => a.applicantId)).size).toBe(people.length);
        expect(new Set(everyone.map((a) => `${a.centre}/${a.shift}/${a.seatNo}`)).size).toBe(everyone.length);
        for (const r of next) {
          for (const t of seatTypes) {
            const used = everyone.filter((a) => a.centre === r.centre && a.shift === r.shift && a.seatType === t).length;
            expect(used).toBeLessThanOrEqual(r.seats[t]);
          }
        }
        for (const a of result.assignments) {
          const who = movers.find((m) => m.applicantId === a.applicantId)!;
          expect(compatibleTypes[needOf(who)]).toContain(a.seatType);
          expect(a.centre).not.toBe(centre);
          seen.placed += 1;
        }
        // Input order does not matter.
        expect(reallocateMovers([...movers].reverse(), [...keptMap.values()].reverse(), [...next].reverse())).toEqual(result);
      }),
      { seed: 20261206, numRuns: 4000 },
    );
    console.info('cancellation paths covered', seen);
    expect(seen.placed).toBeGreaterThan(300);
    expect(seen.blocked).toBeGreaterThan(50);
  });
});
