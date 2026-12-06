/** Loads small demo data once, through the public interfaces. */
import { allocateAndVerify, capacityFor, createCapacity, loadApplicants } from './lib/allocation-flow';
import { configFromEnv, connectPlatform } from './lib/platform';

const config = configFromEnv();
const count = Number(process.env.DEMO_APPLICANTS ?? 5000);
const platform = await connectPlatform(config);
// The ~40 departments that are told about each result revision (each with its own signing secret).
await platform.notifications('controller', 'POST', '/api/admin/departments/seed', { count: 40, baseUrl: config.departmentsUrl });
const { run } = await platform.exam<{ run: { id: string } | null }>('GET', '/api/admin/allocations/active');
if (count === 0) {
  config.log('demo data disabled (DEMO_APPLICANTS=0)');
} else if (run) {
  config.log('demo data already present');
} else {
  const expected = await loadApplicants(platform, config, 1, count);
  const version = await createCapacity(platform, capacityFor(expected, 1));
  const { verification } = await allocateAndVerify(platform, version, expected);
  if (verification.status !== 'active' || verification.violations.length > 0) {
    throw new Error(`Demo allocation failed: ${JSON.stringify(verification)}`);
  }
  config.log(`demo data ready: ${verification.seated} applicants seated`);
}
