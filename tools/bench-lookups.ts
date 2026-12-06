/**
 * Scaled-down result-lookup load test, self-contained: starts the platform in this process, publishes real results by
 * running scenario 10, then drives GET /api/public/results with the load generator (tools/loadtest.ts) in a SEPARATE
 * process at rising concurrency, and prints one row per step with the server's CPU use and memory.
 *
 *   npx tsx tools/bench-lookups.ts [--scale 600] [--seconds 10] [--users 1,8,32,128,256] [--target results|card-verify]
 *
 * What it measures: the Public API (Express) with its read model on in-process PostgreSQL (PGlite) and an in-memory
 * cache, with the other services idle in the same process, on the machine you run it on. What it does NOT include: a
 * network, a real PostgreSQL server, Redis, several API copies, or a load balancer. Read the numbers as "what one Node
 * process does here and where its single core saturates", not as the capacity of the Compose stack.
 */
import { execFile } from 'node:child_process';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';
import { scenario10 } from './lib/scenario10';
import { startPlatform } from './test/harness';
import type { LoadReport } from './lib/loadtest';

const run = promisify(execFile);
const { values } = parseArgs({
  options: {
    scale: { type: 'string', default: '600' },
    seconds: { type: 'string', default: '10' },
    users: { type: 'string', default: '1,8,32,128,256' },
    target: { type: 'string', default: 'results' },
    sample: { type: 'string', default: '200' },
  },
});
const levels = values.users!.split(',').map(Number);
const seconds = Number(values.seconds);

const platform = await startPlatform();
const config = { ...platform.config, log: (line: string) => console.error(line) };
try {
  const setupStart = Date.now();
  const outcome = await scenario10(config, { seed: 42, scale: Number(values.scale) });
  if (!outcome.ok) throw new Error('Scenario 10 did not pass, so there is nothing valid to look up');
  const status = (await (await fetch(`${config.publicUrl}/api/public/results/status`)).json()) as { live: number[] };
  console.error(`setup: scenario 10 at scale ${values.scale} passed in ${((Date.now() - setupStart) / 1000).toFixed(0)} s; live revisions ${JSON.stringify(status.live)}`);

  const env = {
    ...process.env,
    PUBLIC_URL: config.publicUrl,
    EXAM_URL: config.examUrl,
    REGISTRATION_URL: config.registrationUrl,
    DEMO_PASSWORD: config.password,
    OPERATOR_TOKEN: config.operatorToken,
    QR_SECRET: config.qrSecret,
  };
  const rows: unknown[] = [];
  for (const users of levels) {
    const cpu0 = process.cpuUsage();
    const wall0 = Date.now();
    const { stdout } = await run(process.execPath, ['--import', 'tsx', 'tools/loadtest.ts', '--target', values.target!, '--users', String(users), '--seconds', String(seconds), '--sample', values.sample!], { env, maxBuffer: 10_000_000 }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));
    const wall = (Date.now() - wall0) / 1000;
    const cpu = process.cpuUsage(cpu0);
    const report = JSON.parse(stdout) as LoadReport;
    rows.push({
      users,
      requests: report.requests,
      perSecond: report.perSecond,
      p50: report.latencyMs.p50,
      p95: report.latencyMs.p95,
      p99: report.latencyMs.p99,
      max: report.latencyMs.max,
      statuses: report.statuses,
      errors: report.errors,
      serverCpuCores: Math.round(((cpu.user + cpu.system) / 1e6 / wall) * 100) / 100,
      serverRssMb: Math.round(process.memoryUsage().rss / 1e6),
    });
    console.error(`users=${users}: ${report.perSecond}/s p95=${report.latencyMs.p95} ms`);
  }
  console.log(JSON.stringify({ target: values.target, scale: Number(values.scale), secondsPerStep: seconds, node: process.version, steps: rows }, null, 2));
} finally {
  await platform.stop();
}
