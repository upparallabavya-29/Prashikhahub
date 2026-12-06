import { desc, eq, inArray, sql } from 'drizzle-orm';
import express from 'express';
import { z } from 'zod';
import { requireRole, type Principal } from '../../../packages/shared/src/auth';
import type { Clock } from '../../../packages/shared/src/clock';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import type { FlagStore } from '../../../packages/shared/src/flags';
import { createApp, HttpError } from '../../../packages/shared/src/http';
import type { Logger } from '../../../packages/shared/src/logger';
import type { ObjectStore } from '../../../packages/shared/src/objectstore';
import { batchStatus, completeBatch, openBatch, receivePart, rejectSheet, resolveSheet, reviewQueue } from './ingest';
import { addKey, createRelease, getRelease } from './keys';
import { normaliseRelease, reannounceRevision, releaseProgress, scheduleRevision, traceMarks } from './scoring-service';
import { answerKeys, auditLog, keyReleases, releaseStats, resultRevisions, scores, sheets } from './schema';

export interface EvaluationDeps {
  clock: Clock;
  store: ObjectStore;
  flags: FlagStore;
  /** Lets a scenario ask a worker to die at a chosen point. */
  testControls: boolean;
}

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const manifestBody = z.object({
  batchId: z.string().min(1).max(100),
  sheets: z
    .array(
      z.object({
        sheetId: z.string().min(1).max(100),
        imageSha256: sha,
        imageBytes: z.number().int().positive(),
        omrSha256: sha,
        omrBytes: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(5000),
});
const keyBody = z.object({ shift: z.number().int().min(1).max(3), answers: z.array(z.string()), reason: z.string().min(1).max(500) });
const releaseBody = z.object({
  label: z.string().min(1).max(100),
  reason: z.string().min(1).max(500),
  keys: z.object({ 1: z.number().int(), 2: z.number().int(), 3: z.number().int() }),
  /** Only given when the way marks are normalised was itself corrected; the same keys may then be released again. */
  normalisationVersion: z.string().regex(/^norm-[A-Za-z0-9.]{1,20}$/).optional(),
});
const publishBody = z.object({ publishAt: z.iso.datetime(), reason: z.string().min(1).max(500) });
const resolveBody = z.object({ answers: z.string() });
const chaosBody = z.object({ name: z.string().min(1).max(60), after: z.number().int().min(0).max(1_000_000) });

const who = (res: express.Response) => (res.locals.principal as Principal).subject;
const idParam = (value: unknown) => z.coerce.number().int().positive().parse(value);

export function evaluationApp(db: Db, log: Logger, deps: EvaluationDeps) {
  return createApp(
    log,
    (app) => {
      // ---- scanning hubs ----
      app.post('/api/hub/batches', requireRole('hub'), async (req, res) => {
        const body = manifestBody.parse(req.body);
        res.status(201).json(await openBatch(db, who(res), body.batchId, body.sheets));
      });
      app.get('/api/hub/batches/:batchId', requireRole('hub', 'controller'), async (req, res) => {
        res.json(await batchStatus(db, z.string().parse(req.params.batchId)));
      });
      app.put(
        '/api/hub/batches/:batchId/sheets/:sheetId/:part',
        requireRole('hub'),
        express.raw({ type: '*/*', limit: '16mb' }),
        async (req, res) => {
          const part = z.enum(['image', 'omr']).parse(req.params.part);
          const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          res.json(await receivePart(db, deps.store, z.string().parse(req.params.batchId), z.string().parse(req.params.sheetId), part, body));
        },
      );
      app.post('/api/hub/batches/:batchId/complete', requireRole('hub'), async (req, res) => {
        res.status(202).json(await completeBatch(db, z.string().parse(req.params.batchId)));
      });

      // ---- answer keys and releases ----
      app.post('/api/admin/keys', requireRole('expert', 'controller'), async (req, res) => {
        const body = keyBody.parse(req.body);
        res.status(201).json(await addKey(db, who(res), body.shift, body.answers, body.reason));
      });
      app.get('/api/admin/keys', requireRole('expert', 'controller', 'board', 'helpdesk'), async (_req, res) => {
        res.json({
          keys: await db
            .select({ id: answerKeys.id, shift: answerKeys.shift, version: answerKeys.version, reason: answerKeys.reason, createdBy: answerKeys.createdBy, createdAt: answerKeys.createdAt })
            .from(answerKeys)
            .orderBy(answerKeys.shift, answerKeys.version),
        });
      });
      app.get('/api/admin/keys/:id', requireRole('expert', 'controller'), async (req, res) => {
        const [key] = await db.select().from(answerKeys).where(eq(answerKeys.id, idParam(req.params.id)));
        if (!key) throw new HttpError(404, 'No such key');
        res.json(key);
      });
      app.post('/api/admin/releases', requireRole('expert', 'controller'), async (req, res) => {
        res.status(201).json(await createRelease(db, who(res), releaseBody.parse(req.body)));
      });
      app.get('/api/admin/releases', requireRole('expert', 'controller', 'board'), async (_req, res) => {
        const releases = await db.select().from(keyReleases).orderBy(desc(keyReleases.id));
        res.json({ releases });
      });
      app.get('/api/admin/releases/:id', requireRole('expert', 'controller', 'board'), async (req, res) => {
        const id = idParam(req.params.id);
        const [release, progress, stats] = await Promise.all([
          getRelease(db, id),
          releaseProgress(db, id),
          db.select().from(releaseStats).where(eq(releaseStats.releaseId, id)),
        ]);
        res.json({ release, progress, stats });
      });
      app.post('/api/admin/releases/:id/normalise', requireRole('expert', 'controller'), async (req, res) => {
        // A scenario can make one shift's statistics wrong, to be found and corrected later.
        const fault = deps.testControls ? Number((await deps.flags.get('fault:normalise-shift')) || 0) : 0;
        res.json(await normaliseRelease(db, who(res), idParam(req.params.id), fault >= 1 && fault <= 3 ? fault : undefined));
      });
      app.post('/api/admin/releases/:id/publish', requireRole('board', 'controller'), async (req, res) => {
        const body = publishBody.parse(req.body);
        res.status(201).json(
          await scheduleRevision(db, deps.clock, who(res), { releaseId: idParam(req.params.id), publishAt: new Date(body.publishAt), reason: body.reason }),
        );
      });
      app.get('/api/admin/revisions', requireRole('board', 'controller', 'helpdesk'), async (_req, res) => {
        res.json({ revisions: await db.select().from(resultRevisions).orderBy(desc(resultRevisions.revision)) });
      });

      // Sends a published revision to the read models again, from stored history: how a lost merit list is rebuilt.
      app.post('/api/admin/revisions/:revision/reannounce', requireRole('board', 'controller'), async (req, res) => {
        res.json(await reannounceRevision(db, who(res), idParam(req.params.revision)));
      });

      // ---- review queue ----
      app.get('/api/review/sheets', requireRole('expert', 'controller'), async (req, res) => {
        const status = z.enum(['unreadable', 'corrupt', 'flagged', 'rejected']).default('unreadable').parse(req.query.status);
        res.json({ sheets: await reviewQueue(db, status) });
      });
      app.post('/api/review/sheets/:sheetId/resolve', requireRole('expert'), async (req, res) => {
        res.json(await resolveSheet(db, who(res), z.string().parse(req.params.sheetId), resolveBody.parse(req.body).answers));
      });

      app.post('/api/review/sheets/:sheetId/reject', requireRole('expert'), async (req, res) => {
        const body = z.object({ reason: z.string().min(1).max(500) }).parse(req.body);
        res.json(await rejectSheet(db, who(res), z.string().parse(req.params.sheetId), body.reason));
      });

      // ---- monitoring ----
      app.get('/api/admin/overview', requireRole('controller', 'board', 'expert', 'helpdesk', 'hub'), async (_req, res) => {
        const [sheetRows, batchRows, counts] = await Promise.all([
          queryRows<{ status: string; n: number }>(db, sql`select status, count(*)::int as n from sheets group by status`),
          queryRows<{ status: string; n: number }>(db, sql`select status, count(*)::int as n from scan_batches group by status`),
          queryRows<{ subjects: number; seated: number; profiled: number; scores: number; releases: number; revisions: number }>(
            db,
            sql`select (select count(*)::int from subjects) as subjects, (select count(*)::int from subjects where shift is not null) as seated,
                       (select count(*)::int from subjects where full_name is not null and date_of_birth is not null) as profiled,
                       (select count(*)::int from scores) as scores, (select count(*)::int from key_releases) as releases,
                       (select count(*)::int from result_revisions) as revisions`,
          ),
        ]);
        res.json({
          sheets: Object.fromEntries(sheetRows.map((r) => [r.status, r.n])),
          batches: Object.fromEntries(batchRows.map((r) => [r.status, r.n])),
          ...counts[0],
        });
      });
      // Lets a scenario prove that no sheet was lost: every ID must be on record exactly once.
      app.post('/api/admin/sheets/check', requireRole('controller'), async (req, res) => {
        const ids = z.object({ sheetIds: z.array(z.string()).min(1).max(5000) }).parse(req.body).sheetIds;
        const rows = await db.select({ sheetId: sheets.sheetId, status: sheets.status }).from(sheets).where(inArray(sheets.sheetId, ids));
        const counts = await db
          .select({ sheetId: scores.sheetId, n: sql<number>`count(*)::int` })
          .from(scores)
          .where(inArray(scores.sheetId, ids))
          .groupBy(scores.sheetId);
        const found = new Set(rows.map((r) => r.sheetId));
        res.json({
          requested: ids.length,
          found: rows.length,
          missing: ids.filter((id) => !found.has(id)),
          byStatus: Object.fromEntries(
            [...new Set(rows.map((r) => r.status))].map((status) => [status, rows.filter((r) => r.status === status).length]),
          ),
          maxScoresPerSheet: Math.max(0, ...counts.map((c) => c.n)),
        });
      });
      app.get('/api/admin/audit', requireRole('controller', 'board'), async (req, res) => {
        const level = z.enum(['info', 'alert']).optional().parse(req.query.level);
        const query = db.select().from(auditLog).orderBy(desc(auditLog.id)).limit(200);
        res.json({ entries: level ? await query.where(eq(auditLog.level, level)) : await query });
      });
      app.get('/api/admin/merit', requireRole('board', 'controller'), async (req, res) => {
        const releaseId = idParam(req.query.releaseId);
        const limit = z.coerce.number().int().min(1).max(1000).default(100).parse(req.query.limit);
        res.json({
          rows: await queryRows(
            db,
            sql`select r.rank, r.applicant_id, s.full_name, r.shift, r.raw_quarters / 4.0 as raw_marks, r.normalised_centi / 100.0 as normalised, r.wrong
                from release_results r left join subjects s on s.applicant_id = r.applicant_id
                where r.release_id = ${releaseId} order by r.rank limit ${limit}`,
          ),
        });
      });
      app.get('/api/admin/marks/:applicantId', requireRole('controller', 'helpdesk'), async (req, res) => {
        res.json(await traceMarks(db, z.string().parse(req.params.applicantId)));
      });

      if (deps.testControls) {
        app.post('/api/admin/test/normalisation-fault', requireRole('controller'), async (req, res) => {
          const { shift } = z.object({ shift: z.number().int().min(1).max(3).nullable() }).parse(req.body);
          await deps.flags.set('fault:normalise-shift', shift === null ? '' : String(shift));
          res.json({ shift });
        });
        app.post('/api/admin/chaos', requireRole('controller'), async (req, res) => {
          const body = chaosBody.parse(req.body);
          await deps.flags.set(`crash:${body.name}`, String(body.after));
          res.json({ armed: body.name, after: body.after });
        });
        app.get('/api/admin/chaos/:name', requireRole('controller'), async (req, res) => {
          res.json({ armed: (await deps.flags.get(`crash:${z.string().parse(req.params.name)}`)) ?? null });
        });
      }
    },
    async () => void (await db.execute(sql`select 1`)),
  );
}
