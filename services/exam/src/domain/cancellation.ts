import { createHash } from 'node:crypto';
import type { EligibleApplicant } from '../../../../packages/shared/src/events';
import type { Assignment, CentreShift } from './allocation';
import { compatibleTypes, isFeasible, needOf, seatTypes, shortages, type Demand, type SeatCounts, type SeatType, type Shortage } from './feasibility';

/** How many seats of one type in one centre and shift stay exactly as they were. */
export interface KeptSeats {
  centre: string;
  shift: number;
  seatType: SeatType;
  count: number;
}

export interface Mover extends EligibleApplicant {
  /** The shift they were seated in; kept when a seat in it is free, so their exam time changes as little as possible. */
  previousShift: number;
}

export type ReallocationResult =
  | { status: 'allocated'; assignments: Assignment[] }
  | { status: 'blocked'; shortages: Shortage[] };

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const zero = (): SeatCounts => ({ B: 0, G: 0, S: 0, U: 0 });

interface Cell {
  centre: string;
  district: string;
  shift: number;
  seats: SeatCounts;
  used: SeatCounts;
  total: number;
  assigned: number;
}

/**
 * Seats only the candidates of a cancelled centre. Everyone else keeps their seat untouched: `kept` seats are
 * counted as used and never revisited. Pure and deterministic, like `allocate`: the order of the inputs has no effect.
 *
 * Order: application time, then ID. Each mover tries their three districts in order, then every district in code
 * order. Inside a district a seat in their old shift is preferred, then the least filled centre, then the lowest
 * centre code and shift. Accessibility limits which seats are usable and a seat is never taken if that would leave
 * a later mover with a need unseatable (the same five-condition check the full allocation uses).
 *
 * `capacity` is the NEW capacity, in which the cancelled centre has no seats.
 */
export function reallocateMovers(
  movers: readonly Mover[],
  kept: readonly KeptSeats[],
  capacity: readonly CentreShift[],
): ReallocationResult {
  const cells = new Map<string, Cell>();
  const districts = new Map<string, { free: SeatCounts; cells: Cell[] }>();
  const free = zero();
  for (const c of [...capacity].sort((a, b) => a.shift - b.shift || compareText(a.centre, b.centre))) {
    const cell: Cell = { ...c, seats: { ...c.seats }, used: zero(), total: c.seats.B + c.seats.G + c.seats.S + c.seats.U, assigned: 0 };
    cells.set(`${c.centre}/${c.shift}`, cell);
    let district = districts.get(c.district);
    if (!district) districts.set(c.district, (district = { free: zero(), cells: [] }));
    district.cells.push(cell);
    for (const type of seatTypes) {
      free[type] += cell.seats[type];
      district.free[type] += cell.seats[type];
    }
  }
  for (const seat of kept) {
    const cell = cells.get(`${seat.centre}/${seat.shift}`);
    if (!cell) throw new Error(`A kept seat is in ${seat.centre} shift ${seat.shift}, which has no capacity`);
    cell.used[seat.seatType] += seat.count;
    cell.assigned += seat.count;
    free[seat.seatType] -= seat.count;
    districts.get(cell.district)!.free[seat.seatType] -= seat.count;
  }
  for (const cell of cells.values()) {
    for (const type of seatTypes) if (cell.used[type] > cell.seats[type]) throw new Error(`${cell.centre} shift ${cell.shift} is over capacity before anyone moves`);
  }

  const queue = [...movers].sort((a, b) => a.appliedAt - b.appliedAt || compareText(a.applicantId, b.applicantId));
  const demand: Demand = { none: 0, ground: 0, scribe: 0, both: 0 };
  for (const m of queue) demand[needOf(m)] += 1;
  const missing = shortages(free, demand);
  if (missing.length > 0) return { status: 'blocked', shortages: missing };

  const fallbackOrder = [...districts.keys()].sort(compareText);
  const assignments: Assignment[] = [];
  const refused = new Set<string>();

  function tryPlace(mover: Mover, code: string, preferenceRank: number): boolean {
    const district = districts.get(code);
    if (!district) return false;
    const need = needOf(mover);
    for (const type of compatibleTypes[need]) {
      if (district.free[type] === 0) continue;
      free[type] -= 1;
      demand[need] -= 1;
      if (!isFeasible(free, demand)) {
        free[type] += 1;
        demand[need] += 1;
        refused.add(mover.applicantId);
        continue;
      }
      let chosen: Cell | undefined;
      for (const cell of district.cells) {
        if (cell.used[type] >= cell.seats[type]) continue;
        if (!chosen) chosen = cell;
        else {
          const sameShift = (c: Cell) => (c.shift === mover.previousShift ? 0 : 1);
          const a = sameShift(cell);
          const b = sameShift(chosen);
          // Fill ratio compared in integers: cell.assigned / cell.total < chosen.assigned / chosen.total.
          if (a < b || (a === b && cell.assigned * chosen.total < chosen.assigned * cell.total)) chosen = cell;
        }
      }
      const cell = chosen!;
      let seatNo = cell.used[type] + 1;
      for (const earlier of seatTypes) {
        if (earlier === type) break;
        seatNo += cell.seats[earlier];
      }
      cell.used[type] += 1;
      cell.assigned += 1;
      district.free[type] -= 1;
      assignments.push({ applicantId: mover.applicantId, centre: cell.centre, shift: cell.shift, seatType: type, seatNo, preferenceRank, refused: refused.has(mover.applicantId) });
      return true;
    }
    return false;
  }

  let waiting: Mover[] = queue;
  for (let round = 0; round < 3; round += 1) waiting = waiting.filter((m) => !tryPlace(m, m.preferences[round]!, round + 1));
  waiting = waiting.filter((m) => !fallbackOrder.some((code) => tryPlace(m, code, 4)));
  if (waiting.length > 0) throw new Error(`Reallocation invariant broken: ${waiting.length} candidates unplaced`);
  return { status: 'allocated', assignments };
}

/** Lineage digest: the run it came from, what was cancelled and where everyone moved, in a fixed order. */
export function lineageHash(previousOutputHash: string | null, centre: string, assignments: readonly Assignment[]): string {
  const hash = createHash('sha256').update(`cancel-1|${previousOutputHash ?? 'none'}|${centre}\n`);
  for (const a of [...assignments].sort((x, y) => compareText(x.applicantId, y.applicantId))) {
    hash.update(`${a.applicantId}|${a.centre}|${a.shift}|${a.seatType}|${a.seatNo}|${a.preferenceRank}\n`);
  }
  return hash.digest('hex');
}
