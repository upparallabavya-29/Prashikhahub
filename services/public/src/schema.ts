import { bigint, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

export * from '../../../packages/shared/src/messaging-schema';

/**
 * What the QR check needs and nothing more. `currentVersion` and `invalidatedUpTo` only ever grow, so
 * events arriving late or twice cannot make an old card look valid again.
 */
export const cardStatus = pgTable('card_status', {
  applicantId: text('applicant_id').primaryKey(),
  currentVersion: integer('current_version').notNull().default(0),
  invalidatedUpTo: integer('invalidated_up_to').notNull().default(0),
  centre: text('centre'),
  shift: integer('shift'),
  maskedName: text('masked_name'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const revisions = pgTable('revisions', {
  revision: integer('revision').primaryKey(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  total: integer('total').notNull(),
  /** Rows received so far; the revision goes live only when this reaches `total`. */
  received: bigint('received', { mode: 'number' }).notNull().default(0),
});

export const resultRows = pgTable(
  'result_rows',
  {
    revision: integer('revision').notNull(),
    applicantId: text('applicant_id').notNull(),
    dateOfBirth: text('date_of_birth').notNull(),
    shift: integer('shift').notNull(),
    rawQuarters: integer('raw_quarters').notNull(),
    normalised: doublePrecision('normalised').notNull(),
    rank: integer('rank').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    releaseId: integer('release_id').notNull(),
    explanation: jsonb('explanation'),
  },
  (t) => [primaryKey({ columns: [t.revision, t.applicantId] }), index('result_rows_applicant_idx').on(t.applicantId)],
);
