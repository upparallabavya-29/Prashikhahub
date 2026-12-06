import { fileURLToPath } from 'node:url';
import { connectRabbit } from '../../../packages/shared/src/broker-rabbit';
import { createClock, redisClockStore } from '../../../packages/shared/src/clock';
import { env, envInt } from '../../../packages/shared/src/config';
import { connectDb, migrateDb } from '../../../packages/shared/src/db';
import { crashPoint, redisFlagStore } from '../../../packages/shared/src/flags';
import { parsePayload } from '../../../packages/shared/src/events';
import { createLogger } from '../../../packages/shared/src/logger';
import { s3ObjectStore } from '../../../packages/shared/src/objectstore';
import { startOutboxRelay } from '../../../packages/shared/src/outbox';
import { evaluationApp } from './api';
import { ingestBatch } from './ingest';
import { emitRevision, scoreRange, unfinishedRevisions } from './scoring-service';
import { applySubjects } from './subjects';

const mode = process.argv[2] ?? 'api';
const log = createLogger(`evaluation-${mode}`);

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
  if (mode === 'api') {
    await broker.consume('evaluation.subjects', (event) => applySubjects(db, event));
    const clock = createClock(redisClockStore(env('REDIS_URL')));
    // Finishes announcing any revision whose announcement was interrupted.
    setInterval(() => {
      unfinishedRevisions(db)
        .then(async (revisions) => {
          for (const revision of revisions) await emitRevision(db, revision);
        })
        .catch((error) => log.error({ error }, 'revision sweep failed'));
    }, 10_000).unref();
    const port = envInt('PORT', 3003);
    evaluationApp(db, log, { clock, store, flags, testControls: env('TEST_CONTROLS', '0') === '1' }).listen(port, () =>
      log.info({ port }, 'evaluation api listening'),
    );
  } else if (mode === 'worker-ingest') {
    const crash = crashPoint(flags, 'ingest');
    await broker.consume('evaluation.ingest', (event) =>
      ingestBatch(db, store, parsePayload('scans.batch-uploaded', event).batchId, { beforeGroup: crash }).then(() => undefined),
    );
    log.info('ingestion worker ready');
  } else if (mode === 'worker-scoring') {
    const crash = crashPoint(flags, 'scoring');
    await broker.consume('evaluation.scoring', async (event) => {
      const p = parsePayload('scoring.requested', event);
      await scoreRange(db, p.releaseId, p.fromOrdinal, p.toOrdinal, { beforeBatch: crash });
    });
    log.info('scoring worker ready');
  } else {
    throw new Error(`Unknown mode ${mode}`);
  }
}
