import { fileURLToPath } from 'node:url';
import { connectRabbit } from '../../../packages/shared/src/broker-rabbit';
import { env, envInt } from '../../../packages/shared/src/config';
import { connectDb, migrateDb } from '../../../packages/shared/src/db';
import { parsePayload } from '../../../packages/shared/src/events';
import { crashPoint, redisFlagStore } from '../../../packages/shared/src/flags';
import { createLogger } from '../../../packages/shared/src/logger';
import { s3ObjectStore } from '../../../packages/shared/src/objectstore';
import { startOutboxRelay } from '../../../packages/shared/src/outbox';
import { cardsApp } from './api';
import { applySubjects, renderOne, renderRange } from './cards-service';

const mode = process.argv[2] ?? 'api';
const log = createLogger(`cards-${mode}`);

if (mode === 'migrate') {
  await migrateDb(env('DATABASE_URL'), fileURLToPath(new URL('../migrations', import.meta.url)));
  log.info('migrations applied');
} else {
  const { db } = connectDb(env('DATABASE_URL'));
  const broker = await connectRabbit(env('RABBITMQ_URL'), log);
  const flags = redisFlagStore(env('REDIS_URL'));
  const store = await s3ObjectStore({
    endpoint: env('S3_ENDPOINT'),
    accessKey: env('S3_ACCESS_KEY'),
    secretKey: env('S3_SECRET_KEY'),
    bucket: env('S3_BUCKET', 'parikshahub'),
  });
  startOutboxRelay(db, broker, log);
  const deps = { store, qrSecret: env('QR_SECRET') };
  if (mode === 'api') {
    await broker.consume('cards.subjects', (event) => applySubjects(db, event));
    const port = envInt('PORT', 3004);
    cardsApp(db, log, { store, flags, testControls: env('TEST_CONTROLS', '0') === '1' }).listen(port, () =>
      log.info({ port }, 'cards api listening'),
    );
  } else if (mode === 'worker-render') {
    // Two lanes with separate consumers: a replacement card never waits behind the bulk run.
    const crash = crashPoint(flags, 'cards');
    await broker.consume('cards.render.bulk', async (event) => {
      const p = parsePayload('cards.render-bulk', event);
      while (await flags.get('pause:cards.bulk')) await new Promise((resolve) => setTimeout(resolve, 500));
      await renderRange(db, deps, p.fromOrdinal, p.toOrdinal, { beforeCard: crash });
    });
    await broker.consume('cards.render.urgent', async (event) => {
      await renderOne(db, deps, parsePayload('cards.render-urgent', event).applicantId);
    });
    log.info('card render worker ready');
  } else {
    throw new Error(`Unknown mode ${mode}`);
  }
}
