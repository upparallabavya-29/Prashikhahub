/**
 * Seat types. B: ground floor and scribe-capable. G: ground floor only.
 * S: upper floor, scribe-capable. U: upper floor, ordinary.
 */
export const seatTypes = ['B', 'G', 'S', 'U'] as const;
export type SeatType = (typeof seatTypes)[number];
export type SeatCounts = Record<SeatType, number>;

/** Unplaced applicants, counted by what they need. */
export interface Demand {
  none: number;
  ground: number;
  scribe: number;
  both: number;
}
export type Need = keyof Demand;

export function needOf(applicant: { needsGroundFloor: boolean; needsScribe: boolean }): Need {
  if (applicant.needsGroundFloor) return applicant.needsScribe ? 'both' : 'ground';
  return applicant.needsScribe ? 'scribe' : 'none';
}

/** Seat types each need can use, least specialised first. */
export const compatibleTypes: Record<Need, readonly SeatType[]> = {
  both: ['B'],
  ground: ['G', 'B'],
  scribe: ['S', 'B'],
  none: ['U', 'G', 'S', 'B'],
};

export interface Shortage {
  condition: string;
  needed: number;
  available: number;
}

/**
 * Hall's marriage theorem for four needs and four seat types: every unplaced
 * applicant can still get a suitable seat if and only if all five hold.
 */
export function shortages(free: SeatCounts, demand: Demand): Shortage[] {
  const { B, G, S, U } = free;
  const { none, ground, scribe, both } = demand;
  const checks: Shortage[] = [
    { condition: 'ground floor and scribe', needed: both, available: B },
    { condition: 'ground floor', needed: both + ground, available: B + G },
    { condition: 'scribe', needed: both + scribe, available: B + S },
    { condition: 'any accessible seat', needed: both + ground + scribe, available: B + G + S },
    { condition: 'any seat', needed: both + ground + scribe + none, available: B + G + S + U },
  ];
  return checks.filter((check) => check.needed > check.available);
}

/** Same five conditions as `shortages`, without allocating; used per seat. */
export function isFeasible(free: SeatCounts, demand: Demand): boolean {
  const { B, G, S, U } = free;
  const { none, ground, scribe, both } = demand;
  return (
    both <= B &&
    both + ground <= B + G &&
    both + scribe <= B + S &&
    both + ground + scribe <= B + G + S &&
    both + ground + scribe + none <= B + G + S + U
  );
}
