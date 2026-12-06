import { fileURLToPath } from 'node:url';
import { connectRabbit } from '../../../packages/shared/src/broker-rabbit';
import { env, envInt } from '../../../packages/shared/src/config';
import { connectDb, migrateDb } from '../../../packages/shared/src/db';
import { parsePayload } from '../../../packages/shared/src/events';
import { createLogger } from '../../../packages/shared/src/logger';
import { startOutboxRelay } from '../../../packages/shared/src/outbox';
import { applyEligibility, emitSeats, runAllocation, unfinishedSeatRuns } from './allocation-service';
import { examApp } from './api';
import { emitCancellation, unfinishedCancellations } from './cancellation-service';

const mode = process.argv[2] ?? 'api';
const log = createLogger(`exam-${mode}`);

if (mode === 'migrate') {
  await migrateDb(env('DATABASE_URL'), fileURLToPath(new URL('../migrations', import.meta.url)));
  log.info('migrations applied');
} else {
  const { db } = connectDb(env('DATABASE_URL'));
  const broker = await connectRabbit(env('RABBITMQ_URL'), log);
  startOutboxRelay(db, broker, log);
  if (mode === 'api') {
    await broker.consume('exam.eligibility', (event) => applyEligibility(db, event));
    const port = envInt('PORT', 3002);
    examApp(db, log).listen(port, () => log.info({ port }, 'exam api listening'));
  } else if (mode === 'worker-allocation') {
    await broker.consume('exam.allocation', (event) =>
      runAllocation(db, parsePayload('allocation.requested', event).runId, log),
    );
    // Finishes announcing seats if a worker died part-way through.
    setInterval(() => {
      unfinishedSeatRuns(db)
        .then(async (runs) => {
          for (const runId of runs) await emitSeats(db, runId);
        })
        .catch((error) => log.error({ error }, 'seat announcement sweep failed'));
    }, 10_000).unref();
    // The same for the news of a cancelled centre.
    setInterval(() => {
      unfinishedCancellations(db)
        .then(async (runs) => {
          for (const runId of runs) await emitCancellation(db, runId);
        })
        .catch((error) => log.error({ error }, 'cancellation announcement sweep failed'));
    }, 10_000).unref();
    log.info('allocation worker ready');
  } else {
    throw new Error(`Unknown mode ${mode}`);
  }
}
