import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { requireRole, type Principal } from '../../../packages/shared/src/auth';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { createApp, HttpError } from '../../../packages/shared/src/http';
import type { Logger } from '../../../packages/shared/src/logger';
import {
  activeRun,
  createCapacityVersion,
  eligibleCount,
  getRun,
  isEligible,
  requestAllocation,
  verifyRun,
} from './allocation-service';
import { attendanceOf, attendanceSummary, recordAttendance } from './attendance-service';
import { cancelCentre, emitCancellation, listCancellations } from './cancellation-service';
import { generateCapacity, stateProfile } from './domain/capacity';

const capacityBody = z.object({
  label: z.string().min(1).max(100),
  generate: z.object({
    seed: z.number().int().min(0),
    centres: z.number().int().min(1).max(450).default(stateProfile.centres),
    districts: z.number().int().min(3).max(30).default(stateProfile.districts),
    minSeats: z.number().int().min(0).default(stateProfile.minSeats),
    maxSeats: z.number().int().min(1).max(1200).default(stateProfile.maxSeats),
    basis: z.enum(['per-shift', 'centre-total']).default('per-shift'),
  }),
});
const allocationBody = z.object({
  capacityVersionId: z.number().int().positive(),
  shiftPolicy: z.enum(['balanced', 'in-order']).default('balanced'),
  /** Refuse to start until this service has received that many applicants. */
  expectedApplicants: z.number().int().nonnegative().optional(),
});

const attendanceBody = z.object({
  centre: z.string().min(1).max(100),
  marks: z
    .array(z.object({ applicantId: z.string().min(1).max(100), status: z.enum(['present', 'absent']), markedAt: z.iso.datetime() }))
    .min(1)
    .max(5000),
});

export function examApp(db: Db, log: Logger) {
  return createApp(
    log,
    (app) => {
      app.get('/api/admin/eligibility/count', requireRole('controller'), async (_req, res) => {
        res.json({ count: await eligibleCount(db) });
      });
      app.get('/api/admin/eligibility/:applicantId', requireRole('controller'), async (req, res) => {
        res.json({ eligible: await isEligible(db, z.string().parse(req.params.applicantId)) });
      });
      app.post('/api/admin/capacity', requireRole('controller'), async (req, res) => {
        const body = capacityBody.parse(req.body);
        // The reading of the brief's seat figure is recorded with the version, so a run can always say which one it used.
        const id = await createCapacityVersion(db, `${body.label} [capacity basis: ${body.generate.basis}]`, generateCapacity(body.generate));
        res.status(201).json({ capacityVersionId: id, basis: body.generate.basis });
      });
      app.post('/api/admin/allocations', requireRole('controller'), async (req, res) => {
        const body = allocationBody.parse(req.body);
        if (body.expectedApplicants !== undefined) {
          const received = await eligibleCount(db);
          if (received !== body.expectedApplicants) {
            throw new HttpError(409, `Received ${received} of ${body.expectedApplicants} applicants`);
          }
        }
        const runId = await requestAllocation(db, body.capacityVersionId, body.shiftPolicy);
        res.status(202).json({ runId });
      });
      app.get('/api/admin/allocations/active', requireRole('controller'), async (_req, res) => {
        res.json({ run: (await activeRun(db)) ?? null });
      });
      app.get('/api/admin/allocations/:id', requireRole('controller'), async (req, res) => {
        const run = await getRun(db, z.uuid().parse(req.params.id));
        if (!run) throw new HttpError(404, 'No such run');
        res.json(run);
      });
      // Seats of the run in force, paged by applicant ID. Used by scenarios and the helpdesk.
      app.get('/api/admin/seats', requireRole('controller', 'helpdesk'), async (req, res) => {
        const after = z.string().default('').parse(req.query.after);
        const limit = z.coerce.number().int().min(1).max(5000).default(1000).parse(req.query.limit);
        const rows = await queryRows<{ applicant_id: string; centre: string; shift: number; seat_no: number }>(
          db,
          sql`select a.applicant_id, a.centre, a.shift, a.seat_no from seat_assignments a
              join active_allocation x on x.run_id = a.run_id
              where a.applicant_id > ${after} order by a.applicant_id limit ${limit}`,
        );
        res.json({
          seats: rows.map((r) => ({ applicantId: r.applicant_id, centre: r.centre, shift: r.shift, seatNo: r.seat_no })),
          next: rows.length === limit ? rows[rows.length - 1]!.applicant_id : null,
        });
      });
      // A centre cancels: only its candidates move. Announced to cards, evaluation and notifications by events.
      app.post('/api/admin/centres/:centre/cancel', requireRole('controller'), async (req, res) => {
        const body = z.object({ reason: z.string().min(1).max(500) }).parse(req.body);
        const actor = (res.locals.principal as Principal).subject;
        const result = await cancelCentre(db, actor, z.string().min(1).max(100).parse(req.params.centre), body.reason);
        // The outbox relay carries the announcement; a crash here is finished by the worker's sweep.
        await emitCancellation(db, result.runId).catch((error) => log.error({ error }, 'cancellation announcement will be finished by the sweeper'));
        res.status(201).json(result);
      });
      app.get('/api/admin/cancellations', requireRole('controller', 'helpdesk'), async (_req, res) => {
        res.json({ cancellations: await listCancellations(db) });
      });
      // Attendance from a centre, delivered when the centre could reach us: hours late, out of order, repeated.
      app.post('/api/centre/attendance', requireRole('hub', 'controller'), async (req, res) => {
        const body = attendanceBody.parse(req.body);
        res.json(await recordAttendance(db, body.centre, body.marks));
      });
      app.get('/api/admin/attendance/summary', requireRole('controller', 'helpdesk'), async (_req, res) => {
        res.json(await attendanceSummary(db));
      });
      app.get('/api/admin/attendance/:applicantId', requireRole('controller', 'helpdesk'), async (req, res) => {
        res.json(await attendanceOf(db, z.string().min(1).parse(req.params.applicantId)));
      });
      app.get('/api/admin/allocations/:id/verify', requireRole('controller'), async (req, res) => {
        const report = await verifyRun(db, z.uuid().parse(req.params.id));
        if (!report) throw new HttpError(404, 'No such run');
        res.json(report);
      });
    },
    async () => void (await db.execute(sql`select 1`)),
  );
}
