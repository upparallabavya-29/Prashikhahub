import { seededRandom } from '../../../../packages/shared/src/random';
import type { CentreShift } from './allocation';

export interface CapacityProfile {
  seed: number;
  centres: number;
  districts: number;
  minSeats: number;
  maxSeats: number;
  /**
   * How to read the brief's "200-1,200 seats" per centre (it does not say). Capacity is always stored per
   * centre and shift; this only decides how the generated figure becomes those rows.
   *  - `per-shift` (default): every shift of a centre has that many seats, so a centre holds 3x the figure over the
   *    exam. The brief's invariant 2 ("no centre and shift is ever allocated more candidates than it has seats")
   *    counts seats per centre and shift, and this reading is the only one that can seat 9 lakh.
   *  - `centre-total`: the figure is the centre's total over all shifts, split evenly across them. At most
   *    450 x 1,200 = 5.4 lakh seats exist, so 9 lakh applicants cannot all be seated; allocation reports that.
   */
  basis?: CapacityBasis;
}

export type CapacityBasis = 'per-shift' | 'centre-total';

export const stateProfile: CapacityProfile = {
  seed: 1,
  centres: 450,
  districts: 30,
  minSeats: 200,
  maxSeats: 1200,
};

export const districtCode = (n: number) => `D${String(n).padStart(2, '0')}`;

/**
 * Demo capacity. The reading of "200-1,200 seats" is a documented ASSUMPTION chosen with `profile.basis` (see
 * CapacityProfile.basis); the allocator only reads the rows produced here, so another reading needs only different data.
 */
export function generateCapacity(profile: CapacityProfile = stateProfile): CentreShift[] {
  const random = seededRandom(profile.seed);
  const rows: CentreShift[] = [];
  for (let n = 0; n < profile.centres; n += 1) {
    const centre = `C${String(n + 1).padStart(3, '0')}`;
    const district = districtCode((n % profile.districts) + 1);
    const total = random.int(profile.minSeats, profile.maxSeats);
    for (const shift of [1, 2, 3]) {
      // `centre-total`: split the figure over the three shifts (the first shifts take the remainder).
      const seats = profile.basis === 'centre-total' ? Math.floor(total / 3) + (shift <= total % 3 ? 1 : 0) : total;
      const B = Math.ceil(seats * 0.02);
      const G = Math.ceil(seats * 0.06);
      const S = Math.ceil(seats * 0.02);
      rows.push({ centre, district, shift, seats: { B, G, S, U: seats - B - G - S } });
    }
  }
  return rows;
}
