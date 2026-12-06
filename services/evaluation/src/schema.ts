import {
  bigint,
  bigserial,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';

export * from '../../../packages/shared/src/messaging-schema';

/** This service's copy of what it needs to know about each candidate, built from events. */
export const subjects = pgTable('subjects', {
  applicantId: text('applicant_id').primaryKey(),
  fullName: text('full_name'),
  dateOfBirth: text('date_of_birth'),
  shift: integer('shift'),
  centre: text('centre'),
  seatRunSeq: integer('seat_run_seq'),
});

/** What the Exam service has told this service about each candidate's attendance. Only the newest mark is kept. */
export const attendance = pgTable('attendance', {
  applicantId: text('applicant_id').primaryKey(),
  status: text('status', { enum: ['present', 'absent'] }).notNull(),
  markedAt: timestamp('marked_at', { withTimezone: true }).notNull(),
});

/** One question paper's answer key. Never edited: a revision is a new version. */
export const answerKeys = pgTable(
  'answer_keys',
  {
    id: serial('id').primaryKey(),
    shift: integer('shift').notNull(),
    version: integer('version').notNull(),
    answers: jsonb('answers').$type<string[]>().notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('answer_keys_shift_version').on(t.shift, t.version)],
);

/**
 * A key release names exactly one key version for each of the three shifts, so a
 * revised key can never reach two shifts and miss the third.
 */
export const keyReleases = pgTable('key_releases', {
  id: serial('id').primaryKey(),
  label: text('label').notNull(),
  reason: text('reason').notNull(),
  normalisationVersion: text('normalisation_version').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const keyReleaseItems = pgTable(
  'key_release_items',
  {
    releaseId: integer('release_id').notNull().references(() => keyReleases.id),
    shift: integer('shift').notNull(),
    answerKeyId: integer('answer_key_id').notNull().references(() => answerKeys.id),
  },
  (t) => [primaryKey({ columns: [t.releaseId, t.shift] })],
);

export const scanBatches = pgTable('scan_batches', {
  batchId: text('batch_id').primaryKey(),
  hubId: text('hub_id').notNull(),
  manifest: jsonb('manifest').$type<ManifestSheet[]>().notNull(),
  sheetCount: integer('sheet_count').notNull(),
  status: text('status', { enum: ['open', 'uploaded', 'ingested'] }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  ingestedAt: timestamp('ingested_at', { withTimezone: true }),
});

export interface ManifestSheet {
  sheetId: string;
  imageSha256: string;
  imageBytes: number;
  omrSha256: string;
  omrBytes: number;
}

/** A part (image or reading) that arrived and passed its checksum. */
export const scanParts = pgTable(
  'scan_parts',
  {
    batchId: text('batch_id').notNull().references(() => scanBatches.batchId),
    sheetId: text('sheet_id').notNull(),
    part: text('part', { enum: ['image', 'omr'] }).notNull(),
    sha256: text('sha256').notNull(),
    bytes: integer('bytes').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.sheetId, t.part] })],
);

export const sheetStatuses = ['ingested', 'resolved', 'unreadable', 'corrupt', 'flagged', 'rejected'] as const;

export const sheets = pgTable(
  'sheets',
  {
    ordinal: bigserial('ordinal', { mode: 'number' }).notNull().unique(),
    sheetId: text('sheet_id').primaryKey(),
    applicantId: text('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    batchId: text('batch_id').notNull(),
    imageKey: text('image_key').notNull(),
    imageSha256: text('image_sha256').notNull(),
    answers: text('answers'),
    status: text('status', { enum: sheetStatuses }).notNull(),
    note: text('note'),
    resolvedBy: text('resolved_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('sheets_applicant_idx').on(t.applicantId), index('sheets_status_idx').on(t.status)],
);

/** What happened to each sheet of each batch; makes ingestion repeatable and auditable. */
export const scanOutcomes = pgTable(
  'scan_outcomes',
  {
    batchId: text('batch_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    outcome: text('outcome', { enum: ['new', 'duplicate', 'replaced', 'conflict', 'corrupt', 'unreadable', 'flagged'] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.batchId, t.sheetId] })],
);

/** Every score ever computed. Never edited or removed: rescoring adds rows under a new key. */
export const scores = pgTable(
  'scores',
  {
    sheetId: text('sheet_id').notNull(),
    answerKeyId: integer('answer_key_id').notNull().references(() => answerKeys.id),
    applicantId: text('applicant_id').notNull(),
    shift: integer('shift').notNull(),
    quarters: integer('quarters').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    dropped: integer('dropped').notNull(),
    scoredAt: timestamp('scored_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sheetId, t.answerKeyId] }), index('scores_key_idx').on(t.answerKeyId)],
);

export const releaseStats = pgTable(
  'release_stats',
  {
    releaseId: integer('release_id').notNull().references(() => keyReleases.id),
    /** 0 is the overall figure across all shifts. */
    shift: integer('shift').notNull(),
    n: integer('n').notNull(),
    sumQ: bigint('sum_q', { mode: 'number' }).notNull(),
    sumSqQ: bigint('sum_sq_q', { mode: 'number' }).notNull(),
    mean: doublePrecision('mean').notNull(),
    sd: doublePrecision('sd').notNull(),
  },
  (t) => [primaryKey({ columns: [t.releaseId, t.shift] })],
);

export const releaseResults = pgTable(
  'release_results',
  {
    releaseId: integer('release_id').notNull().references(() => keyReleases.id),
    applicantId: text('applicant_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    shift: integer('shift').notNull(),
    answerKeyId: integer('answer_key_id').notNull().references(() => answerKeys.id),
    normalisationVersion: text('normalisation_version').notNull(),
    rawQuarters: integer('raw_quarters').notNull(),
    normalisedCenti: integer('normalised_centi').notNull(),
    rank: integer('rank'),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
  },
  (t) => [primaryKey({ columns: [t.releaseId, t.applicantId] }), index('release_results_rank_idx').on(t.releaseId, t.rank)],
);

export const resultRevisions = pgTable('result_revisions', {
  revision: serial('revision').primaryKey(),
  releaseId: integer('release_id').notNull().references(() => keyReleases.id),
  reason: text('reason').notNull(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  /** Last applicant announced to the read model; announcing resumes from here. */
  emitCursor: text('emit_cursor'),
  emitDone: boolean('emit_done').notNull().default(false),
});

export const revisionExplanations = pgTable(
  'revision_explanations',
  {
    revision: integer('revision').notNull().references(() => resultRevisions.revision),
    applicantId: text('applicant_id').notNull(),
    explanation: jsonb('explanation').notNull(),
  },
  (t) => [primaryKey({ columns: [t.revision, t.applicantId] })],
);

export const auditLog = pgTable('audit_log', {
  id: serial('id').primaryKey(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  level: text('level', { enum: ['info', 'alert'] }).notNull(),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  detail: jsonb('detail'),
});
