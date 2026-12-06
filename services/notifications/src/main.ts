import { fileURLToPath } from 'node:url';
import { connectRabbit } from '../../../packages/shared/src/broker-rabbit';
import { createClock, redisClockStore } from '../../../packages/shared/src/clock';
import { env, envInt } from '../../../packages/shared/src/config';
import { connectDb, migrateDb } from '../../../packages/shared/src/db';
import { crashPoint, redisFlagStore } from '../../../packages/shared/src/flags';
import { createLogger } from '../../../packages/shared/src/logger';
import { notificationsApp } from './api';
import { defaultConfig, dispatch, dispatchDepartments, applyRevisionEvent, applySeatChangeEvent, releaseDue, sweepUnconfirmed, type NotifyDeps } from './service';

const mode = process.argv[2] ?? 'api';
const log = createLogger(`notifications-${mode}`);

if (mode === 'migrate') {
  await migrateDb(env('DATABASE_URL'), fileURLToPath(new URL('../migrations', import.meta.url)));
  log.info('migrations applied');
} else {
  const { db } = connectDb(env('DATABASE_URL'));
  const flags = redisFlagStore(env('REDIS_URL'));
  if (mode === 'api') {
    const broker = await connectRabbit(env('RABBITMQ_URL'), log);
    await broker.consume('notifications.results', (event) => applyRevisionEvent(db, event));
    await broker.consume('notifications.seats', (event) => applySeatChangeEvent(db, event));
    const port = envInt('PORT', 3006);
    notificationsApp(db, log, {
      flags,
      receiptSecret: env('VENDOR_SECRET'),
      testControls: env('TEST_CONTROLS', '0') === '1',
    }).listen(port, () => log.info({ port }, 'notifications api listening'));
  } else if (mode === 'worker-notify') {
    const crash = crashPoint(flags, 'notify-accepted');
    const deps: NotifyDeps = {
      clock: createClock(redisClockStore(env('REDIS_URL'))),
      flags,
      vendorUrls: { sms: env('SMS_URL'), whatsapp: env('WHATSAPP_URL') },
      receiptSecret: env('VENDOR_SECRET'),
      departmentMaster: env('DEPARTMENT_SECRET_MASTER'),
      config: {
        ...defaultConfig,
        ratePerSecond: { sms: envInt('SMS_RATE_PER_SECOND', defaultConfig.ratePerSecond.sms), whatsapp: envInt('WHATSAPP_RATE_PER_SECOND', defaultConfig.ratePerSecond.whatsapp) },
        receiptTimeoutMs: { sms: envInt('SMS_RECEIPT_TIMEOUT_MS', defaultConfig.receiptTimeoutMs.sms), whatsapp: envInt('WHATSAPP_RECEIPT_TIMEOUT_MS', defaultConfig.receiptTimeoutMs.whatsapp) },
      },
      afterVendorAccept: crash,
    };
    // Independent loops, so a slow channel never holds up another.
    const loop = (name: string, work: () => Promise<number>) =>
      void (async () => {
        for (;;) {
          let moved = 0;
          try {
            moved = await work();
          } catch (error) {
            log.error({ error, loop: name }, 'loop failed; will retry');
          }
          if (moved === 0) await new Promise((resolve) => setTimeout(resolve, 500));
        }
      })();
    loop('release', async () => (await releaseDue(db, deps)) + (await sweepUnconfirmed(db, deps)));
    loop('sms', () => dispatch(db, deps, 'sms'));
    loop('whatsapp', () => dispatch(db, deps, 'whatsapp'));
    loop('departments', () => dispatchDepartments(db, deps));
    log.info('notification worker ready');
  } else {
    throw new Error(`Unknown mode ${mode}`);
  }
}
