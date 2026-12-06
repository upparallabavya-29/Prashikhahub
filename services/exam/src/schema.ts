import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export * from '../../../packages/shared/src/messaging-schema';

/** This service's own copy of eligible applicants, built from events. */
export const eligibleApplicants = pgTable('eligible_applicants', {
  applicantId: text('applicant_id').primaryKey(),
  appliedAt: bigint('applied_at', { mode: 'number' }).notNull(),
  preference1: text('preference_1').notNull(),
  preference2: text('preference_2').notNull(),
  preference3: text('preference_3').notNull(),
  needsGroundFloor: boolean('needs_ground_floor').notNull(),
  needsScribe: boolean('needs_scribe').notNull(),
});

export const capacityVersions = pgTable('capacity_versions', {
  id: serial('id').primaryKey(),
  label: text('label').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const centreCapacity = pgTable(
  'centre_capacity',
  {
    versionId: integer('version_id').notNull().references(() => capacityVersions.id),
    centre: text('centre').notNull(),
    district: text('district').notNull(),
    shift: integer('shift').notNull(),
    seatsB: integer('seats_b').notNull(),
    seatsG: integer('seats_g').notNull(),
    seatsS: integer('seats_s').notNull(),
    seatsU: integer('seats_u').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.versionId, t.centre, t.shift] }),
    check('centre_capacity_shift', sql`${t.shift} between 1 and 3`),
    check('centre_capacity_seats', sql`least(${t.seatsB}, ${t.seatsG}, ${t.seatsS}, ${t.seatsU}) >= 0`),
  ],
);

export const allocationRuns = pgTable('allocation_runs', {
  id: uuid('id').primaryKey(),
  seq: serial('seq').notNull(),
  capacityVersionId: integer('capacity_version_id').notNull().references(() => capacityVersions.id),
  shiftPolicy: text('shift_policy', { enum: ['balanced', 'in-order'] }).notNull(),
  status: text('status', { enum: ['requested', 'active', 'superseded', 'blocked'] }).notNull(),
  algorithmVersion: text('algorithm_version').notNull(),
  inputHash: text('input_hash'),
  outputHash: text('output_hash'),
  applicantCount: integer('applicant_count'),
  report: jsonb('report'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

export const seatAssignments = pgTable(
  'seat_assignments',
  {
    runId: uuid('run_id').notNull().references(() => allocationRuns.id),
    applicantId: text('applicant_id').notNull().references(() => eligibleApplicants.applicantId),
    centre: text('centre').notNull(),
    shift: integer('shift').notNull(),
    seatType: text('seat_type', { enum: ['B', 'G', 'S', 'U'] }).notNull(),
    seatNo: integer('seat_no').notNull(),
    preferenceRank: integer('preference_rank').notNull(),
    refused: boolean('refused').notNull(),
  },
  (t) => [
    // One seat per applicant, and one applicant per seat, within a run.
    primaryKey({ columns: [t.runId, t.applicantId] }),
    uniqueIndex('seat_assignments_seat_idx').on(t.runId, t.centre, t.shift, t.seatNo),
  ],
);

/** How far the seats of an active run have been announced to other services. */
export const seatPublications = pgTable('seat_publications', {
  runId: uuid('run_id').primaryKey().references(() => allocationRuns.id),
  cursor: text('cursor'),
  done: boolean('done').notNull().default(false),
});

/** The single pointer that says which run is in force. */
export const activeAllocation = pgTable(
  'active_allocation',
  {
    id: integer('id').primaryKey(),
    runId: uuid('run_id').notNull().references(() => allocationRuns.id),
  },
  (t) => [check('active_allocation_singleton', sql`${t.id} = 1`)],
);

/**
 * A centre taken out of service. One row per centre (a second cancellation is refused). `runId` is the run that
 * moved its candidates; `cursor` and `done` record how much of the news has been announced, so a crash resumes.
 */
export const centreCancellations = pgTable('centre_cancellations', {
  runId: uuid('run_id').primaryKey().references(() => allocationRuns.id),
  previousRunId: uuid('previous_run_id').notNull().references(() => allocationRuns.id),
  centre: text('centre').notNull().unique(),
  reason: text('reason').notNull(),
  requestedBy: text('requested_by').notNull(),
  moved: integer('moved').notNull(),
  cursor: text('cursor'),
  done: boolean('done').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Every attendance mark a centre has ever reported, kept as it arrived. A mark is identified by who, when the invigilator
 * made it and what it said, so a mark delivered twice (a centre retrying after being offline) is stored once.
 */
export const attendanceMarks = pgTable(
  'attendance_marks',
  {
    applicantId: text('applicant_id').notNull(),
    centre: text('centre').notNull(),
    status: text('status', { enum: ['present', 'absent'] }).notNull(),
    /** When the invigilator made the mark, by the centre's own clock. Arrival order means nothing. */
    markedAt: timestamp('marked_at', { withTimezone: true }).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.applicantId, t.markedAt, t.status] })],
);

/** What is currently believed about each candidate: the mark made last (and, at the same instant, "present" over "absent"). */
export const attendanceState = pgTable('attendance_state', {
  applicantId: text('applicant_id').primaryKey(),
  status: text('status', { enum: ['present', 'absent'] }).notNull(),
  markedAt: timestamp('marked_at', { withTimezone: true }).notNull(),
});
