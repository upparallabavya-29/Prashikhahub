import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole, type Principal } from '../../../packages/shared/src/auth';
import type { Db } from '../../../packages/shared/src/db';
import type { FlagStore } from '../../../packages/shared/src/flags';
import { createApp } from '../../../packages/shared/src/http';
import type { Logger } from '../../../packages/shared/src/logger';
import type { ObjectStore } from '../../../packages/shared/src/objectstore';
import { cardEvidence, cardProgress, cardStatus, downloadCard, reconcileCards, startGeneration, verifyCards } from './cards-service';

export interface CardsApiDeps {
  store: ObjectStore;
  flags: FlagStore;
  testControls: boolean;
}

const generateBody = z.object({ expectedCandidates: z.number().int().nonnegative().optional() });
const chaosBody = z.object({ name: z.string().min(1).max(60), after: z.number().int().min(0).max(10_000_000) });

export function cardsApp(db: Db, log: Logger, deps: CardsApiDeps) {
  return createApp(
    log,
    (app) => {
      // Candidates: only their own card.
      app.get('/api/cards/me', requireRole('candidate'), async (_req, res) => {
        res.json(await cardStatus(db, (res.locals.principal as Principal).subject));
      });
      app.get('/api/cards/me/download', requireRole('candidate'), async (_req, res) => {
        const applicantId = (res.locals.principal as Principal).subject;
        const card = await downloadCard(db, deps.store, applicantId);
        if (!card) {
          // Not an error: tell the candidate where they are in the queue.
          return void res.status(202).json(await cardStatus(db, applicantId));
        }
        res.setHeader('content-type', 'application/pdf');
        res.setHeader('content-disposition', `attachment; filename="admit-card-${applicantId}.pdf"`);
        res.setHeader('x-card-version', String(card.version));
        res.send(Buffer.from(card.bytes));
      });

      // Staff.
      app.post('/api/admin/cards/generate', requireRole('controller'), async (req, res) => {
        res.status(202).json(await startGeneration(db, generateBody.parse(req.body ?? {}).expectedCandidates));
      });
      app.get('/api/admin/cards/progress', requireRole('controller', 'board', 'helpdesk'), async (_req, res) => {
        res.json(await cardProgress(db));
      });
      app.get('/api/admin/cards/verify', requireRole('controller'), async (_req, res) => {
        res.json(await verifyCards(db, deps.store));
      });
      // Repairs lost or damaged card files and requeues stalled work; `repair: false` only reports.
      app.post('/api/admin/cards/reconcile', requireRole('controller'), async (req, res) => {
        const { repair } = z.object({ repair: z.boolean().default(true) }).parse(req.body ?? {});
        res.json(await reconcileCards(db, deps.store, { repair }));
      });
      app.get('/api/admin/cards/:applicantId', requireRole('controller', 'helpdesk'), async (req, res) => {
        res.json(await cardEvidence(db, z.string().parse(req.params.applicantId)));
      });
      // Operators may pause the bulk lane (back-pressure); the urgent lane keeps running.
      app.post('/api/admin/cards/lanes/bulk', requireRole('controller'), async (req, res) => {
        const { paused } = z.object({ paused: z.boolean() }).parse(req.body);
        if (paused) await deps.flags.set('pause:cards.bulk', '1');
        else await deps.flags.clear('pause:cards.bulk');
        res.json({ lane: 'bulk', paused });
      });
      if (deps.testControls) {
        app.post('/api/admin/chaos', requireRole('controller'), async (req, res) => {
          const body = chaosBody.parse(req.body);
          await deps.flags.set(`crash:${body.name}`, String(body.after));
          res.json({ armed: body.name, after: body.after });
        });
        // Still armed means the fault has not fired yet.
        app.get('/api/admin/chaos/:name', requireRole('controller'), async (req, res) => {
          res.json({ armed: (await deps.flags.get(`crash:${z.string().parse(req.params.name)}`)) ?? null });
        });
      }
    },
    async () => void (await db.execute(sql`select 1`)),
  );
}
