import { allocateAndVerify, capacityFor, createCapacity, loadApplicants } from './allocation-flow';
import { seededRandom } from '../../packages/shared/src/random';
import type { Platform, PlatformConfig } from './platform';

export interface Seat {
  applicantId: string;
  centre: string;
  shift: number;
  seatNo: number;
}

/**
 * Registers, announces and allocates a small population, then waits until the Evaluation
 * service has heard every seat through events. Returns every seat.
 */
export async function preparePopulation(platform: Platform, config: PlatformConfig, seed: number, count: number, options: { headroom?: number } = {}) {
  const expected = await loadApplicants(platform, config, seed, count);
  const capacity = await createCapacity(platform, capacityFor(expected, seed, options.headroom));
  const run = await allocateAndVerify(platform, capacity, expected);
  if (run.verification.status !== 'active') throw new Error(`Allocation did not complete: ${run.verification.status}`);
  const seats: Seat[] = [];
  let after = '';
  for (;;) {
    const page = await platform.exam<{ seats: Seat[]; next: string | null }>('GET', `/api/admin/seats?after=${encodeURIComponent(after)}&limit=1000`);
    seats.push(...page.seats);
    if (!page.next) break;
    after = page.next;
  }
  await platform.until('the Evaluation service to receive every seat', async () => {
    const overview = await platform.evaluation<{ seated: number }>('controller', 'GET', '/api/admin/overview');
    return overview.seated >= seats.length ? true : undefined;
  });
  config.log(`population: ${seats.length} candidates seated`);
  return { seats, runId: run.runId };
}

/** A random answer key for one shift's paper: 150 entries, each a letter from A to D. */
export function randomKey(seed: number, shift: number): string[] {
  const random = seededRandom(seed * 31 + shift);
  return Array.from({ length: 150 }, () => 'ABCD'[random.int(0, 3)]!);
}
