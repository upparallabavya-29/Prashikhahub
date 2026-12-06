import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole, type Principal } from '../../../packages/shared/src/auth';
import type { Cache } from '../../../packages/shared/src/cache';
import type { Clock } from '../../../packages/shared/src/clock';
import type { Db } from '../../../packages/shared/src/db';
import { createApp } from '../../../packages/shared/src/http';
import type { Logger } from '../../../packages/shared/src/logger';
import { rateLimit } from '../../../packages/shared/src/ratelimit';
import { candidateCardState, liveRevisions, lookupResult, meritPage, publicationStatus, readModelCounts, verifyCard } from './read-models';

export interface PublicDeps {
  clock: Clock;
  cache: Cache;
  qrSecret: string;
  /** Requests allowed per client address per minute on the public lookups. */
  rateLimitPerMinute: number;
  /** Lets a scenario delete the result read model, to prove it can be rebuilt from the Evaluation service's history. */
  testControls?: boolean;
}

const lookupQuery = z.object({ applicantId: z.string().min(1).max(100), dob: z.iso.date() });

export function publicApp(db: Db, log: Logger, deps: PublicDeps) {
  return createApp(
    log,
    (app) => {
      const limit = rateLimit({ max: deps.rateLimitPerMinute, windowMs: 60_000 });

      // Anyone may check a card from its QR code. Only validity, shift, centre and initials are shown.
      app.get('/api/public/cards/verify', limit, async (req, res) => {
        const token = z.string().min(10).max(300).parse(req.query.token);
        res.json(await verifyCard(db, deps.qrSecret, token));
      });

      // A candidate looks up their own result with their ID and date of birth.
      app.get('/api/public/results', limit, async (req, res) => {
        const q = lookupQuery.parse(req.query);
        const result = await lookupResult(db, deps, q.applicantId, q.dob);
        if (!result.found) {
          // Same answer for "no such candidate" and "wrong date of birth".
          return void res.status(result.published ? 404 : 200).json(
            result.published ? { error: 'No result found for these details' } : { published: false, message: 'Results have not been published yet.' },
          );
        }
        res.json(result);
      });
      app.get('/api/public/results/status', async (_req, res) => {
        const status = await publicationStatus(db, deps.clock);
        res.json({ now: status.now, live: status.revisions.filter((r) => r.live).map((r) => r.revision) });
      });

      // Signed-in candidate: is my card ready (from the read model, so it works even if Cards is down).
      app.get('/api/public/cards/me', requireRole('candidate'), async (_req, res) => {
        res.json(await candidateCardState(db, (res.locals.principal as Principal).subject));
      });

      // Departments: the merit list of a live revision, paged. Signed in and rate limited per token.
      const deptLimit = rateLimit({ max: deps.rateLimitPerMinute, windowMs: 60_000, key: (_req, res) => (res.locals.principal as Principal | undefined)?.subject ?? '' });
      app.get('/api/department/merit', requireRole('department'), deptLimit, async (req, res) => {
        const q = z.object({ revision: z.coerce.number().int().positive(), after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(1000).default(500) }).parse(req.query);
        const page = await meritPage(db, deps.clock, q.revision, q.after, q.limit);
        if (!page) return void res.status(404).json({ error: 'That revision is not published' });
        res.json(page);
      });

      if (deps.testControls) {
        // Scenario 18: the merit list and result lookups are deleted. Nothing is kept; the Evaluation service
        // re-announces its revisions and this read model is rebuilt from those events alone.
        app.post('/api/admin/publication/wipe', requireRole('controller'), async (_req, res) => {
          await db.transaction(async (tx) => {
            await tx.execute(sql`delete from result_rows`);
            await tx.execute(sql`delete from revisions`);
          });
          res.json({ wiped: true, counts: await readModelCounts(db) });
        });
      }

      // Staff views of the read models.
      app.get('/api/admin/publication', requireRole('controller', 'board', 'helpdesk'), async (_req, res) => {
        res.json({ ...(await publicationStatus(db, deps.clock)), liveCount: (await liveRevisions(db, deps.clock)).length, counts: await readModelCounts(db) });
      });
    },
    async () => void (await db.execute(sql`select 1`)),
  );
}
