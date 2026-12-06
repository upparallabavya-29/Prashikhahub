/**
 * The whole platform in ONE process, on the ports the web app expects, for trying the web interface without
 * containers. Same wiring as the tests: real HTTP servers and real SQL (in-process PostgreSQL), with an
 * in-memory broker, object store, clock and cache. Nothing is kept after it stops.
 *
 *   npx tsx tools/dev-platform.ts          then, in another terminal:  npm run dev -w @parikshahub/web
 */
import { allocateAndVerify, capacityFor, createCapacity, loadApplicants } from './lib/allocation-flow';
import { connectPlatform } from './lib/platform';
import { startPlatform } from './test/harness';

const platform = await startPlatform({ fixedPorts: true });
const config = { ...platform.config, log: (line: string) => console.log(line) };
const api = await connectPlatform(config);
const count = Number(process.env.DEMO_APPLICANTS ?? 300);
await api.notifications('controller', 'POST', '/api/admin/departments/seed', { count: 40, baseUrl: config.departmentsUrl });
const expected = await loadApplicants(api, config, 1, count);
const version = await createCapacity(api, capacityFor(expected, 1));
const { verification } = await allocateAndVerify(api, version, expected);
console.log(`demo data ready: ${verification.seated} applicants seated. Staff password: ${config.password}. Press Ctrl+C to stop.`);
process.on('SIGINT', () => void platform.stop().then(() => process.exit(0)));
setInterval(() => undefined, 1 << 30);
