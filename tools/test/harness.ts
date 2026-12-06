/**
 * The real HTTP APIs and simulators on local ports, with in-process PostgreSQL,
 * broker, object store and clock. Nothing outside the test process is used.
 * A worker "kill" here is a thrown SimulatedCrash: the message is redelivered, as it
 * would be after a real kill, but the process is not actually killed.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { signToken } from '../../packages/shared/src/auth';
import { memoryCache } from '../../packages/shared/src/cache';
import { createClock, memoryClockStore } from '../../packages/shared/src/clock';
import { parsePayload } from '../../packages/shared/src/events';
import { crashPoint, memoryFlagStore, SimulatedCrash } from '../../packages/shared/src/flags';
import { createLogger } from '../../packages/shared/src/logger';
import { memoryObjectStore } from '../../packages/shared/src/objectstore';
import { relayOutbox } from '../../packages/shared/src/outbox';
import { createMemoryBroker, createTestDb } from '../../packages/shared/src/testing';
import { applyEligibility, runAllocation } from '../../services/exam/src/allocation-service';
import { examApp } from '../../services/exam/src/api';
import { cardsApp } from '../../services/cards/src/api';
import { applySubjects as applyCardSubjects, renderOne, renderRange } from '../../services/cards/src/cards-service';
import { evaluationApp } from '../../services/evaluation/src/api';
import { ingestBatch } from '../../services/evaluation/src/ingest';
import { scoreRange } from '../../services/evaluation/src/scoring-service';
import { applySubjects } from '../../services/evaluation/src/subjects';
import { publicApp } from '../../services/public/src/api';
import { applyCardEvent, applyResultsEvent } from '../../services/public/src/read-models';
import { registrationApp } from '../../services/registration/src/api';
import { httpGateway } from '../../services/registration/src/gateway-client';
import { notificationsApp } from '../../services/notifications/src/api';
import {
  applyRevisionEvent as applyNotificationRevision,
  applySeatChangeEvent,
  defaultConfig,
  dispatch,
  dispatchDepartments,
  releaseDue,
  sweepUnconfirmed,
  type NotifyDeps,
} from '../../services/notifications/src/service';
import { createDepartments } from '../../simulators/src/departments';
import { createPaymentGateway } from '../../simulators/src/payment-gateway';
import { createScanningHub } from '../../simulators/src/scanning-hub';
import { createMessagingVendor } from '../../simulators/src/vendors';

const migrations = (service: string) => fileURLToPath(new URL(`../../services/${service}/migrations`, import.meta.url));

async function listen(server: Server, port = 0) {
  server.listen(port, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The ports the web app's dev proxy and the Compose stack use, for `tools/dev-platform.ts`. Tests use free ports. */
const fixedPorts = { registration: 3001, exam: 3002, evaluation: 3003, cards: 3004, public: 3005, notifications: 3006, gateway: 4001, hub: 4002, sms: 4003, whatsapp: 4004, departments: 4005 } as const;

export async function startPlatform(options: { fixedPorts?: boolean } = {}) {
  const port = (name: keyof typeof fixedPorts) => (options.fixedPorts ? fixedPorts[name] : 0);
  process.env.AUTH_SECRET = 'test-only-secret-of-at-least-32-characters';
  process.env.DEMO_PASSWORD = 'test-password';
  const gatewaySecret = 'test-gateway-secret';
  const qrSecret = 'test-qr-secret';
  const log = createLogger('test');
  log.level = 'silent';

  const registration = await createTestDb(migrations('registration'));
  const exam = await createTestDb(migrations('exam'));
  const evaluation = await createTestDb(migrations('evaluation'));
  const cards = await createTestDb(migrations('cards'));
  const publicDb = await createTestDb(migrations('public'));
  const notify = await createTestDb(migrations('notifications'));
  const broker = createMemoryBroker();
  const clock = createClock(memoryClockStore());
  const store = memoryObjectStore();
  const flags = memoryFlagStore();
  const cache = memoryCache();
  const die = (): never => {
    throw new SimulatedCrash('worker killed');
  };
  const cardDeps = { store, qrSecret };

  await broker.consume('exam.eligibility', (e) => applyEligibility(exam.db, e));
  await broker.consume('exam.allocation', (e) => runAllocation(exam.db, parsePayload('allocation.requested', e).runId, log));
  await broker.consume('evaluation.subjects', (e) => applySubjects(evaluation.db, e));
  await broker.consume('evaluation.ingest', (e) =>
    ingestBatch(evaluation.db, store, parsePayload('scans.batch-uploaded', e).batchId, { beforeGroup: crashPoint(flags, 'ingest', die) }).then(() => undefined),
  );
  await broker.consume('evaluation.scoring', async (e) => {
    const p = parsePayload('scoring.requested', e);
    await scoreRange(evaluation.db, p.releaseId, p.fromOrdinal, p.toOrdinal, { beforeBatch: crashPoint(flags, 'scoring', die) });
  });
  await broker.consume('cards.subjects', (e) => applyCardSubjects(cards.db, e));
  await broker.consume('cards.render.bulk', async (e) => {
    const p = parsePayload('cards.render-bulk', e);
    // A paused lane waits; the urgent lane is a different queue and carries on.
    while (await flags.get('pause:cards.bulk')) await new Promise((resolve) => setTimeout(resolve, 20));
    await renderRange(cards.db, cardDeps, p.fromOrdinal, p.toOrdinal, { beforeCard: crashPoint(flags, 'cards', die) });
  });
  await broker.consume('cards.render.urgent', async (e) => {
    await renderOne(cards.db, cardDeps, parsePayload('cards.render-urgent', e).applicantId);
  });
  await broker.consume('public.cards', (e) => applyCardEvent(publicDb.db, e));
  await broker.consume('public.results', (e) => applyResultsEvent(publicDb.db, cache, e));
  await broker.consume('notifications.results', (e) => applyNotificationRevision(notify.db, e));
  await broker.consume('notifications.seats', (e) => applySeatChangeEvent(notify.db, e));

  let registrationUrl = '';
  let evaluationUrl = '';
  const simulator = createPaymentGateway({
    secret: gatewaySecret,
    callbackUrl: () => `${registrationUrl}/api/payments/callback`,
    operatorToken: 'test-operator',
  });
  const hub = createScanningHub({
    evaluationUrl: () => evaluationUrl,
    token: () => signToken({ subject: 'hub-test', role: 'hub' }),
    operatorToken: 'test-operator',
  });
  const vendorSecret = 'test-vendor-secret';
  const departmentMaster = 'test-department-master';
  let notificationsUrl = '';
  const sms = createMessagingVendor({ kind: 'sms', receiptUrl: () => `${notificationsUrl}/api/webhooks/sms/receipt`, secret: vendorSecret, operatorToken: 'test-operator', config: { receiptDelayMs: 100 } });
  const whatsapp = createMessagingVendor({ kind: 'whatsapp', receiptUrl: () => `${notificationsUrl}/api/webhooks/whatsapp/receipt`, secret: vendorSecret, operatorToken: 'test-operator', config: { receiptDelayMs: 600 } });
  const departmentSim = createDepartments({ master: departmentMaster, operatorToken: 'test-operator', slowMs: 300 });
  const gatewayServer = createServer(simulator.app);
  const hubServer = createServer(hub.app);
  const smsServer = createServer(sms.app);
  const whatsappServer = createServer(whatsapp.app);
  const departmentsServer = createServer(departmentSim.app);
  const gatewayUrl = await listen(gatewayServer, port('gateway'));
  const hubUrl = await listen(hubServer, port('hub'));
  const smsUrl = await listen(smsServer, port('sms'));
  const whatsappUrl = await listen(whatsappServer, port('whatsapp'));
  const departmentsUrl = await listen(departmentsServer, port('departments'));
  const deps = {
    clock,
    gateway: httpGateway(gatewayUrl, 300),
    gatewaySecret,
    testControls: true,
    store,
  };
  const registrationServer = createServer(registrationApp(registration.db, log, deps));
  const examServer = createServer(examApp(exam.db, log));
  const evaluationServer = createServer(evaluationApp(evaluation.db, log, { clock, store, flags, testControls: true }));
  const cardsServer = createServer(cardsApp(cards.db, log, { store, flags, testControls: true }));
  const publicServer = createServer(publicApp(publicDb.db, log, { clock, cache, qrSecret, rateLimitPerMinute: 1_000_000, testControls: true }));
  const notificationsServer = createServer(notificationsApp(notify.db, log, { flags, receiptSecret: vendorSecret, testControls: true }));
  notificationsUrl = await listen(notificationsServer, port('notifications'));
  registrationUrl = await listen(registrationServer, port('registration'));
  const examUrl = await listen(examServer, port('exam'));
  evaluationUrl = await listen(evaluationServer, port('evaluation'));
  const cardsUrl = await listen(cardsServer, port('cards'));
  const publicUrl = await listen(publicServer, port('public'));

  // Outboxes are relayed continuously; queues are consumed independently by their own loops.
  let running = true;
  const pump = (async () => {
    while (running) {
      await relayOutbox(registration.db, broker);
      await relayOutbox(exam.db, broker);
      await relayOutbox(evaluation.db, broker);
      await relayOutbox(cards.db, broker);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();

  // The notification worker: independent loops, as in production, with short waits so tests finish quickly.
  const notifyDeps: NotifyDeps = {
    clock,
    flags,
    vendorUrls: { sms: smsUrl, whatsapp: whatsappUrl },
    receiptSecret: vendorSecret,
    departmentMaster,
    config: {
      ...defaultConfig,
      receiptTimeoutMs: { sms: 9_000, whatsapp: 12_000 },
      leaseMs: 1_500,
      backoffBaseMs: 200,
      deptBackoffBaseMs: 200,
      deptBackoffMaxMs: 1_000,
    },
    afterVendorAccept: crashPoint(flags, 'notify-accepted', die),
  };
  const notifyLoops = (['release', 'sms', 'whatsapp', 'departments'] as const).map(async (name) => {
    while (running) {
      let moved = 0;
      try {
        if (name === 'release') moved = (await releaseDue(notify.db, notifyDeps)) + (await sweepUnconfirmed(notify.db, notifyDeps));
        else if (name === 'departments') moved = await dispatchDepartments(notify.db, notifyDeps);
        else moved = await dispatch(notify.db, notifyDeps, name);
      } catch {
        // A simulated crash or a database closing at shutdown: the next pass picks the work up again.
      }
      if (moved === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });

  const servers = [registrationServer, examServer, evaluationServer, cardsServer, publicServer, notificationsServer, gatewayServer, hubServer, smsServer, whatsappServer, departmentsServer];
  return {
    registration: registration.db,
    exam: exam.db,
    evaluation: evaluation.db,
    cards: cards.db,
    publicDb: publicDb.db,
    notifyDb: notify.db,
    store,
    flags,
    cache,
    deps,
    gatewaySecret,
    qrSecret,
    broker,
    config: {
      registrationUrl,
      examUrl,
      evaluationUrl,
      cardsUrl,
      publicUrl,
      gatewayUrl,
      hubUrl,
      notificationsUrl,
      smsUrl,
      whatsappUrl,
      departmentsUrl,
      operatorToken: 'test-operator',
      password: 'test-password',
      qrSecret,
      timeoutMs: 40_000,
      log: () => {},
    },
    /** Takes the Evaluation API off the network, as if the scoring services had been stopped. */
    async stopEvaluation() {
      evaluationServer.closeAllConnections();
      await new Promise<void>((resolve) => evaluationServer.close(() => resolve()));
    },
    async stop() {
      running = false;
      await pump;
      await Promise.all(notifyLoops);
      simulator.reset();
      hub.reset();
      sms.reset();
      whatsapp.reset();
      departmentSim.reset();
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
      await registration.close();
      await exam.close();
      await evaluation.close();
      await cards.close();
      await publicDb.close();
      await notify.close();
    },
  };
}
