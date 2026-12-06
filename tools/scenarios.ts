/**
 * Scenario runner. Runs against the running platform.
 *
 *   docker compose run --rm scenarios 2 --seed 42 [--scale 5000 | --scale full]
 */
import { parseArgs } from 'node:util';
import { FULL_SCALE } from './lib/allocation-flow';
import { configFromEnv, type PlatformConfig } from './lib/platform';
import { scenario1 } from './lib/scenario1';
import { scenario2 } from './lib/scenario2';
import { scenario4 } from './lib/scenario4';
import { scenario10 } from './lib/scenario10';
import { scenario13 } from './lib/scenario13';
import { scenario5 } from './lib/scenario5';
import { scenario7 } from './lib/scenario7';
import { scenario9 } from './lib/scenario9';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { seed: { type: 'string', default: '42' }, scale: { type: 'string', default: '5000' } },
});
const seed = Number(values.seed);
const scale = values.scale === 'full' ? FULL_SCALE : Number(values.scale);
if (!Number.isInteger(seed) || !Number.isInteger(scale) || scale < 1) throw new Error('Invalid --seed or --scale');

type Scenario = (config: PlatformConfig, options: { seed: number; scale: number }) => Promise<{ ok: boolean }>;
const scenarios: Record<string, Scenario> = { '1': scenario1, '2': scenario2, '4': scenario4, '5': scenario5, '7': scenario7, '9': scenario9, '10': scenario10, '13': scenario13 };
const run = scenarios[positionals[0] ?? ''];
if (!run) {
  console.error(`Usage: scenarios <number> [--seed N] [--scale N|full]. Implemented: ${Object.keys(scenarios).join(', ')}`);
  process.exit(2);
}
const report = await run(configFromEnv(), { seed, scale });
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
