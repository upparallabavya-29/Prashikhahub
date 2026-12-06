/**
 * Times the pure allocation algorithm at full size, in memory, with no database
 * or broker. Evidence about the algorithm only: it does NOT pass scenario 2.
 *
 *   npx tsx tools/bench-allocation.ts [applicants]
 */
import { allocate, outputHash } from '../services/exam/src/domain/allocation';
import { generateCapacity } from '../services/exam/src/domain/capacity';
import { compatibleTypes, needOf, seatTypes } from '../services/exam/src/domain/feasibility';
import { demoApplicants } from '../services/registration/src/demo';

const count = Number(process.argv[2] ?? 900_000);
const applicants = demoApplicants(1, 0, count);
const capacity = generateCapacity();
const seats = capacity.reduce((sum, c) => sum + seatTypes.reduce((s, t) => s + c.seats[t], 0), 0);
console.log({ applicants: count, centreShifts: capacity.length, seats });

function run(label: string) {
  const started = performance.now();
  const result = allocate(applicants, capacity);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (result.status === 'blocked') throw new Error(JSON.stringify(result.shortages));
  const hash = outputHash(result.assignments);
  console.log({ run: label, seconds, placed: result.assignments.length, hash });
  return { result, hash };
}

const first = run('first');
applicants.reverse();
const second = run('second, input reversed');

const byId = new Map(applicants.map((a) => [a.applicantId, a]));
const used = new Map<string, number>();
const seatKeys = new Set<string>();
let unmetNeeds = 0;
for (const a of first.result.assignments) {
  const key = `${a.centre}/${a.shift}/${a.seatType}`;
  used.set(key, (used.get(key) ?? 0) + 1);
  seatKeys.add(`${a.centre}/${a.shift}/${a.seatNo}`);
  if (!compatibleTypes[needOf(byId.get(a.applicantId)!)].includes(a.seatType)) unmetNeeds += 1;
}
const overfilled = capacity.flatMap((c) =>
  seatTypes.filter((t) => (used.get(`${c.centre}/${c.shift}/${t}`) ?? 0) > c.seats[t]),
).length;
const perShift: Record<number, number> = {};
const perRank: Record<number, number> = {};
for (const a of first.result.assignments) {
  perShift[a.shift] = (perShift[a.shift] ?? 0) + 1;
  perRank[a.preferenceRank] = (perRank[a.preferenceRank] ?? 0) + 1;
}
const checks = {
  everyoneSeatedOnce: new Set(first.result.assignments.map((a) => a.applicantId)).size === count,
  distinctSeats: seatKeys.size === count,
  overfilledPools: overfilled,
  unmetNeeds,
  identicalRerun: first.hash === second.hash,
  refusals: first.result.assignments.filter((a) => a.refused).length,
  perShift,
  perPreferenceRank: perRank,
  peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
};
console.log(checks);
if (!checks.everyoneSeatedOnce || !checks.distinctSeats || overfilled || unmetNeeds || !checks.identicalRerun) {
  process.exit(1);
}
