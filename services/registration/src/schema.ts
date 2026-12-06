import { sql } from 'drizzle-orm';
import { bigint, boolean, check, date, index, integer, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export * from '../../../packages/shared/src/messaging-schema';

export const applicants = pgTable(
  'applicants',
  {
    applicantId: text('applicant_id').primaryKey(),
    fullName: text('full_name').notNull(),
    dateOfBirth: date('date_of_birth').notNull(),
    appliedAt: bigint('applied_at', { mode: 'number' }).notNull(),
    preference1: text('preference_1').notNull(),
    preference2: text('preference_2').notNull(),
    preference3: text('preference_3').notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull(),
    needsScribe: boolean('needs_scribe').notNull(),
    feeStatus: text('fee_status', { enum: ['unpaid', 'paid', 'waived'] }).notNull(),
    eligibilityAnnounced: boolean('eligibility_announced').notNull().default(false),
    /** Starts at 1 (the photo supplied with the application); each update adds one. */
    photoVersion: integer('photo_version').notNull().default(1),
    photoKey: text('photo_key'),
  },
  (table) => [
    check('applicants_fee_status', sql`${table.feeStatus} in ('unpaid', 'paid', 'waived')`),
    index('applicants_to_announce_idx')
      .on(table.applicantId)
      .where(sql`${table.feeStatus} <> 'unpaid' and not ${table.eligibilityAnnounced}`),
  ],
);

/**
 * The exam fee. The applicant ID is the primary key: there is only ever one
 * order per applicant, and every retry reuses its order ID.
 */
export const feePayments = pgTable(
  'fee_payments',
  {
    applicantId: text('applicant_id').primaryKey().references(() => applicants.applicantId),
    orderId: text('order_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['pending', 'paid', 'failed'] }).notNull(),
    gatewayTxnId: text('gateway_txn_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    paidAt: timestamp('paid_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('fee_payments_order_idx').on(t.orderId),
    check('fee_payments_status', sql`${t.status} in ('pending', 'paid', 'failed')`),
    check('fee_payments_paid_has_txn', sql`${t.status} <> 'paid' or ${t.gatewayTxnId} is not null`),
  ],
);

/**
 * An objection to one question of one shift's paper, with its own fee (Rs 100). The order ID is
 * derived from who, which shift and which question, so a candidate can never be charged twice for the
 * same objection. An upheld, paid objection is refunded once: the refund ID is also derived, and the
 * refund state only moves forward.
 */
export const objections = pgTable(
  'objections',
  {
    id: serial('id').primaryKey(),
    applicantId: text('applicant_id').notNull().references(() => applicants.applicantId),
    shift: integer('shift').notNull(),
    question: integer('question').notNull(),
    orderId: text('order_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['awaiting-payment', 'paid', 'payment-failed', 'upheld', 'rejected'] }).notNull(),
    gatewayTxnId: text('gateway_txn_id'),
    resolution: text('resolution'),
    refundId: text('refund_id'),
    refundStatus: text('refund_status', { enum: ['none', 'requested', 'refunded'] }).notNull().default('none'),
    refundedAt: timestamp('refunded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('objections_order_idx').on(t.orderId),
    uniqueIndex('objections_refund_idx').on(t.refundId),
    uniqueIndex('objections_once_idx').on(t.applicantId, t.shift, t.question),
    index('objections_review_idx').on(t.shift, t.question),
  ],
);

/** Everything the gateway told us, and what we did about it. Append-only. */
export const paymentNotices = pgTable('payment_notices', {
  id: serial('id').primaryKey(),
  orderId: text('order_id').notNull(),
  txnId: text('txn_id'),
  status: text('status').notNull(),
  source: text('source', { enum: ['charge-response', 'callback', 'status-query'] }).notNull(),
  outcome: text('outcome').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
});

/** Who waived an applicant's fee, and why. One row per applicant; a waiver is never edited or removed. */
export const feeWaivers = pgTable('fee_waivers', {
  applicantId: text('applicant_id').primaryKey(),
  grantedBy: text('granted_by').notNull(),
  reason: text('reason').notNull(),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
});
