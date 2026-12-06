import { fileURLToPath } from 'node:url';
import { connectRabbit } from '../../../packages/shared/src/broker-rabbit';
import { redisCache } from '../../../packages/shared/src/cache';
import { createClock, redisClockStore } from '../../../packages/shared/src/clock';
import { env, envInt } from '../../../packages/shared/src/config';
import { connectDb, migrateDb } from '../../../packages/shared/src/db';
import { createLogger } from '../../../packages/shared/src/logger';
import { startOutboxRelay } from '../../../packages/shared/src/outbox';
import { publicApp } from './api';
import { applyCardEvent, applyResultsEvent } from './read-models';

const mode = process.argv[2] ?? 'api';
const log = createLogger(`public-${mode}`);

if (mode === 'migrate') {
  await migrateDb(env('DATABASE_URL'), fileURLToPath(new URL('../migrations', import.meta.url)));
  log.info('migrations applied');
} else if (mode === 'api') {
  const { db } = connectDb(env('DATABASE_URL'));
  const cache = redisCache(env('REDIS_URL'));
  const clock = createClock(redisClockStore(env('REDIS_URL')));
  // The read models are fed by events; the API keeps serving from them if every other service is down.
  const broker = await connectRabbit(env('RABBITMQ_URL'), log);
  startOutboxRelay(db, broker, log);
  await broker.consume('public.cards', (event) => applyCardEvent(db, event));
  await broker.consume('public.results', (event) => applyResultsEvent(db, cache, event));
  const port = envInt('PORT', 3005);
  publicApp(db, log, {
    clock,
    cache,
    qrSecret: env('QR_SECRET'),
    rateLimitPerMinute: envInt('PUBLIC_RATE_LIMIT_PER_MINUTE', 120),
    testControls: env('TEST_CONTROLS', '0') === '1',
  }).listen(port, () => log.info({ port }, 'public api listening'));
} else {
  throw new Error(`Unknown mode ${mode}`);
}
