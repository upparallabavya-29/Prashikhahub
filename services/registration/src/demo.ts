import type { EligibleApplicant } from '../../../packages/shared/src/events';
import { seededRandom } from '../../../packages/shared/src/random';

export interface DemoApplicant extends EligibleApplicant {
  fullName: string;
  dateOfBirth: string;
  feeStatus: 'paid' | 'waived';
}

const APPLICATIONS_OPEN = Date.UTC(2026, 7, 1);
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Synthetic applicants. Each one depends only on (seed, index), so generating in
 * several calls gives the same people as generating in one.
 */
export function demoApplicant(seed: number, index: number, districts = 30): DemoApplicant {
  const random = seededRandom((Math.imul(seed, 2654435761) ^ Math.imul(index + 1, 40503)) >>> 0);
  // Squaring skews demand towards low-numbered districts, so some overflow.
  const pick = () => `D${String(1 + Math.floor(random.next() ** 1.6 * districts)).padStart(2, '0')}`;
  const preferences: string[] = [];
  while (preferences.length < Math.min(3, districts)) {
    const code = pick();
    if (!preferences.includes(code)) preferences.push(code);
  }
  while (preferences.length < 3) preferences.push(preferences[0]!);
  const roll = random.next();
  const year = random.int(1986, 2007);
  const month = String(random.int(1, 12)).padStart(2, '0');
  const day = String(random.int(1, 28)).padStart(2, '0');
  return {
    applicantId: `A${seed}-${String(index + 1).padStart(7, '0')}`,
    fullName: `Demo Applicant ${index + 1}`,
    dateOfBirth: `${year}-${month}-${day}`,
    appliedAt: APPLICATIONS_OPEN + Math.floor(random.next() * WINDOW_MS),
    preferences: preferences as [string, string, string],
    needsGroundFloor: roll < 0.025,
    needsScribe: roll < 0.005 || (roll >= 0.025 && roll < 0.033),
    feeStatus: random.chance(0.2) ? 'waived' : 'paid',
  };
}

export function demoApplicants(seed: number, from: number, count: number, districts = 30): DemoApplicant[] {
  return Array.from({ length: count }, (_, i) => demoApplicant(seed, from + i, districts));
}
