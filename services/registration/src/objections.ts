import { and, asc, eq, lt, sql } from 'drizzle-orm';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { HttpError } from '../../../packages/shared/src/http';
import type { GatewayReply } from './gateway-client';
import type { NoticeOutcome, NoticeSource, PaymentDeps } from './payments';
import { applicants, objections, paymentNotices } from './schema';

export const OBJECTION_FEE_PAISE = 10_000;
export const QUESTIONS = 150;

export const objectionOrderId = (applicantId: string, shift: number, question: number) => `OBJ-${applicantId}-${shift}-${question}`;

/**
 * A candidate objects to one question of their shift's paper and pays the fee. Filing the same
 * objection again returns the same one; its order ID never changes, so it can only be charged once.
 */
export async function fileObjection(db: Db, deps: PaymentDeps, applicantId: string, shift: number, question: number) {
  if (!Number.isInteger(question) || question < 1 || question > QUESTIONS) throw new HttpError(400, `Question must be between 1 and ${QUESTIONS}`);
  if (![1, 2, 3].includes(shift)) throw new HttpError(400, 'Shift must be 1, 2 or 3');
  const createdAt = await deps.clock.now();
  const orderId = objectionOrderId(applicantId, shift, question);
  const [applicant] = await db.select().from(applicants).where(eq(applicants.applicantId, applicantId));
  if (!applicant) throw new HttpError(404, 'No such applicant');
  if (applicant.feeStatus === 'unpaid') throw new HttpError(409, 'Only candidates who have paid or been waived can object');
  await db
    .insert(objections)
    .values({ applicantId, shift, question, orderId, amountPaise: OBJECTION_FEE_PAISE, status: 'awaiting-payment', createdAt })
    .onConflictDoNothing();
  const [row] = await db.select().from(objections).where(eq(objections.orderId, orderId));
  if (row!.status === 'awaiting-payment' || row!.status === 'payment-failed') {
    if (row!.status === 'payment-failed') {
      await db.update(objections).set({ status: 'awaiting-payment' }).where(and(eq(objections.id, row!.id), eq(objections.status, 'payment-failed')));
    }
    const reply = await deps.gateway.charge(orderId, OBJECTION_FEE_PAISE);
    if (reply) await applyObjectionNotice(db, deps, reply, 'charge-response');
  }
  const [current] = await db.select().from(objections).where(eq(objections.orderId, orderId));
  return current!;
}

/** The only place an objection payment changes state. A confirmed payment is final. */
export async function applyObjectionNotice(db: Db, deps: PaymentDeps, notice: GatewayReply, source: NoticeSource): Promise<NoticeOutcome> {
  const receivedAt = await deps.clock.now();
  return db.transaction(async (tx): Promise<NoticeOutcome> => {
    const [row] = await tx.select().from(objections).where(eq(objections.orderId, notice.orderId)).for('update');
    let outcome: NoticeOutcome;
    if (!row) outcome = 'unknown-order';
    else if (notice.status === 'success') {
      if (!notice.txnId || notice.amountPaise !== row.amountPaise) outcome = 'amount-mismatch';
      else if (row.status === 'awaiting-payment' || row.status === 'payment-failed') {
        outcome = 'confirmed';
        await tx.update(objections).set({ status: 'paid', gatewayTxnId: notice.txnId }).where(eq(objections.id, row.id));
      } else outcome = row.gatewayTxnId === notice.txnId ? 'duplicate' : 'conflicting-transaction';
    } else if (notice.status === 'failed') {
      if (row.status === 'awaiting-payment') {
        outcome = 'failed';
        await tx.update(objections).set({ status: 'payment-failed' }).where(eq(objections.id, row.id));
      } else outcome = 'stale-failure';
    } else outcome = 'no-change';
    await tx.insert(paymentNotices).values({ orderId: notice.orderId, txnId: notice.txnId, status: notice.status, source, outcome, receivedAt });
    return outcome;
  });
}

/**
 * The reviewers' decision on one question of one shift's paper. Every paid objection to it is upheld
 * (and queued for a refund) or rejected. Deciding again changes nothing: only `paid` objections move.
 */
export async function adjudicate(db: Db, deps: PaymentDeps, input: { shift: number; question: number; outcome: 'upheld' | 'rejected'; reason: string }) {
  const moved = await queryRows<{ id: number }>(
    db,
    input.outcome === 'upheld'
      ? sql`update objections set status = 'upheld', resolution = ${input.reason}, refund_status = 'requested', refund_id = 'RFD-' || id::text
            where shift = ${input.shift} and question = ${input.question} and status = 'paid' returning id`
      : sql`update objections set status = 'rejected', resolution = ${input.reason}
            where shift = ${input.shift} and question = ${input.question} and status = 'paid' returning id`,
  );
  const refunds = input.outcome === 'upheld' ? await processRefunds(db, deps) : undefined;
  return { decided: moved.length, refunds };
}

/**
 * Pays out every refund that was asked for and not yet confirmed. Safe to run any number of times,
 * by any number of workers: the gateway pays a refund ID once, and the status moves forward only once.
 */
export async function processRefunds(db: Db, deps: PaymentDeps, limit = 500) {
  const waiting = await db.select().from(objections).where(and(eq(objections.refundStatus, 'requested'))).orderBy(asc(objections.id)).limit(limit);
  const result = { attempted: waiting.length, refunded: 0, unanswered: 0, refused: 0 };
  for (const row of waiting) {
    const reply = await deps.gateway.refund(row.refundId!, row.orderId, row.amountPaise);
    if (!reply) result.unanswered += 1;
    else if (reply.status === 'failed') result.refused += 1;
    else {
      const changed = await db
        .update(objections)
        .set({ refundStatus: 'refunded', refundedAt: sql`now()` })
        .where(and(eq(objections.id, row.id), eq(objections.refundStatus, 'requested')))
        .returning({ id: objections.id });
      if (changed.length > 0) result.refunded += 1;
    }
  }
  return result;
}

/** Asks the gateway about objection payments we never heard the end of. */
export async function reconcileObjections(db: Db, deps: PaymentDeps, olderThanMs: number, limit = 100) {
  const cutoff = new Date((await deps.clock.now()).getTime() - olderThanMs);
  const pending = await db
    .select()
    .from(objections)
    .where(and(eq(objections.status, 'awaiting-payment'), lt(objections.createdAt, cutoff)))
    .orderBy(asc(objections.id))
    .limit(limit);
  const outcomes: Record<string, number> = {};
  for (const row of pending) {
    const reply = await deps.gateway.status(row.orderId);
    const outcome = reply ? await applyObjectionNotice(db, deps, reply, 'status-query') : 'unreachable';
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  return { checked: pending.length, outcomes };
}

export async function myObjections(db: Db, applicantId: string) {
  return db.select().from(objections).where(eq(objections.applicantId, applicantId)).orderBy(asc(objections.id));
}

export async function objectionSummary(db: Db) {
  const rows = await queryRows<{ status: string; refund_status: string; n: number; paise: number }>(
    db,
    sql`select status, refund_status, count(*)::int as n, coalesce(sum(amount_paise), 0)::bigint as paise from objections group by status, refund_status`,
  );
  const [totals] = await queryRows<{ paid: number; refunded: number; refunded_paise: number; refund_ids: number }>(
    db,
    sql`select (count(*) filter (where gateway_txn_id is not null))::int as paid,
               (count(*) filter (where refund_status = 'refunded'))::int as refunded,
               coalesce(sum(amount_paise) filter (where refund_status = 'refunded'), 0)::bigint as refunded_paise,
               (count(distinct refund_id))::int as refund_ids
        from objections`,
  );
  return { groups: rows.map((r) => ({ status: r.status, refundStatus: r.refund_status, count: r.n })), ...totals! };
}
