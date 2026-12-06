import { createHash } from 'node:crypto';
import type { EligibleApplicant } from '../../../../packages/shared/src/events';
import {
  compatibleTypes,
  isFeasible,
  needOf,
  seatTypes,
  shortages,
  type Demand,
  type SeatCounts,
  type SeatType,
  type Shortage,
} from './feasibility';

export const ALGORITHM_VERSION = 'alloc-1';

/**
 * balanced: fill the shift with the lowest statewide fill ratio first.
 * in-order: fill the lowest-numbered shift first.
 * Neither comes from the assessment; the choice is recorded with each run.
 */
export type ShiftPolicy = 'balanced' | 'in-order';

export interface CentreShift {
  centre: string;
  district: string;
  shift: number;
  seats: SeatCounts;
}

export interface Assignment {
  applicantId: string;
  centre: string;
  shift: number;
  seatType: SeatType;
  seatNo: number;
  /** 1-3 for a stated preference, 4 for the fallback round. */
  preferenceRank: number;
  /** A seat was withheld from this applicant to protect someone's accessibility need. */
  refused: boolean;
}

export type AllocationResult =
  | { status: 'allocated'; assignments: Assignment[] }
  | { status: 'blocked'; shortages: Shortage[] };

interface Cell {
  centre: string;
  district: string;
  shift: number;
  seats: SeatCounts;
  used: SeatCounts;
  total: number;
  assigned: number;
}

interface District {
  free: SeatCounts;
  cells: Cell[];
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const zero = (): SeatCounts => ({ B: 0, G: 0, S: 0, U: 0 });

/**
 * Pure and deterministic: no clock, no randomness, and the order of the input
 * arrays has no effect. Applicants are served by preference round, then
 * application time, then ID. Accessibility limits which seats a person can use;
 * it never moves them up the queue.
 */
export function allocate(
  applicants: readonly EligibleApplicant[],
  capacity: readonly CentreShift[],
  shiftPolicy: ShiftPolicy = 'balanced',
): AllocationResult {
  const queue = [...applicants].sort(
    (a, b) => a.appliedAt - b.appliedAt || compareText(a.applicantId, b.applicantId),
  );
  assertUnique(applicants.map((a) => a.applicantId), 'applicant');
  assertUnique(capacity.map((c) => `${c.centre}/${c.shift}`), 'centre and shift');

  const cells: Cell[] = capacity
    .map((c) => {
      for (const type of seatTypes) {
        if (!Number.isInteger(c.seats[type]) || c.seats[type] < 0) throw new Error(`Invalid seat count at ${c.centre}`);
      }
      const total = c.seats.B + c.seats.G + c.seats.S + c.seats.U;
      return { ...c, seats: { ...c.seats }, used: zero(), total, assigned: 0 };
    })
    .sort((a, b) => a.shift - b.shift || compareText(a.centre, b.centre));

  const free = zero();
  const districts = new Map<string, District>();
  const shiftTotals = new Map<number, { capacity: number; assigned: number }>();
  for (const cell of cells) {
    let district = districts.get(cell.district);
    if (!district) districts.set(cell.district, (district = { free: zero(), cells: [] }));
    district.cells.push(cell);
    for (const type of seatTypes) {
      free[type] += cell.seats[type];
      district.free[type] += cell.seats[type];
    }
    const shift = shiftTotals.get(cell.shift) ?? { capacity: 0, assigned: 0 };
    shift.capacity += cell.total;
    shiftTotals.set(cell.shift, shift);
  }
  const fallbackOrder = [...districts.keys()].sort(compareText);

  const demand: Demand = { none: 0, ground: 0, scribe: 0, both: 0 };
  for (const applicant of queue) demand[needOf(applicant)] += 1;
  const missing = shortages(free, demand);
  if (missing.length > 0) return { status: 'blocked', shortages: missing };

  /** Cell choice: shift by policy, then least-filled centre, then centre code. */
  function chooseCell(district: District, type: SeatType): Cell {
    let shift: number | undefined;
    for (const cell of district.cells) {
      if (cell.used[type] >= cell.seats[type] || cell.shift === shift) continue;
      if (shift === undefined) shift = cell.shift;
      else if (shiftPolicy === 'balanced') {
        const next = shiftTotals.get(cell.shift)!;
        const best = shiftTotals.get(shift)!;
        // next.assigned/next.capacity < best.assigned/best.capacity, in integers.
        if (next.assigned * best.capacity < best.assigned * next.capacity) shift = cell.shift;
      }
    }
    let chosen: Cell | undefined;
    for (const cell of district.cells) {
      if (cell.shift !== shift || cell.used[type] >= cell.seats[type]) continue;
      if (!chosen || cell.assigned * chosen.total < chosen.assigned * cell.total) chosen = cell;
    }
    return chosen!;
  }

  const assignments: Assignment[] = [];
  const refused = new Set<string>();

  function tryPlace(applicant: EligibleApplicant, code: string, preferenceRank: number): boolean {
    const district = districts.get(code);
    if (!district) return false;
    const need = needOf(applicant);
    for (const type of compatibleTypes[need]) {
      if (district.free[type] === 0) continue;
      // Protection check: could everyone else still be seated if we take this seat?
      free[type] -= 1;
      demand[need] -= 1;
      if (!isFeasible(free, demand)) {
        free[type] += 1;
        demand[need] += 1;
        refused.add(applicant.applicantId);
        continue;
      }
      const cell = chooseCell(district, type);
      let seatNo = cell.used[type] + 1;
      for (const earlier of seatTypes) {
        if (earlier === type) break;
        seatNo += cell.seats[earlier];
      }
      cell.used[type] += 1;
      cell.assigned += 1;
      district.free[type] -= 1;
      shiftTotals.get(cell.shift)!.assigned += 1;
      assignments.push({
        applicantId: applicant.applicantId,
        centre: cell.centre,
        shift: cell.shift,
        seatType: type,
        seatNo,
        preferenceRank,
        refused: refused.has(applicant.applicantId),
      });
      return true;
    }
    return false;
  }

  let waiting: EligibleApplicant[] = queue;
  for (let round = 0; round < 3; round += 1) {
    waiting = waiting.filter((a) => !tryPlace(a, a.preferences[round]!, round + 1));
  }
  waiting = waiting.filter((a) => !fallbackOrder.some((code) => tryPlace(a, code, 4)));
  // Cannot happen while the five conditions hold; fail loudly rather than publish.
  if (waiting.length > 0) throw new Error(`Allocation invariant broken: ${waiting.length} applicants unplaced`);

  return { status: 'allocated', assignments };
}

function assertUnique(keys: string[], what: string) {
  if (new Set(keys).size !== keys.length) throw new Error(`Duplicate ${what} in allocation input`);
}

/** Order-independent digest of a result, used to prove that reruns are identical. */
export function outputHash(assignments: readonly Assignment[]): string {
  const hash = createHash('sha256');
  for (const a of [...assignments].sort((x, y) => compareText(x.applicantId, y.applicantId))) {
    hash.update(`${a.applicantId}|${a.centre}|${a.shift}|${a.seatType}|${a.seatNo}|${a.preferenceRank}\n`);
  }
  return hash.digest('hex');
}

export function inputHash(
  applicants: readonly EligibleApplicant[],
  capacity: readonly CentreShift[],
  shiftPolicy: ShiftPolicy,
): string {
  const hash = createHash('sha256').update(`${ALGORITHM_VERSION}|${shiftPolicy}\n`);
  for (const a of [...applicants].sort((x, y) => compareText(x.applicantId, y.applicantId))) {
    hash.update(`${a.applicantId}|${a.appliedAt}|${a.preferences.join(',')}|${a.needsGroundFloor}|${a.needsScribe}\n`);
  }
  const rows = capacity.map(
    (c) => `${c.centre}|${c.district}|${c.shift}|${seatTypes.map((t) => c.seats[t]).join(',')}\n`,
  );
  for (const row of rows.sort(compareText)) hash.update(row);
  return hash.digest('hex');
}
