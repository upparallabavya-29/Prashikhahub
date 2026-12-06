import { fileURLToPath } from 'node:url';
import { connectRabbit } from '../../../packages/shared/src/broker-rabbit';
import { createClock, redisClockStore } from '../../../packages/shared/src/clock';
import { env, envInt } from '../../../packages/shared/src/config';
import { connectDb, migrateDb } from '../../../packages/shared/src/db';
import { createLogger } from '../../../packages/shared/src/logger';
import { s3ObjectStore } from '../../../packages/shared/src/objectstore';
import { startOutboxRelay } from '../../../packages/shared/src/outbox';
import { registrationApp } from './api';
import { httpGateway } from './gateway-client';
import { reconcilePending } from './payments';

const log = createLogger('registration');
const mode = process.argv[2] ?? 'api';

if (mode === 'migrate') {
  await migrateDb(env('DATABASE_URL'), fileURLToPath(new URL('../migrations', import.meta.url)));
  log.info('migrations applied');
} else if (mode === 'api') {
  const { db } = connectDb(env('DATABASE_URL'));
  const broker = await connectRabbit(env('RABBITMQ_URL'), log);
  startOutboxRelay(db, broker, log);
  const deps = {
    clock: createClock(redisClockStore(env('REDIS_URL'))),
    gateway: httpGateway(env('GATEWAY_URL'), envInt('GATEWAY_TIMEOUT_MS', 3000)),
    gatewaySecret: env('GATEWAY_SECRET'),
    testControls: process.env.TEST_CONTROLS === '1',
    store: await s3ObjectStore({
      endpoint: env('S3_ENDPOINT'),
      accessKey: env('S3_ACCESS_KEY'),
      secretKey: env('S3_SECRET_KEY'),
      bucket: env('S3_BUCKET', 'parikshahub'),
    }),
  };
  // Catches payments whose callback never arrives.
  setInterval(() => {
    reconcilePending(db, deps, 5 * 60_000).catch((error) => log.error({ error }, 'reconciliation failed'));
  }, envInt('RECONCILE_INTERVAL_MS', 30_000)).unref();
  const port = envInt('PORT', 3001);
  registrationApp(db, log, deps).listen(port, () => log.info({ port }, 'registration api listening'));
} else {
  throw new Error(`Unknown mode ${mode}`);
}
