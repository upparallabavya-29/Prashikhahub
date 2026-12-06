import { allocateAndVerify, capacityFor, createCapacity, examCount, FULL_SCALE, loadApplicants } from './allocation-flow';
import { connectPlatform, type PlatformConfig } from './platform';

export interface Check {
  name: string;
  passed: boolean;
  detail: string;
}

export async function scenario2(config: PlatformConfig, options: { seed: number; scale: number }) {
  const platform = await connectPlatform(config);
  const full = options.scale === FULL_SCALE;
  if (full && (await examCount(platform)) !== 0) {
    throw new Error('A full-scale run needs an empty stack: use a separate Compose project with fresh volumes');
  }
  const expected = await loadApplicants(platform, config, options.seed, options.scale);
  const capacityVersion = await createCapacity(platform, capacityFor(expected, options.seed));
  const first = await allocateAndVerify(platform, capacityVersion, expected);
  config.log(`first run ${first.verification.status} in ${first.seconds.toFixed(1)}s`);
  const second = await allocateAndVerify(platform, capacityVersion, expected);
  config.log(`second run ${second.verification.status} in ${second.seconds.toFixed(1)}s`);

  const a = first.verification;
  const b = second.verification;
  const has = (prefix: string) => [...a.violations, ...b.violations].filter((v) => v.startsWith(prefix));
  const check = (name: string, passed: boolean, detail: string): Check => ({ name, passed, detail });
  const checks = [
    check('both runs completed', a.status !== 'blocked' && b.status === 'active', `${a.status}, ${b.status}`),
    check('every applicant holds one seat', a.seated === expected && b.seated === expected && has('unseated').length === 0, `${b.seated}/${expected}`),
    check('no centre and shift overfilled', has('overfilled').length + has('bad_seat').length === 0, [...has('overfilled'), ...has('bad_seat')].join() || 'none'),
    check('every accessibility need met', has('unmet').length === 0, has('unmet').join() || 'none'),
    check('rerun is identical', a.inputHash === b.inputHash && !!a.outputHash && a.outputHash === b.outputHash, `${a.outputHash?.slice(0, 16)} / ${b.outputHash?.slice(0, 16)}`),
  ];
  const ok = checks.every((c) => c.passed);
  return {
    scenario: 2,
    seed: options.seed,
    applicants: expected,
    checks,
    ok,
    verdict: !ok
      ? 'FAILED'
      : full
        ? 'PASSED at full scale (9 lakh)'
        : `checks passed at ${expected} applicants; scenario 2 requires 9 lakh (--scale full)`,
    invariants: {
      '2 capacity never exceeded': checks[2]!.passed ? 'checked: holds' : 'checked: VIOLATED',
      '3 one seat each, identical rerun': checks[1]!.passed && checks[4]!.passed ? 'checked: holds' : 'checked: VIOLATED',
      '1, 4-10': 'not checked by this scenario',
    },
  };
}
