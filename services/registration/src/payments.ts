import { randomUUID } from 'node:crypto';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import type { Clock } from '../../../packages/shared/src/clock';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent } from '../../../packages/shared/src/events';
import { HttpError } from '../../../packages/shared/src/http';
import { enqueue } from '../../../packages/shared/src/outbox';
import { toEligible } from './applicants';
import type { Gateway, GatewayReply } from './gateway-client';
import { applicants, feePayments, paymentNotices } from './schema';

export const EXAM_FEE_PAISE = 50_000;
const SERVICE = 'registration';

export interface PaymentDeps {
  gateway: Gateway;
  clock: Clock;
}

export interface Application {
  fullName: string;
  dateOfBirth: string;
  preferences: [string, string, string];
  needsGroundFloor: boolean;
  needsScribe: boolean;
}

export async function createApplication(db: Db, clock: Clock, application: Application) {
  const applicantId = `A-${randomUUID()}`;
  await db.insert(applicants).values({
    applicantId,
    fullName: application.fullName,
    dateOfBirth: application.dateOfBirth,
    appliedAt: (await clock.now()).getTime(),
    preference1: application.preferences[0],
    preference2: application.preferences[1],
    preference3: application.preferences[2],
    needsGroundFloor: application.needsGroundFloor,
    needsScribe: application.needsScribe,
    feeStatus: 'unpaid',
  });
  return applicantId;
}

export const orderIdFor = (applicantId: string) => `FEE-${applicantId}`;

export type NoticeSource = 'charge-response' | 'callback' | 'status-query';
export type NoticeOutcome =
  | 'confirmed'
  | 'duplicate'
  | 'failed'
  | 'stale-failure'
  | 'no-change'
  | 'amount-mismatch'
  | 'conflicting-transaction'
  | 'unknown-order';

/**
 * The only place a payment changes state. A confirmed success is final: later or
 * contradicting notices are recorded and ignored. Payment, applicant and the
 * eligibility event commit together.
 */
export async function applyNotice(db: Db, clock: Clock, notice: GatewayReply, source: NoticeSource) {
  const receivedAt = await clock.now();
  return db.transaction(async (tx): Promise<NoticeOutcome> => {
    // The row lock serialises two copies of the same callback.
    const [payment] = await tx.select().from(feePayments).where(eq(feePayments.orderId, notice.orderId)).for('update');
    let outcome: NoticeOutcome;
    if (!payment) outcome = 'unknown-order';
    else if (notice.status === 'success') {
      if (!notice.txnId || notice.amountPaise !== payment.amountPaise) outcome = 'amount-mismatch';
      else if (payment.status === 'paid') {
        outcome = payment.gatewayTxnId === notice.txnId ? 'duplicate' : 'conflicting-transaction';
      } else {
        outcome = 'confirmed';
        await tx
          .update(feePayments)
          .set({ status: 'paid', gatewayTxnId: notice.txnId, paidAt: receivedAt })
          .where(eq(feePayments.applicantId, payment.applicantId));
        const [applicant] = await tx
          .update(applicants)
          .set({ feeStatus: 'paid', eligibilityAnnounced: true })
          .where(and(eq(applicants.applicantId, payment.applicantId), eq(applicants.feeStatus, 'unpaid')))
          .returning();
        if (applicant) {
          await enqueue(
            tx as unknown as Db,
            createEvent(SERVICE, 'applicants.eligible', { applicants: [toEligible(applicant)] }),
          );
        }
      }
    } else if (notice.status === 'failed') {
      if (payment.status === 'paid') outcome = 'stale-failure';
      else {
        outcome = 'failed';
        await tx.update(feePayments).set({ status: 'failed' }).where(eq(feePayments.applicantId, payment.applicantId));
      }
    } else outcome = 'no-change';

    await tx.insert(paymentNotices).values({
      orderId: notice.orderId,
      txnId: notice.txnId,
      status: notice.status,
      source,
      outcome,
      receivedAt,
    });
    return outcome;
  });
}

/**
 * Starts or resumes the fee payment. The order is stored before the gateway is
 * called; if we never hear back it stays pending, and asking again reuses the
 * same order, so there is no way to create a second charge.
 */
export async function startPayment(db: Db, deps: PaymentDeps, applicantId: string) {
  const createdAt = await deps.clock.now();
  const orderId = orderIdFor(applicantId);
  const due = await db.transaction(async (tx) => {
    const [applicant] = await tx.select().from(applicants).where(eq(applicants.applicantId, applicantId)).for('update');
    if (!applicant) throw new HttpError(404, 'No such applicant');
    if (applicant.feeStatus !== 'unpaid') return false;
    await tx
      .insert(feePayments)
      .values({ applicantId, orderId, amountPaise: EXAM_FEE_PAISE, status: 'pending', createdAt })
      .onConflictDoUpdate({
        target: feePayments.applicantId,
        set: { status: 'pending' },
        setWhere: sql`${feePayments.status} = 'failed'`,
      });
    return true;
  });
  if (due) {
    // Outside any transaction: a slow gateway must not hold locks.
    const reply = await deps.gateway.charge(orderId, EXAM_FEE_PAISE);
    if (reply) await applyNotice(db, deps.clock, reply, 'charge-response');
  }
  return paymentStatus(db, applicantId);
}

export async function paymentStatus(db: Db, applicantId: string) {
  const [applicant] = await db.select().from(applicants).where(eq(applicants.applicantId, applicantId));
  if (!applicant) throw new HttpError(404, 'No such applicant');
  const [payment] = await db.select().from(feePayments).where(eq(feePayments.applicantId, applicantId));
  return { applicantId, feeStatus: applicant.feeStatus, payment: payment ?? null };
}

/** Asks the gateway about payments we have not heard the end of. */
export async function reconcilePending(db: Db, deps: PaymentDeps, olderThanMs: number, limit = 100) {
  const cutoff = new Date((await deps.clock.now()).getTime() - olderThanMs);
  const pending = await db
    .select()
    .from(feePayments)
    .where(and(eq(feePayments.status, 'pending'), lt(feePayments.createdAt, cutoff)))
    .orderBy(asc(feePayments.createdAt))
    .limit(limit);
  const outcomes: Record<string, number> = {};
  for (const payment of pending) {
    const reply = await deps.gateway.status(payment.orderId);
    const outcome = reply ? await applyNotice(db, deps.clock, reply, 'status-query') : 'unreachable';
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  return { checked: pending.length, outcomes };
}

/** Evidence for one applicant, used by finance staff and the scenario runner. */
export async function paymentEvidence(db: Db, applicantId: string) {
  const status = await paymentStatus(db, applicantId);
  const notices = await db
    .select()
    .from(paymentNotices)
    .where(eq(paymentNotices.orderId, orderIdFor(applicantId)))
    .orderBy(asc(paymentNotices.id));
  const [announced] = await queryRows<{ count: number }>(
    db,
    sql`select count(*)::int as count from outbox
        where type = 'applicants.eligible'
          and envelope -> 'payload' -> 'applicants' @> ${JSON.stringify([{ applicantId }])}::jsonb`,
  );
  return { ...status, notices, eligibilityEvents: Number(announced!.count) };
}
