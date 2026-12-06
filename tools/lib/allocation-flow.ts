import { stateProfile, type CapacityProfile } from '../../services/exam/src/domain/capacity';
import type { PlatformConfig, Platform } from './platform';

export const FULL_SCALE = 900_000;

export interface Verification {
  status: string;
  applicants: number;
  seated: number;
  inputHash: string;
  outputHash: string | null;
  violations: string[];
}

export const examCount = async (platform: Platform) =>
  (await platform.exam<{ count: number }>('GET', '/api/admin/eligibility/count')).count;

/** Applicants enter at Registration and reach Exam only as events. */
export async function loadApplicants(platform: Platform, config: PlatformConfig, seed: number, count: number) {
  const before = await examCount(platform);
  let inserted = 0;
  for (let from = 0; from < count; from += 50_000) {
    const size = Math.min(50_000, count - from);
    inserted += (
      await platform.registration<{ inserted: number }>('POST', '/api/admin/applicants/seed', { seed, from, count: size })
    ).inserted;
    config.log(`registration: ${from + size}/${count} applicants generated`);
  }
  for (;;) {
    const { announced } = await platform.registration<{ announced: number }>('POST', '/api/admin/eligibility/announce');
    if (announced === 0) break;
  }
  const expected = before + inserted;
  await platform.until(`exam to receive ${expected} applicants`, async () =>
    (await examCount(platform)) >= expected ? true : undefined,
  );
  config.log(`exam: received ${expected} eligible applicants`);
  return expected;
}

/** The state profile at full size; otherwise capacity about 5% above demand. */
/** `headroom` is total seats over applicants; a scenario that cancels a centre needs more than the default. */
export function capacityFor(applicants: number, seed: number, headroom = 1.05): CapacityProfile {
  // Capacity is fixed at full size (924,105 seats); the run seed varies applicants.
  if (applicants === FULL_SCALE) return stateProfile;
  const centres = 30;
  const average = (applicants * headroom) / (centres * 3);
  const maxSeats = Math.ceil(average * 1.4);
  if (maxSeats > 1200) {
    return { ...stateProfile, seed, centres: Math.min(450, Math.ceil((applicants * Math.max(1.15, headroom)) / 2100)) };
  }
  return { seed, centres, districts: 30, minSeats: Math.max(40, Math.floor(average * 0.8)), maxSeats: Math.max(60, maxSeats) };
}

export async function createCapacity(platform: Platform, profile: CapacityProfile) {
  const { capacityVersionId } = await platform.exam<{ capacityVersionId: number }>('POST', '/api/admin/capacity', {
    label: `seed ${profile.seed}`,
    generate: profile,
  });
  return capacityVersionId;
}

export async function allocateAndVerify(platform: Platform, capacityVersionId: number, expected: number) {
  const started = Date.now();
  const { runId } = await platform.exam<{ runId: string }>('POST', '/api/admin/allocations', {
    capacityVersionId,
    expectedApplicants: expected,
  });
  await platform.until(`allocation run ${runId}`, async () => {
    const run = await platform.exam<{ status: string }>('GET', `/api/admin/allocations/${runId}`);
    return run.status === 'requested' ? undefined : true;
  });
  const seconds = (Date.now() - started) / 1000;
  const verification = await platform.exam<Verification>('GET', `/api/admin/allocations/${runId}/verify`);
  return { runId, seconds, verification };
}
