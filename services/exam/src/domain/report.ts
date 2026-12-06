/** Explains an allocation result. Reads the result; never changes it. */
import type { EligibleApplicant } from '../../../../packages/shared/src/events';
import type { Assignment, CentreShift } from './allocation';
import { compatibleTypes, needOf, seatTypes, type Need } from './feasibility';

export interface DistrictRow {
  district: string;
  seats: number;
  /** Applicants naming this district first. */
  firstChoiceDemand: number;
  /** Applicants naming it first who ended in the fallback round. */
  fallbackWithThisFirstChoice: number;
  /** Fallback applicants who were sent here. */
  fallbackReceived: number;
}

export interface AllocationBreakdown {
  byPreferenceRank: Record<'1' | '2' | '3' | '4', number>;
  byNeed: Record<Need, { applicants: number; fallback: number; refused: number }>;
  byDistrict: DistrictRow[];
  orderViolations: number;
}

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function describeAllocation(
  applicants: readonly EligibleApplicant[],
  capacity: readonly CentreShift[],
  assignments: readonly Assignment[],
): AllocationBreakdown {
  const people = new Map(applicants.map((a) => [a.applicantId, a]));
  const districtOfCentre = new Map(capacity.map((c) => [c.centre, c.district]));
  const rows = new Map<string, DistrictRow>();
  const row = (district: string) => {
    let value = rows.get(district);
    if (!value) {
      value = { district, seats: 0, firstChoiceDemand: 0, fallbackWithThisFirstChoice: 0, fallbackReceived: 0 };
      rows.set(district, value);
    }
    return value;
  };
  for (const c of capacity) row(c.district).seats += seatTypes.reduce((sum, t) => sum + c.seats[t], 0);

  const byPreferenceRank = { '1': 0, '2': 0, '3': 0, '4': 0 };
  const byNeed: AllocationBreakdown['byNeed'] = {
    none: { applicants: 0, fallback: 0, refused: 0 },
    ground: { applicants: 0, fallback: 0, refused: 0 },
    scribe: { applicants: 0, fallback: 0, refused: 0 },
    both: { applicants: 0, fallback: 0, refused: 0 },
  };
  for (const a of assignments) {
    const who = people.get(a.applicantId)!;
    const need = byNeed[needOf(who)];
    need.applicants += 1;
    if (a.refused) need.refused += 1;
    byPreferenceRank[String(a.preferenceRank) as '1'] += 1;
    row(who.preferences[0]).firstChoiceDemand += 1;
    if (a.preferenceRank === 4) {
      need.fallback += 1;
      row(who.preferences[0]).fallbackWithThisFirstChoice += 1;
      row(districtOfCentre.get(a.centre)!).fallbackReceived += 1;
    }
  }
  return {
    byPreferenceRank,
    byNeed,
    byDistrict: [...rows.values()].sort((a, b) => compareText(a.district, b.district)),
    orderViolations: countOrderViolations(applicants, capacity, assignments),
  };
}

/**
 * Counts applicants who were passed over: someone later in the queue obtained,
 * in the same round, a seat they could have used in a district they were asking
 * for, although no protection check had withheld a seat from them.
 */
export function countOrderViolations(
  applicants: readonly EligibleApplicant[],
  capacity: readonly CentreShift[],
  assignments: readonly Assignment[],
): number {
  const queue = [...applicants].sort(
    (a, b) => a.appliedAt - b.appliedAt || compareText(a.applicantId, b.applicantId),
  );
  const position = new Map(queue.map((a, i) => [a.applicantId, i]));
  const districtOfCentre = new Map(capacity.map((c) => [c.centre, c.district]));

  // Latest queue position served for each round, district and seat type.
  const latest = new Map<string, number>();
  for (const a of assignments) {
    const key = `${a.preferenceRank}|${districtOfCentre.get(a.centre)}|${a.seatType}`;
    latest.set(key, Math.max(latest.get(key) ?? -1, position.get(a.applicantId)!));
  }
  const fallbackDistricts = [...new Set(capacity.map((c) => c.district))].sort(compareText);

  let violations = 0;
  for (const a of assignments) {
    if (a.refused) continue;
    const who = queue[position.get(a.applicantId)!]!;
    const mine = position.get(a.applicantId)!;
    const types = compatibleTypes[needOf(who)];
    const passedOver = (round: number, district: string) =>
      types.some((t) => (latest.get(`${round}|${district}|${t}`) ?? -1) > mine);
    let wronged = false;
    for (let round = 1; round <= Math.min(3, a.preferenceRank - 1); round += 1) {
      wronged ||= passedOver(round, who.preferences[round - 1]!);
    }
    if (a.preferenceRank === 4) {
      for (const district of fallbackDistricts) {
        if (district === districtOfCentre.get(a.centre)) break;
        wronged ||= passedOver(4, district);
      }
    }
    if (wronged) violations += 1;
  }
  return violations;
}
