import { sql } from 'drizzle-orm';
import { bigint, bigserial, index, integer, jsonb, pgTable, serial, smallint, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export * from '../../../packages/shared/src/messaging-schema';

/** Result revisions this service has heard about; nothing is sent before `publishAt`. */
export const revisionsSeen = pgTable('revisions_seen', {
  revision: integer('revision').primaryKey(),
  publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
  reason: text('reason').notNull(),
  /** How many candidates the revision has, and how many of them have arrived here so far. */
  total: integer('total').notNull(),
  received: integer('received').notNull().default(0),
  /** How many of the revision's candidates have a changed result (those the announcement explains). */
  changed: integer('changed').notNull().default(0),
  releasedAt: timestamp('released_at', { withTimezone: true }),
});

/**
 * One notification per candidate per revision. `held` until the announced minute, so that no one
 * hears a result before it is public.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    applicantId: text('applicant_id').notNull(),
    /** What the notification is about: a result revision number, or for a seat change the number of the allocation run that moved the candidate. */
    revision: integer('revision').notNull(),
    kind: text('kind', { enum: ['result', 'seat'] }).notNull().default('result'),
    /** For a seat change: where the candidate was and where they are now. */
    detail: jsonb('detail'),
    status: text('status', { enum: ['held', 'active'] }).notNull().default('held'),
    /** Corrections go before the first announcement. */
    priority: smallint('priority').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('notifications_candidate_kind_revision_uq').on(t.applicantId, t.kind, t.revision),
    index('notifications_held_idx').on(t.revision, t.id).where(sql`${t.status} = 'held'`),
  ],
);

export type Channel = 'sms' | 'whatsapp';

/**
 * One row per notification per channel (so a channel can never carry the same notification twice).
 * `sent` only means the vendor accepted it; `delivered` needs the vendor's receipt.
 */
export const deliveries = pgTable(
  'deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    notificationId: bigint('notification_id', { mode: 'number' }).notNull(),
    applicantId: text('applicant_id').notNull(),
    channel: text('channel', { enum: ['sms', 'whatsapp'] }).notNull(),
    status: text('status', { enum: ['queued', 'sending', 'sent', 'delivered', 'unconfirmed', 'failed'] }).notNull().default('queued'),
    priority: smallint('priority').notNull().default(1),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    providerId: text('provider_id'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    receiptAt: timestamp('receipt_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('deliveries_notification_channel_uq').on(t.notificationId, t.channel),
    index('deliveries_due_idx').on(t.channel, t.priority, t.id).where(sql`${t.status} in ('queued', 'sending')`),
    index('deliveries_provider_idx').on(t.providerId),
    index('deliveries_sent_idx').on(t.channel, t.sentAt).where(sql`${t.status} = 'sent'`),
  ],
);

/** The ~40 departments that are told about each revision, each with its own address and signing secret. */
export const departments = pgTable('departments', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  active: integer('active').notNull().default(1),
});

/** One signed notice per department per revision; retried with backoff, then parked as `dead` for a person. */
export const departmentDeliveries = pgTable(
  'department_deliveries',
  {
    id: serial('id').primaryKey(),
    departmentId: text('department_id').notNull(),
    revision: integer('revision').notNull(),
    status: text('status', { enum: ['held', 'queued', 'sending', 'delivered', 'dead'] }).notNull().default('held'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    lastError: text('last_error'),
  },
  (t) => [uniqueIndex('department_deliveries_uq').on(t.departmentId, t.revision), index('department_deliveries_due_idx').on(t.status, t.nextAttemptAt)],
);

export const notificationAudit = pgTable('notification_audit', {
  id: serial('id').primaryKey(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  level: text('level', { enum: ['info', 'alert'] }).notNull(),
  action: text('action').notNull(),
  detail: jsonb('detail'),
});
