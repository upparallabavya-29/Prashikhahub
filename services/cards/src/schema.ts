import { sql } from 'drizzle-orm';
import { bigserial, index, integer, pgTable, serial, text, timestamp, jsonb } from 'drizzle-orm/pg-core';

export * from '../../../packages/shared/src/messaging-schema';

/** This service's copy of what goes on a card, built from events. */
export const subjects = pgTable('subjects', {
  applicantId: text('applicant_id').primaryKey(),
  fullName: text('full_name'),
  dateOfBirth: text('date_of_birth'),
  photoVersion: integer('photo_version').notNull().default(1),
  photoKey: text('photo_key'),
  centre: text('centre'),
  shift: integer('shift'),
  seatNo: integer('seat_no'),
  seatRunSeq: integer('seat_run_seq'),
});

/**
 * One row per candidate. `desiredVersion` only ever increases: anything that changes what the card
 * says raises it, and the card is "current" only when `readyVersion` has caught up.
 */
export const admitCards = pgTable(
  'admit_cards',
  {
    ordinal: bigserial('ordinal', { mode: 'number' }).notNull().unique(),
    applicantId: text('applicant_id').primaryKey(),
    desiredVersion: integer('desired_version').notNull(),
    readyVersion: integer('ready_version'),
    inputHash: text('input_hash').notNull(),
    objectKey: text('object_key'),
    checksum: text('checksum'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('admit_cards_pending_idx').on(t.ordinal).where(sql`${t.readyVersion} is null`)],
);

/** Append-only history of cards made, replaced and invalidated. */
export const cardAudit = pgTable('card_audit', {
  id: serial('id').primaryKey(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  applicantId: text('applicant_id').notNull(),
  action: text('action', { enum: ['generated', 'replaced', 'invalidated', 'repaired'] }).notNull(),
  version: integer('version').notNull(),
  detail: jsonb('detail'),
});
