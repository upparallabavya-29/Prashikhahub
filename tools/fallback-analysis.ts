/**
 * Low-memory explanation of fallback allocations in the demo data.
 *
 * Part 1 reads all 9 lakh demo applicants one at a time, keeping only counters,
 * and computes by maximum flow the fewest applicants that ANY allocation would
 * have to send outside their three districts.
 * Part 2 runs the real algorithm on a 1/20 scale model.
 *
 *   npx tsx tools/fallback-analysis.ts
 */
import { allocate, type CentreShift } from '../services/exam/src/domain/allocation';
import { districtCode, generateCapacity } from '../services/exam/src/domain/capacity';
import { seatTypes } from '../services/exam/src/domain/feasibility';
import { describeAllocation } from '../services/exam/src/domain/report';
import { demoApplicant, demoApplicants } from '../services/registration/src/demo';

const TOTAL = 900_000;
const SCALE = 20;

const capacity = generateCapacity();
const seatsByDistrict = new Map<string, Record<(typeof seatTypes)[number], number>>();
for (const c of capacity) {
  const sum = seatsByDistrict.get(c.district) ?? { B: 0, G: 0, S: 0, U: 0 };
  for (const t of seatTypes) sum[t] += c.seats[t];
  seatsByDistrict.set(c.district, sum);
}
const districts = [...seatsByDistrict.keys()].sort();
const seats = districts.map((d) => seatTypes.reduce((s, t) => s + seatsByDistrict.get(d)![t], 0));

// Part 1: counters only.
const firstChoice = districts.map(() => 0);
const anyChoice = districts.map(() => 0);
const groups = new Map<string, { districts: number[]; count: number }>();
for (let i = 0; i < TOTAL; i += 1) {
  const wanted = [...new Set(demoApplicant(1, i).preferences.map((p) => districts.indexOf(p)))].sort((a, b) => a - b);
  const key = wanted.join(',');
  const group = groups.get(key) ?? { districts: wanted, count: 0 };
  group.count += 1;
  groups.set(key, group);
  for (const d of wanted) anyChoice[d]! += 1;
  firstChoice[districts.indexOf(demoApplicant(1, i).preferences[0])]! += 1;
}

/** Maximum number of applicants that can be seated inside their own three districts. */
function maxWithinPreferences(): number {
  const list = [...groups.values()];
  const flow = list.map(() => new Map<number, number>());
  const remaining = list.map((g) => g.count);
  const free = [...seats];
  let total = 0;
  for (;;) {
    // Breadth-first search over districts for one augmenting path.
    const parent = new Map<number, { group: number; from: number | null }>();
    const queue: number[] = [];
    list.forEach((g, i) => {
      if (remaining[i]! === 0) return;
      for (const d of g.districts) {
        if (!parent.has(d)) {
          parent.set(d, { group: i, from: null });
          queue.push(d);
        }
      }
    });
    let end: number | undefined;
    for (let head = 0; head < queue.length && end === undefined; head += 1) {
      const d = queue[head]!;
      if (free[d]! > 0) {
        end = d;
        break;
      }
      list.forEach((g, i) => {
        if ((flow[i]!.get(d) ?? 0) === 0) return;
        for (const next of g.districts) {
          if (!parent.has(next)) {
            parent.set(next, { group: i, from: d });
            queue.push(next);
          }
        }
      });
    }
    if (end === undefined) {
      checkSolution(list, flow, total);
      return total;
    }
    let amount = free[end]!;
    for (let d: number | null = end; d !== null; ) {
      const step: { group: number; from: number | null } = parent.get(d)!;
      amount = Math.min(amount, step.from === null ? remaining[step.group]! : flow[step.group]!.get(step.from)!);
      d = step.from;
    }
    free[end]! -= amount;
    total += amount;
    for (let d: number | null = end; d !== null; ) {
      const step: { group: number; from: number | null } = parent.get(d)!;
      flow[step.group]!.set(d, (flow[step.group]!.get(d) ?? 0) + amount);
      if (step.from === null) remaining[step.group]! -= amount;
      else flow[step.group]!.set(step.from, flow[step.group]!.get(step.from)! - amount);
      d = step.from;
    }
  }
}

/** Re-checks the flow itself, so the result does not rest on the search being right. */
function checkSolution(
  list: { districts: number[]; count: number }[],
  flow: Map<number, number>[],
  total: number,
) {
  const load = seats.map(() => 0);
  let seated = 0;
  list.forEach((group, i) => {
    let mine = 0;
    for (const [d, n] of flow[i]!) {
      if (n < 0 || (n > 0 && !group.districts.includes(d))) throw new Error('flow outside preferences');
      load[d]! += n;
      mine += n;
    }
    if (mine > group.count) throw new Error('group over-seated');
    seated += mine;
  });
  if (load.some((n, d) => n > seats[d]!)) throw new Error('district overfilled');
  if (seated !== total) throw new Error('flow total mismatch');
  console.log(`flow solution verified: ${seated} seated inside preferences, no district overfilled`);
}

const within = maxWithinPreferences();
console.log(`\n9 lakh demo applicants, ${seats.reduce((a, b) => a + b, 0)} seats (counters only)`);
console.log(`Fewest that must go outside their three districts under ANY rule: ${TOTAL - within} (${(((TOTAL - within) / TOTAL) * 100).toFixed(2)}%)`);
console.log('(ignores accessibility seat types, so it is a lower bound)\n');
console.table(
  districts.map((district, i) => ({
    district,
    seats: seats[i],
    firstChoice: firstChoice[i],
    anyOfThree: anyChoice[i],
    firstChoicePerSeat: Number((firstChoice[i]! / seats[i]!).toFixed(2)),
  })),
);

// Part 2: 1/20 scale model. Seats are scaled per district and seat type, split over the three shifts.
const model: CentreShift[] = districts.flatMap((district) =>
  [1, 2, 3].map((shift) => {
    const sum = seatsByDistrict.get(district)!;
    const part = (n: number) => {
      const scaled = Math.round(n / SCALE);
      return Math.floor(scaled / 3) + (shift <= scaled % 3 ? 1 : 0);
    };
    return { centre: `${district}-model`, district, shift, seats: { B: part(sum.B), G: part(sum.G), S: part(sum.S), U: part(sum.U) } };
  }),
);
if (districts[0] !== districtCode(1)) throw new Error('unexpected district codes');
const sample = demoApplicants(1, 0, TOTAL / SCALE);
const result = allocate(sample, model);
if (result.status !== 'allocated') throw new Error(JSON.stringify(result.shortages));
const report = describeAllocation(sample, model, result.assignments);
console.log(`\n1/${SCALE} model: ${sample.length} applicants (an estimate, not the 9 lakh result)`);
console.log('by preference rank:', report.byPreferenceRank, `fallback ${((report.byPreferenceRank['4'] / sample.length) * 100).toFixed(2)}%`);
console.log('order violations:', report.orderViolations);
console.table(
  Object.entries(report.byNeed).map(([need, v]) => ({ need, ...v, fallbackPercent: Number(((v.fallback / v.applicants) * 100).toFixed(2)) })),
);
console.table(report.byDistrict);
console.log(`peak memory MB: ${Math.round(process.resourceUsage().maxRSS / 1024)}`);
