import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { Clock } from '../../../packages/shared/src/clock';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { parsePayload, type Envelope } from '../../../packages/shared/src/events';
import type { FlagStore } from '../../../packages/shared/src/flags';
import { consumeOnce } from '../../../packages/shared/src/outbox';
import { sign } from '../../../packages/shared/src/signature';
import { departmentSecretFor } from './department-secret';
import { deliveries, departments, notificationAudit, notifications, revisionsSeen, type Channel } from './schema';

export interface NotifyConfig {
  /** Claimed per pass. */
  batch: number;
  /** Sends per second to each vendor: our own limit, set a little under the vendor's. */
  ratePerSecond: Record<Channel, number>;
  /** Attempts before a message is given up on and the fallback channel is used. */
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** A message the vendor accepted but never confirmed within this time is treated as not delivered. */
  receiptTimeoutMs: Record<Channel, number>;
  /** How long a claimed message belongs to one worker before another may take it. */
  leaseMs: number;
  deptMaxAttempts: number;
  deptBackoffBaseMs: number;
  deptBackoffMaxMs: number;
}

export const defaultConfig: NotifyConfig = {
  batch: 200,
  ratePerSecond: { sms: 90, whatsapp: 900 },
  maxAttempts: 4,
  backoffBaseMs: 1_000,
  backoffMaxMs: 60_000,
  receiptTimeoutMs: { sms: 30_000, whatsapp: 120_000 },
  leaseMs: 30_000,
  deptMaxAttempts: 6,
  deptBackoffBaseMs: 2_000,
  deptBackoffMaxMs: 300_000,
};

export interface NotifyDeps {
  clock: Clock;
  flags: FlagStore;
  vendorUrls: Record<Channel, string>;
  /** Signs nothing we send; checks the receipts vendors post back. */
  receiptSecret: string;
  departmentMaster: string;
  config: NotifyConfig;
  /** Fault-injection point: after a vendor accepted a message and before we wrote that down. */
  afterVendorAccept?: () => Promise<void>;
  /** Used for the vendor and department calls; replaceable in tests. */
  fetch?: typeof fetch;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pgIntervalMs = (ms: number) => sql`(${String(Math.max(0, Math.round(ms)))} || ' milliseconds')::interval`;

/** Made-up but repeatable phone number for a candidate; the platform holds no real contact details. */
export const phoneFor = (applicantId: string) => {
  const digits = BigInt(`0x${createHash('sha256').update(`phone:${applicantId}`).digest('hex').slice(0, 12)}`) % 1_000_000_000n;
  return `+919${digits.toString().padStart(9, '0')}`;
};

export async function audit(db: Db, level: 'info' | 'alert', action: string, detail?: unknown) {
  await db.insert(notificationAudit).values({ level, action, detail: detail ?? null });
}

// ---------------------------------------------------------------- results -> notifications

/** Learns a page of a revision's candidates. Notifications are held until the announced minute. */
export async function applyRevisionEvent(db: Db, envelope: Envelope) {
  const p = parsePayload('results.revision-published', envelope);
  await consumeOnce(db, 'notifications.results', envelope.id, async (tx) => {
    await tx
      .insert(revisionsSeen)
      .values({ revision: p.revision, publishAt: new Date(p.publishAt), reason: p.reason, total: p.total, received: 0 })
      .onConflictDoNothing();
    const inserted = await tx
      .insert(notifications)
      .values(p.results.map((r) => ({ applicantId: r.applicantId, revision: p.revision, priority: p.revision > 1 ? 10 : 1 })))
      .onConflictDoNothing()
      .returning({ id: notifications.id });
    await tx
      .update(revisionsSeen)
      .set({
        received: sql`${revisionsSeen.received} + ${inserted.length}`,
        changed: sql`${revisionsSeen.changed} + ${inserted.length === 0 ? 0 : p.results.filter((r) => r.explanation !== undefined).length}`,
      })
      .where(eq(revisionsSeen.revision, p.revision));
  });
}

/** A seat change must reach the candidate at once; it goes ahead of result messages. */
const SEAT_PRIORITY = 20;

/**
 * A centre was cancelled: each candidate who had to move gets one notification about it. The unique key is
 * (candidate, kind, allocation run), so a repeated or redelivered event cannot make a second one, and the delivery
 * row is unique per channel, so no channel can carry it twice. Seat changes are not held: they are sent now.
 */
export async function applySeatChangeEvent(db: Db, envelope: Envelope) {
  const p = parsePayload('allocation.centre-cancelled', envelope);
  await consumeOnce(db, 'notifications.seats', envelope.id, async (tx) => {
    const inserted = await tx
      .insert(notifications)
      .values(
        p.moves.map((m) => ({
          applicantId: m.applicantId,
          revision: p.runSeq,
          kind: 'seat' as const,
          status: 'active' as const,
          priority: SEAT_PRIORITY,
          detail: { centre: p.centre, reason: p.reason, fromCentre: m.fromCentre, fromShift: m.fromShift, toCentre: m.toCentre, toShift: m.toShift, seatNo: m.seatNo },
        })),
      )
      .onConflictDoNothing()
      .returning({ id: notifications.id, applicantId: notifications.applicantId });
    if (inserted.length > 0) {
      await tx
        .insert(deliveries)
        .values(inserted.map((n) => ({ notificationId: n.id, applicantId: n.applicantId, channel: 'sms' as const, priority: SEAT_PRIORITY })))
        .onConflictDoNothing();
    }
  });
}

/**
 * Starts the notifications of every revision whose minute has come and whose candidates have all
 * arrived. Works in bounded batches, so a crash resumes where it stopped; repeating it is harmless.
 */
export async function releaseDue(db: Db, deps: NotifyDeps, maxBatches = 20): Promise<number> {
  const now = await deps.clock.now();
  const due = await db
    .select()
    .from(revisionsSeen)
    .where(sql`${revisionsSeen.releasedAt} is null and ${revisionsSeen.publishAt} <= ${now.toISOString()} and ${revisionsSeen.received} >= ${revisionsSeen.total}`);
  let released = 0;
  for (const rev of due) {
    let finished = false;
    for (let i = 0; i < maxBatches; i += 1) {
      const moved = await db.transaction(async (tx) => {
        const t = tx as unknown as Db;
        const rows = await queryRows<{ id: number; applicant_id: string; priority: number }>(
          t,
          sql`select id, applicant_id, priority from notifications where revision = ${rev.revision} and status = 'held' order by id limit ${deps.config.batch * 5} for update skip locked`,
        );
        if (rows.length === 0) return 0;
        await t.execute(sql`update notifications set status = 'active' where id in (${sql.join(rows.map((r) => sql`${r.id}`), sql`, `)})`);
        await t.execute(
          sql`insert into deliveries (notification_id, applicant_id, channel, priority)
              select n.id, n.applicant_id, 'sms', n.priority from notifications n where n.id in (${sql.join(rows.map((r) => sql`${r.id}`), sql`, `)})
              on conflict (notification_id, channel) do nothing`,
        );
        return rows.length;
      });
      released += moved;
      if (moved === 0) {
        finished = true;
        break;
      }
    }
    if (finished) {
      await db.transaction(async (tx) => {
        const t = tx as unknown as Db;
        await t.update(revisionsSeen).set({ releasedAt: sql`now()` }).where(eq(revisionsSeen.revision, rev.revision));
        // The departments are told at the same minute, each with its own signed notice.
        await t.execute(
          sql`insert into department_deliveries (department_id, revision, status)
              select id, ${rev.revision}, 'queued' from departments where active = 1
              on conflict (department_id, revision) do nothing`,
        );
        await audit(t, 'info', 'revision.notifications-released', { revision: rev.revision, candidates: rev.total });
      });
    }
  }
  return released;
}

// ---------------------------------------------------------------- sending

interface Claimed {
  id: number;
  applicant_id: string;
  notification_id: number;
  attempts: number;
}

function limiterFor(deps: NotifyDeps, channel: Channel) {
  const key = `${channel}`;
  const holder = deps as unknown as { _limiter?: Record<string, { second: number; count: number }> };
  holder._limiter ??= {};
  return (holder._limiter[key] ??= { second: 0, count: 0 });
}

async function takeSlot(deps: NotifyDeps, channel: Channel) {
  const state = limiterFor(deps, channel);
  for (;;) {
    const now = Date.now();
    const second = Math.floor(now / 1000);
    if (state.second !== second) {
      state.second = second;
      state.count = 0;
    }
    if (state.count < deps.config.ratePerSecond[channel]) {
      state.count += 1;
      return;
    }
    await sleep(1000 - (now % 1000) + 2);
  }
}

const backoffMs = (config: NotifyConfig, attempts: number) => Math.min(config.backoffMaxMs, config.backoffBaseMs * 2 ** Math.max(0, attempts - 1));

/** Queues the other channel for a notification the first one failed to reach. Safe to repeat. */
async function fallbackFor(db: Db, notificationId: number, from: Channel) {
  if (from !== 'sms') return;
  await db.execute(
    sql`insert into deliveries (notification_id, applicant_id, channel, priority)
        select n.id, n.applicant_id, 'whatsapp', n.priority + 100 from notifications n where n.id = ${notificationId}
        on conflict (notification_id, channel) do nothing`,
  );
}

/**
 * Sends one batch of due messages on one channel. A message is claimed with a lease, so another
 * worker never sends it at the same time, and one whose worker died is taken over once the lease runs out.
 * The vendor is given the same key every time, so a message sent twice is still one message.
 */
export async function dispatch(db: Db, deps: NotifyDeps, channel: Channel): Promise<number> {
  if (await deps.flags.get(`pause:notify.${channel}`)) return 0;
  const doFetch = deps.fetch ?? fetch;
  const claimed = await queryRows<Claimed>(
    db,
    sql`update deliveries d set status = 'sending', attempts = d.attempts + 1, lease_until = now() + ${pgIntervalMs(deps.config.leaseMs)}
        where d.id in (
          select id from deliveries
          where channel = ${channel} and ((status = 'queued' and next_attempt_at <= now()) or (status = 'sending' and lease_until < now()))
          order by priority desc, id
          limit ${deps.config.batch}
          for update skip locked)
        returning d.id, d.applicant_id, d.notification_id, d.attempts`,
  );
  const textOf = new Map<number, string>();
  const send = async (row: Claimed) => {
    await takeSlot(deps, channel);
    let text = textOf.get(row.notification_id);
    if (text === undefined) {
      const [n] = await db.select({ revision: notifications.revision, kind: notifications.kind, detail: notifications.detail }).from(notifications).where(eq(notifications.id, row.notification_id));
      const d = (n!.detail ?? {}) as { toCentre?: string; toShift?: number };
      text =
        n!.kind === 'seat'
          ? `ParikshaHub: your exam centre has changed to ${d.toCentre}, shift ${d.toShift}. Your earlier admit card is no longer valid; download the new one.`
          : `ParikshaHub: result revision ${n!.revision} is now available. Sign in with your applicant ID and date of birth to see it.`;
      textOf.set(row.notification_id, text);
    }
    let outcome: { kind: 'accepted'; providerId: string } | { kind: 'retry'; afterMs: number; error: string; countAttempt: boolean } | { kind: 'fatal'; error: string };
    try {
      const response = await doFetch(`${deps.vendorUrls[channel]}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          to: phoneFor(row.applicant_id),
          text,
          idempotencyKey: `delivery-${row.id}`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await response.json().catch(() => ({}))) as { messageId?: string };
      if (response.status === 429) outcome = { kind: 'retry', afterMs: Number(response.headers.get('retry-after') ?? 1) * 1000, error: 'rate limited', countAttempt: false };
      else if (response.status >= 500) outcome = { kind: 'retry', afterMs: backoffMs(deps.config, row.attempts), error: `vendor ${response.status}`, countAttempt: true };
      else if (!response.ok || !body.messageId) outcome = { kind: 'fatal', error: `vendor refused: ${response.status}` };
      else outcome = { kind: 'accepted', providerId: body.messageId };
    } catch (error) {
      outcome = { kind: 'retry', afterMs: backoffMs(deps.config, row.attempts), error: `network: ${String(error).slice(0, 100)}`, countAttempt: true };
    }
    if (outcome.kind === 'accepted') {
      await deps.afterVendorAccept?.();
      // A receipt may already have arrived and finished the job: only a message still `sending` moves to `sent`.
      await db.execute(
        sql`update deliveries set status = 'sent', provider_id = ${outcome.providerId}, sent_at = now(), last_error = null, lease_until = null
            where id = ${row.id} and status = 'sending'`,
      );
    } else if (outcome.kind === 'retry' && (!outcome.countAttempt || row.attempts < deps.config.maxAttempts)) {
      await db.execute(
        sql`update deliveries set status = 'queued', attempts = ${outcome.countAttempt ? row.attempts : Math.max(0, row.attempts - 1)}, next_attempt_at = now() + ${pgIntervalMs(outcome.afterMs)}, last_error = ${outcome.error}, lease_until = null
            where id = ${row.id} and status = 'sending'`,
      );
    } else {
      const error = outcome.kind === 'fatal' ? outcome.error : `gave up after ${row.attempts} attempts: ${outcome.error}`;
      await db.execute(sql`update deliveries set status = 'failed', last_error = ${error}, lease_until = null where id = ${row.id} and status = 'sending'`);
      await fallbackFor(db, row.notification_id, channel);
    }
  };
  // A handful at a time: the limiter above sets the real pace.
  for (let i = 0; i < claimed.length; i += 25) await Promise.all(claimed.slice(i, i + 25).map(send));
  return claimed.length;
}

/**
 * A message the vendor accepted but never confirmed is not a delivered message. After the wait
 * for a receipt has passed it is treated as lost: SMS falls back to WhatsApp, WhatsApp raises an alert.
 * A late receipt can still turn it into `delivered`.
 */
export async function sweepUnconfirmed(db: Db, deps: NotifyDeps): Promise<number> {
  let total = 0;
  for (const channel of ['sms', 'whatsapp'] as const) {
    const lost = await queryRows<{ id: number; notification_id: number }>(
      db,
      sql`update deliveries set status = 'unconfirmed'
          where channel = ${channel} and status = 'sent' and sent_at < now() - ${pgIntervalMs(deps.config.receiptTimeoutMs[channel])}
          returning id, notification_id`,
    );
    for (const row of lost) await fallbackFor(db, row.notification_id, channel);
    if (lost.length > 0 && channel === 'whatsapp') await audit(db, 'alert', 'whatsapp.unconfirmed', { count: lost.length });
    total += lost.length;
  }
  return total;
}

export type ReceiptOutcome = 'delivered' | 'failed' | 'duplicate' | 'unknown';

/** A vendor's receipt (already authenticated). Receipts repeat and arrive late, and none of that matters. */
export async function recordReceipt(db: Db, channel: Channel, receipt: { idempotencyKey: string; status: 'delivered' | 'failed' }): Promise<ReceiptOutcome> {
  const match = /^delivery-(\d+)$/.exec(receipt.idempotencyKey);
  if (!match) return 'unknown';
  const id = Number(match[1]);
  if (receipt.status === 'delivered') {
    const rows = await queryRows<{ id: number }>(
      db,
      sql`update deliveries set status = 'delivered', receipt_at = now(), lease_until = null where id = ${id} and channel = ${channel} and status <> 'delivered' returning id`,
    );
    if (rows.length > 0) return 'delivered';
    const exists = await queryRows<{ one: number }>(db, sql`select 1 as one from deliveries where id = ${id} and channel = ${channel}`);
    return exists.length > 0 ? 'duplicate' : 'unknown';
  }
  const rows = await queryRows<{ notification_id: number }>(
    db,
    sql`update deliveries set status = 'failed', receipt_at = now(), last_error = 'vendor reported failure', lease_until = null
        where id = ${id} and channel = ${channel} and status in ('queued', 'sending', 'sent', 'unconfirmed') returning notification_id`,
  );
  if (rows.length === 0) return 'duplicate';
  await fallbackFor(db, rows[0]!.notification_id, channel);
  return 'failed';
}

// ---------------------------------------------------------------- departments

export async function seedDepartments(db: Db, count: number, baseUrl: string) {
  const rows = Array.from({ length: count }, (_, i) => {
    const id = `DEP${String(i + 1).padStart(2, '0')}`;
    return { id, name: `Department ${i + 1}`, url: `${baseUrl}/dept/${id}/notify`, active: 1 };
  });
  await db.insert(departments).values(rows).onConflictDoNothing();
  return rows.length;
}

/** Sends the signed notices that are due. Each department has its own secret; failures back off and eventually park. */
export async function dispatchDepartments(db: Db, deps: NotifyDeps): Promise<number> {
  const doFetch = deps.fetch ?? fetch;
  const claimed = await queryRows<{ id: number; department_id: string; revision: number; attempts: number }>(
    db,
    sql`update department_deliveries d set status = 'sending', attempts = d.attempts + 1, lease_until = now() + ${pgIntervalMs(deps.config.leaseMs)}
        where d.id in (
          select id from department_deliveries
          where (status = 'queued' and next_attempt_at <= now()) or (status = 'sending' and lease_until < now())
          order by id limit ${deps.config.batch} for update skip locked)
        returning d.id, d.department_id, d.revision, d.attempts`,
  );
  const send = async (row: (typeof claimed)[number]) => {
    const [dept] = await db.select().from(departments).where(eq(departments.id, row.department_id));
    const [rev] = await db.select().from(revisionsSeen).where(eq(revisionsSeen.revision, row.revision));
    let error: string | undefined;
    if (!dept || !rev) error = 'unknown department or revision';
    else {
      const body = JSON.stringify({
        noticeId: `rev-${row.revision}:${dept.id}`,
        revision: row.revision,
        publishAt: rev.publishAt.toISOString(),
        reason: rev.reason,
        candidates: rev.total,
        /** A correction says how many candidates' results it changed, so a department can see how far it reaches. */
        correction: rev.revision > 1,
        candidatesChanged: rev.changed,
        meritList: `/api/department/merit?revision=${row.revision}`,
      });
      try {
        const response = await doFetch(dept.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-notice-id': `rev-${row.revision}:${dept.id}`, 'x-signature': sign(body, departmentSecretFor(deps.departmentMaster, dept.id)) },
          body,
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) error = `department answered ${response.status}`;
      } catch (e) {
        error = `network: ${String(e).slice(0, 100)}`;
      }
    }
    if (!error) {
      await db.execute(sql`update department_deliveries set status = 'delivered', delivered_at = now(), last_error = null, lease_until = null where id = ${row.id}`);
    } else if (row.attempts >= deps.config.deptMaxAttempts) {
      await db.execute(sql`update department_deliveries set status = 'dead', last_error = ${error}, lease_until = null where id = ${row.id}`);
      await audit(db, 'alert', 'department.notice-dead', { department: row.department_id, revision: row.revision, error });
    } else {
      const wait = Math.min(deps.config.deptBackoffMaxMs, deps.config.deptBackoffBaseMs * 2 ** (row.attempts - 1));
      await db.execute(sql`update department_deliveries set status = 'queued', next_attempt_at = now() + ${pgIntervalMs(wait)}, last_error = ${error}, lease_until = null where id = ${row.id}`);
    }
  };
  for (let i = 0; i < claimed.length; i += 10) await Promise.all(claimed.slice(i, i + 10).map(send));
  return claimed.length;
}

/** A person puts a parked notice back in the queue, usually after the department has fixed its side. */
export async function redeliverDepartment(db: Db, departmentId: string, revision?: number) {
  const rows = await queryRows<{ id: number }>(
    db,
    sql`update department_deliveries set status = 'queued', attempts = 0, next_attempt_at = now(), last_error = null
        where department_id = ${departmentId} and status = 'dead' ${revision === undefined ? sql`` : sql`and revision = ${revision}`} returning id`,
  );
  if (rows.length > 0) await audit(db, 'info', 'department.redelivery-requested', { departmentId, revision, count: rows.length });
  return rows.length;
}

// ---------------------------------------------------------------- views

export async function summary(db: Db) {
  const [counts] = await queryRows<{ total: number; held: number; active: number; reached: number }>(
    db,
    sql`select count(*)::int as total,
          (count(*) filter (where n.status = 'held'))::int as held,
          (count(*) filter (where n.status = 'active'))::int as active,
          (count(*) filter (where exists (select 1 from deliveries d where d.notification_id = n.id and d.status = 'delivered')))::int as reached
        from notifications n`,
  );
  const byChannel = await queryRows<{ channel: string; status: string; n: number }>(db, sql`select channel, status, count(*)::int as n from deliveries group by channel, status`);
  const channels: Record<string, Record<string, number>> = { sms: {}, whatsapp: {} };
  for (const row of byChannel) channels[row.channel]![row.status] = row.n;
  const [dup] = await queryRows<{ n: number }>(db, sql`select count(*)::int as n from (select notification_id, channel from deliveries group by 1, 2 having count(*) > 1) x`);
  const depts = await queryRows<{ status: string; n: number }>(db, sql`select status, count(*)::int as n from department_deliveries group by status`);
  const revs = await db.select().from(revisionsSeen);
  const [lastAlerts] = await queryRows<{ n: number }>(db, sql`select count(*)::int as n from notification_audit where level = 'alert'`);
  return {
    notifications: counts!,
    unreached: counts!.active - counts!.reached,
    channels,
    duplicateChannelDeliveries: dup!.n,
    departments: Object.fromEntries(depts.map((d) => [d.status, d.n])),
    revisions: revs.map((r) => ({ revision: r.revision, publishAt: r.publishAt.toISOString(), total: r.total, received: r.received, released: r.releasedAt !== null })),
    alerts: lastAlerts!.n,
  };
}

export async function candidateNotifications(db: Db, applicantId: string) {
  return queryRows<{ revision: number; kind: string; status: string; channel: string | null; delivery: string | null }>(
    db,
    sql`select n.revision, n.kind, n.status, d.channel, d.status as delivery from notifications n left join deliveries d on d.notification_id = n.id
        where n.applicant_id = ${applicantId} order by n.kind, n.revision, d.channel`,
  );
}

export async function departmentStatus(db: Db) {
  return queryRows<{ id: string; name: string; revision: number | null; status: string | null; attempts: number | null; last_error: string | null }>(
    db,
    sql`select p.id, p.name, d.revision, d.status, d.attempts, d.last_error from departments p left join department_deliveries d on d.department_id = p.id order by p.id, d.revision`,
  );
}
