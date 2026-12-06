import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole, type Principal } from '../../../packages/shared/src/auth';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import type { FlagStore } from '../../../packages/shared/src/flags';
import { createApp, HttpError, type RawRequest } from '../../../packages/shared/src/http';
import type { Logger } from '../../../packages/shared/src/logger';
import { verifySignature } from '../../../packages/shared/src/signature';
import type { Channel } from './schema';
import { candidateNotifications, departmentStatus, recordReceipt, redeliverDepartment, seedDepartments, summary } from './service';

export interface NotificationsApiDeps {
  flags: FlagStore;
  /** Checks the signature on vendor receipts. */
  receiptSecret: string;
  testControls: boolean;
}

const channelParam = z.enum(['sms', 'whatsapp']);
const receiptBody = z.object({ messageId: z.string(), idempotencyKey: z.string(), status: z.enum(['delivered', 'failed']), at: z.string().optional() });
const chaosBody = z.object({ name: z.string().min(1).max(60), after: z.number().int().min(0).max(10_000_000) });

export function notificationsApp(db: Db, log: Logger, deps: NotificationsApiDeps) {
  return createApp(
    log,
    (app) => {
      // Vendors report what happened to a message. Authenticated by signature; repeats and late arrivals are fine.
      app.post('/api/webhooks/:channel/receipt', async (req, res) => {
        const channel = channelParam.parse(req.params.channel) as Channel;
        const raw = (req as unknown as RawRequest).rawBody;
        if (!raw || !verifySignature(raw, req.header('x-vendor-signature'), deps.receiptSecret)) throw new HttpError(401, 'Bad signature');
        const body = receiptBody.parse(req.body);
        res.json({ outcome: await recordReceipt(db, channel, body) });
      });

      // A candidate sees what was sent to them.
      app.get('/api/notifications/me', requireRole('candidate'), async (_req, res) => {
        res.json({ notifications: await candidateNotifications(db, (res.locals.principal as Principal).subject) });
      });

      // Staff.
      app.get('/api/admin/notifications/summary', requireRole('controller', 'board', 'helpdesk'), async (_req, res) => {
        res.json(await summary(db));
      });
      app.get('/api/admin/notifications/candidate/:applicantId', requireRole('controller', 'helpdesk'), async (req, res) => {
        res.json({ notifications: await candidateNotifications(db, z.string().parse(req.params.applicantId)) });
      });
      // Back-pressure by hand: stop one channel without losing anything queued.
      app.post('/api/admin/notifications/lanes/:channel', requireRole('controller'), async (req, res) => {
        const channel = channelParam.parse(req.params.channel);
        const { paused } = z.object({ paused: z.boolean() }).parse(req.body);
        if (paused) await deps.flags.set(`pause:notify.${channel}`, '1');
        else await deps.flags.clear(`pause:notify.${channel}`);
        res.json({ channel, paused });
      });
      app.get('/api/admin/departments', requireRole('controller', 'board', 'helpdesk', 'department'), async (_req, res) => {
        res.json({ departments: await departmentStatus(db) });
      });
      app.post('/api/admin/departments/seed', requireRole('controller'), async (req, res) => {
        const body = z.object({ count: z.number().int().min(1).max(100).default(40), baseUrl: z.url() }).parse(req.body);
        res.json({ departments: await seedDepartments(db, body.count, body.baseUrl.replace(/\/$/, '')) });
      });
      app.post('/api/admin/departments/:id/redeliver', requireRole('controller'), async (req, res) => {
        res.json({ requeued: await redeliverDepartment(db, z.string().parse(req.params.id), z.number().int().optional().parse(req.body?.revision)) });
      });
      app.get('/api/admin/notifications/audit', requireRole('controller', 'board'), async (_req, res) => {
        res.json({ entries: await queryRows(db, sql`select id, at, level, action, detail from notification_audit order by id desc limit 200`) });
      });

      if (deps.testControls) {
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
