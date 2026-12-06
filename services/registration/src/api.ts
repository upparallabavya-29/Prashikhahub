import { randomUUID, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole, roles, signToken, type Principal } from '../../../packages/shared/src/auth';
import { env, envInt } from '../../../packages/shared/src/config';
import { rateLimit } from '../../../packages/shared/src/ratelimit';
import { enqueue } from '../../../packages/shared/src/outbox';
import { and, eq } from 'drizzle-orm';
import { applicants } from './schema';
import type { Db } from '../../../packages/shared/src/db';
import { createApp, HttpError, type RawRequest } from '../../../packages/shared/src/http';
import type { Logger } from '../../../packages/shared/src/logger';
import { verifySignature } from '../../../packages/shared/src/signature';
import express from 'express';
import type { ObjectStore } from '../../../packages/shared/src/objectstore';
import { announceEligible, applicantSummary, grantWaiver, reannounceEligible, seedApplicants, setProducerVersion, updatePhoto } from './applicants';
import { gatewayReply } from './gateway-client';
import { adjudicate, applyObjectionNotice, fileObjection, myObjections, objectionSummary, processRefunds, reconcileObjections } from './objections';
import {
  applyNotice,
  createApplication,
  paymentEvidence,
  paymentStatus,
  reconcilePending,
  startPayment,
  type PaymentDeps,
} from './payments';

export interface RegistrationDeps extends PaymentDeps {
  /** Where candidate photos are kept. */
  store: ObjectStore;
  gatewaySecret: string;
  /** Allows the clock to be moved. Never enable on a public deployment without access control. */
  testControls: boolean;
}

const loginBody = z.object({ role: z.enum(roles), password: z.string().min(1) });
const seedBody = z.object({
  seed: z.number().int().min(0).max(1_000_000),
  from: z.number().int().min(0).default(0),
  count: z.number().int().min(1).max(100_000),
  districts: z.number().int().min(3).max(30).default(30),
});
// The board has 30 districts, D01 to D30.
const district = z.string().regex(/^D(0[1-9]|[12]\d|30)$/, 'Unknown district');
const applicationBody = z.object({
  fullName: z.string().min(1).max(100),
  dateOfBirth: z.iso.date(),
  preferences: z.tuple([district, district, district]).refine((p) => new Set(p).size === 3, 'The three district preferences must be different'),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
});
const advanceBody = z.object({ ms: z.number().int().min(0).max(366 * 24 * 60 * 60 * 1000) });
const objectionBody = z.object({ shift: z.number().int().min(1).max(3), question: z.number().int().min(1).max(150) });
const adjudicateBody = z.object({
  shift: z.number().int().min(1).max(3),
  question: z.number().int().min(1).max(150),
  outcome: z.enum(['upheld', 'rejected']),
  reason: z.string().min(1).max(500),
});
const reconcileBody =z.object({ olderThanMs: z.number().int().min(0).default(5 * 60_000) });

const sameText = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const candidateLoginBody = z.object({ applicantId: z.string().min(1).max(100), dateOfBirth: z.iso.date() });

export function registrationApp(db: Db, log: Logger, deps: RegistrationDeps) {
  return createApp(
    log,
    (app) => {
      const loginLimit = rateLimit({ max: envInt('LOGIN_RATE_LIMIT_PER_MINUTE', 600), windowMs: 60_000 });
      // A date of birth has few plausible values, so guessing one candidate's is also limited per applicant ID
      // (not only per address). The cost: someone can lock a candidate out for ten minutes.
      const perApplicantLimit = rateLimit({
        max: envInt('CANDIDATE_LOGIN_ATTEMPTS_PER_APPLICANT', 20),
        windowMs: 10 * 60_000,
        key: (req) => `applicant:${String((req.body as { applicantId?: unknown } | undefined)?.applicantId ?? '')}`,
      });
      const staffLoginLimit = rateLimit({ max: envInt('STAFF_LOGIN_RATE_LIMIT_PER_MINUTE', 60), windowMs: 60_000, key: (req) => `staff:${req.ip ?? 'unknown'}` });
      const applicationLimit = rateLimit({ max: envInt('APPLICATION_RATE_LIMIT_PER_MINUTE', 600), windowMs: 60_000, key: (req) => `apply:${req.ip ?? 'unknown'}` });
      // Demo staff logins: one account per role, password supplied by configuration.
      app.post('/api/auth/login', staffLoginLimit, async (req, res) => {
        const { role, password } = loginBody.parse(req.body);
        if (role === 'candidate' || !sameText(password, env('DEMO_PASSWORD'))) {
          throw new HttpError(401, 'Wrong role or password');
        }
        res.json({ token: await signToken({ subject: `demo-${role}`, role }) });
      });

      // A candidate signs in with the ID they were given and their date of birth. Wrong ID and wrong date answer alike.
      app.post('/api/auth/candidate', loginLimit, perApplicantLimit, async (req, res) => {
        const body = candidateLoginBody.parse(req.body);
        const [row] = await db
          .select({ id: applicants.applicantId })
          .from(applicants)
          .where(and(eq(applicants.applicantId, body.applicantId), eq(applicants.dateOfBirth, body.dateOfBirth)));
        if (!row) throw new HttpError(401, 'Wrong candidate ID or date of birth');
        res.json({ token: await signToken({ subject: row.id, role: 'candidate' }) });
      });

      // Applying gives the candidate a token that only works for their own record.
      app.post('/api/applications', applicationLimit, async (req, res) => {
        const applicantId = await createApplication(db, deps.clock, applicationBody.parse(req.body));
        res.status(201).json({ applicantId, token: await signToken({ subject: applicantId, role: 'candidate' }) });
      });
      app.post('/api/payments', requireRole('candidate'), async (_req, res) => {
        res.json(await startPayment(db, deps, (res.locals.principal as Principal).subject));
      });
      app.get('/api/payments/me', requireRole('candidate'), async (_req, res) => {
        res.json(await paymentStatus(db, (res.locals.principal as Principal).subject));
      });
      // A candidate replaces their photo; only their own card is made again.
      app.put('/api/photo', requireRole('candidate'), express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        res.json(await updatePhoto(db, deps.store, (res.locals.principal as Principal).subject, body));
      });
      // Called by the gateway: authenticated by signature, safe to repeat.
      app.post('/api/payments/callback', async (req, res) => {
        const raw = (req as unknown as RawRequest).rawBody;
        if (!raw || !verifySignature(raw, req.header('x-gateway-signature'), deps.gatewaySecret)) {
          throw new HttpError(401, 'Bad signature');
        }
        const notice = gatewayReply.parse(req.body);
        const outcome = notice.orderId.startsWith('OBJ-') ? await applyObjectionNotice(db, deps, notice, 'callback') : await applyNotice(db, deps.clock, notice, 'callback');
        if (outcome === 'unknown-order') return void res.status(404).json({ outcome });
        if (outcome === 'conflicting-transaction' || outcome === 'amount-mismatch') {
          log.error({ outcome, orderId: req.body.orderId }, 'gateway notice needs manual review');
        }
        res.json({ outcome });
      });

      // Objections to a question, each with its own fee; upheld ones are refunded once.
      app.post('/api/objections', requireRole('candidate'), async (req, res) => {
        const body = objectionBody.parse(req.body);
        res.status(201).json(await fileObjection(db, deps, (res.locals.principal as Principal).subject, body.shift, body.question));
      });
      app.get('/api/objections/me', requireRole('candidate'), async (_req, res) => {
        res.json({ objections: await myObjections(db, (res.locals.principal as Principal).subject) });
      });
      app.post('/api/admin/objections/adjudicate', requireRole('expert', 'controller'), async (req, res) => {
        res.json(await adjudicate(db, deps, adjudicateBody.parse(req.body)));
      });
      app.post('/api/admin/objections/refunds/process', requireRole('finance', 'controller'), async (_req, res) => {
        res.json(await processRefunds(db, deps));
      });
      app.get('/api/admin/objections/summary', requireRole('finance', 'controller', 'board'), async (_req, res) => {
        res.json(await objectionSummary(db));
      });

      app.get('/api/admin/payments/:applicantId', requireRole('finance', 'controller'), async (req, res) => {
        res.json(await paymentEvidence(db, z.string().parse(req.params.applicantId)));
      });
      app.post('/api/admin/payments/reconcile', requireRole('finance', 'controller'), async (req, res) => {
        const olderThanMs = reconcileBody.parse(req.body ?? {}).olderThanMs;
        res.json({ ...(await reconcilePending(db, deps, olderThanMs)), objections: await reconcileObjections(db, deps, olderThanMs) });
      });
      if (deps.testControls) {
        // Scenario 17: make this process announce like the previous release, or put an arbitrary message on the broker.
        app.post('/api/admin/test/producer-version', requireRole('controller'), async (req, res) => {
          const { version } = z.object({ version: z.union([z.literal(1), z.literal(2)]) }).parse(req.body);
          setProducerVersion(version);
          res.json({ version });
        });
        app.post('/api/admin/test/publish-raw', requireRole('controller'), async (req, res) => {
          const body = z.object({ type: z.string().min(1), version: z.number().int().positive(), payload: z.unknown() }).parse(req.body);
          const envelope = { id: randomUUID(), type: body.type, version: body.version, occurredAt: new Date().toISOString(), producer: 'registration', traceId: 'scenario-17', payload: body.payload };
          await enqueue(db, envelope);
          res.status(201).json({ id: envelope.id });
        });
        app.post('/api/admin/clock/advance', requireRole('controller'), async (req, res) => {
          await deps.clock.advance(advanceBody.parse(req.body).ms);
          res.json({ now: await deps.clock.now() });
        });
      }

      // The board waives the fee for an eligible applicant; recorded with who and why, and announced like a payment.
      app.post('/api/admin/applicants/:applicantId/waiver', requireRole('finance', 'controller'), async (req, res) => {
        const { reason } = z.object({ reason: z.string().min(1).max(500) }).parse(req.body);
        const result = await grantWaiver(db, z.string().parse(req.params.applicantId), (res.locals.principal as Principal).subject, reason);
        res.status(result.changed ? 201 : 200).json(result);
      });
      // After an upgrade: announce these applicants again in the current shape so every service learns the full profile.
      app.post('/api/admin/eligibility/reannounce', requireRole('controller'), async (req, res) => {
        const { applicantIds } = z.object({ applicantIds: z.array(z.string().min(1)).min(1).max(100_000) }).parse(req.body);
        res.json({ announced: await reannounceEligible(db, applicantIds) });
      });
      app.post('/api/admin/applicants/seed', requireRole('controller'), async (req, res) => {
        const body = seedBody.parse(req.body);
        res.json({ inserted: await seedApplicants(db, body.seed, body.from, body.count, body.districts) });
      });
      app.post('/api/admin/eligibility/announce', requireRole('controller'), async (_req, res) => {
        // Bounded per call so no request runs for minutes; callers repeat until 0.
        res.json({ announced: await announceEligible(db, 1000, 100) });
      });
      app.get('/api/admin/applicants/summary', requireRole('controller'), async (_req, res) => {
        res.json({ groups: await applicantSummary(db) });
      });
      app.get('/api/admin/applicants/:applicantId', requireRole('controller', 'helpdesk'), async (req, res) => {
        const [row] = await db.select().from(applicants).where(eq(applicants.applicantId, z.string().parse(req.params.applicantId)));
        if (!row) throw new HttpError(404, 'No such applicant');
        res.json({
          applicantId: row.applicantId,
          fullName: row.fullName,
          dateOfBirth: row.dateOfBirth,
          preferences: [row.preference1, row.preference2, row.preference3],
          needsGroundFloor: row.needsGroundFloor,
          needsScribe: row.needsScribe,
          feeStatus: row.feeStatus,
          photoVersion: row.photoVersion,
        });
      });
    },
    async () => void (await db.execute(sql`select 1`)),
  );
}
