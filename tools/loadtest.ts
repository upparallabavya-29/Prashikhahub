/**
 *   docker compose run --rm load-test --target results --users 200 --seconds 20
 *
 * Needs demo data (see tools/seed.ts). Prints a JSON report; exits 1 if any request failed.
 */
import { parseArgs } from 'node:util';
import { loadTest } from './lib/loadtest';
import { configFromEnv } from './lib/platform';

const { values } = parseArgs({
  options: {
    target: { type: 'string', default: 'results' },
    users: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '15' },
    sample: { type: 'string', default: '200' },
  },
});
if (values.target !== 'results' && values.target !== 'card-verify') throw new Error('--target must be results or card-verify');
const report = await loadTest(configFromEnv(), {
  target: values.target,
  users: Number(values.users),
  seconds: Number(values.seconds),
  sample: Number(values.sample),
});
console.log(JSON.stringify(report, null, 2));
process.exit(report.errors === 0 ? 0 : 1);
