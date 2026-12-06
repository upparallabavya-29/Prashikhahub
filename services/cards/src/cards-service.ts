import { createHash } from 'node:crypto';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { queryRows, type Db } from '../../../packages/shared/src/db';
import { createEvent, parsePayload, type Envelope } from '../../../packages/shared/src/events';
import { HttpError } from '../../../packages/shared/src/http';
import type { ObjectStore } from '../../../packages/shared/src/objectstore';
import { consumeOnce, enqueue } from '../../../packages/shared/src/outbox';
import { placeholderPhoto } from '../../../packages/shared/src/png';
import { maskName } from '../../../packages/shared/src/qr';
import { inputHashOf, renderCard } from './render';
import { admitCards, cardAudit, subjects } from './schema';

const SERVICE = 'cards';
const CONSUMER = 'cards.subjects';
export const BULK_CHUNK = 100;
const RENDER_BATCH = 25;

type Subject = typeof subjects.$inferSelect;
type Card = typeof admitCards.$inferSelect;

const complete = (s: Subject) => s.fullName !== null && s.dateOfBirth !== null && s.centre !== null && s.shift !== null && s.seatNo !== null;

/**
 * Keeps this service's copy of each candidate up to date from events (any order, any repeat) and, when
 * something that appears on the card changes, replaces the card: the old version is invalidated at once and
 * the new one is queued, on the urgent lane for a photo change.
 */
export async function applySubjects(db: Db, envelope: Envelope) {
  await consumeOnce(db, CONSUMER, envelope.id, async (tx) => {
    let changed: string[] = [];
    let lane: 'urgent' | 'bulk' = 'bulk';
    let reason = 'card details changed';
    if (envelope.type === 'applicants.eligible') {
      const { applicants } = parsePayload('applicants.eligible', envelope);
      const rows = applicants.flatMap((a) =>
        'fullName' in a ? [{ applicantId: a.applicantId, fullName: a.fullName, dateOfBirth: a.dateOfBirth, photoVersion: a.photoVersion }] : [],
      );
      if (rows.length === 0) return;
      await tx
        .insert(subjects)
        .values(rows)
        .onConflictDoUpdate({
          target: subjects.applicantId,
          set: {
            fullName: sql`excluded.full_name`,
            dateOfBirth: sql`excluded.date_of_birth`,
            photoVersion: sql`greatest(${subjects.photoVersion}, excluded.photo_version)`,
          },
        });
      changed = rows.map((r) => r.applicantId);
    } else if (envelope.type === 'allocation.seats') {
      const { runSeq, seats } = parsePayload('allocation.seats', envelope);
      await tx
        .insert(subjects)
        .values(seats.map((s) => ({ applicantId: s.applicantId, centre: s.centre, shift: s.shift, seatNo: s.seatNo, seatRunSeq: runSeq })))
        .onConflictDoUpdate({
          target: subjects.applicantId,
          set: { centre: sql`excluded.centre`, shift: sql`excluded.shift`, seatNo: sql`excluded.seat_no`, seatRunSeq: sql`excluded.seat_run_seq` },
          setWhere: sql`${subjects.seatRunSeq} is null or ${subjects.seatRunSeq} <= excluded.seat_run_seq`,
        });
      changed = seats.map((s) => s.applicantId);
      reason = 'seat changed';
    } else if (envelope.type === 'applicant.photo-updated') {
      const p = parsePayload('applicant.photo-updated', envelope);
      await tx
        .insert(subjects)
        .values({ applicantId: p.applicantId, photoVersion: p.photoVersion, photoKey: p.photoKey })
        .onConflictDoUpdate({
          target: subjects.applicantId,
          set: { photoVersion: sql`excluded.photo_version`, photoKey: sql`excluded.photo_key` },
          setWhere: sql`${subjects.photoVersion} < excluded.photo_version`,
        });
      changed = [p.applicantId];
      lane = 'urgent';
      reason = 'photo updated';
    }
    await replaceChangedCards(tx as unknown as Db, changed, lane, reason);
  });
}

/** For candidates who already have a card: if its content now differs, raise the version and invalidate the old card. */
async function replaceChangedCards(tx: Db, applicantIds: string[], lane: 'urgent' | 'bulk', reason: string) {
  if (applicantIds.length === 0) return;
  const rows = await tx
    .select({ subject: subjects, card: admitCards })
    .from(admitCards)
    .innerJoin(subjects, eq(subjects.applicantId, admitCards.applicantId))
    .where(inArray(admitCards.applicantId, applicantIds));
  const chunks = new Set<number>();
  for (const { subject, card } of rows) {
    if (!complete(subject)) continue;
    const hash = inputHashOf(subject);
    if (hash === card.inputHash) continue;
    const version = card.desiredVersion + 1;
    await tx.update(admitCards).set({ desiredVersion: version, inputHash: hash, updatedAt: sql`now()` }).where(eq(admitCards.applicantId, card.applicantId));
    await tx.insert(cardAudit).values({ applicantId: card.applicantId, action: 'replaced', version, detail: { reason } });
    if (card.readyVersion !== null) {
      // From this moment the old card's QR code must show as invalid, wherever it is checked.
      await enqueue(tx, createEvent(SERVICE, 'admitcard.invalidated', { applicantId: card.applicantId, version: card.readyVersion, reason }));
      await tx.insert(cardAudit).values({ applicantId: card.applicantId, action: 'invalidated', version: card.readyVersion, detail: { reason } });
    }
    if (lane === 'urgent') await enqueue(tx, createEvent(SERVICE, 'cards.render-urgent', { applicantId: card.applicantId }));
    else chunks.add(Math.floor(card.ordinal / BULK_CHUNK));
  }
  for (const c of chunks) {
    await enqueue(tx, createEvent(SERVICE, 'cards.render-bulk', { fromOrdinal: c * BULK_CHUNK, toOrdinal: (c + 1) * BULK_CHUNK }));
  }
}

/**
 * Creates a card record for every seated candidate who lacks one, then queues the bulk run in chunks.
 * Repeating it is harmless: existing records are left alone and finished cards are skipped by the workers.
 */
export async function startGeneration(db: Db, expected?: number) {
  const [ready] = await queryRows<{ n: number }>(db, sql`select count(*)::int as n from subjects where full_name is not null and date_of_birth is not null and shift is not null and seat_no is not null`);
  if (expected !== undefined && ready!.n !== expected) throw new HttpError(409, `${ready!.n} of ${expected} candidates are ready for a card`);
  let created = 0;
  let cursor = '';
  for (;;) {
    const page = await db
      .select()
      .from(subjects)
      .where(and(gt(subjects.applicantId, cursor), sql`${subjects.fullName} is not null and ${subjects.dateOfBirth} is not null and ${subjects.shift} is not null and ${subjects.seatNo} is not null`))
      .orderBy(asc(subjects.applicantId))
      .limit(1000);
    if (page.length === 0) break;
    const rows = await db
      .insert(admitCards)
      .values(page.map((s) => ({ applicantId: s.applicantId, desiredVersion: 1, inputHash: inputHashOf(s) })))
      .onConflictDoNothing()
      .returning({ applicantId: admitCards.applicantId });
    created += rows.length;
    cursor = page[page.length - 1]!.applicantId;
  }
  const [top] = await queryRows<{ top: number | null }>(db, sql`select max(ordinal) as top from admit_cards`);
  const last = Number(top?.top ?? 0);
  let chunks = 0;
  for (let from = 0; from <= last; from += BULK_CHUNK * 200) {
    await db.transaction(async (tx) => {
      const events = [];
      for (let start = from; start < Math.min(from + BULK_CHUNK * 200, last + 1); start += BULK_CHUNK) {
        events.push(createEvent(SERVICE, 'cards.render-bulk', { fromOrdinal: start, toOrdinal: start + BULK_CHUNK }));
      }
      await enqueue(tx as unknown as Db, ...events);
      chunks += events.length;
    });
  }
  return { cardRecords: created, chunksQueued: chunks };
}

export interface RenderHooks {
  /** Fault-injection point, called before each card is made. */
  beforeCard?: (madeSoFar: number) => Promise<void>;
}

export interface CardDeps {
  store: ObjectStore;
  qrSecret: string;
}

async function makeCard(deps: CardDeps, card: Card, subject: Subject) {
  const photo = subject.photoKey ? await deps.store.get(subject.photoKey) : placeholderPhoto(`${subject.applicantId}:${subject.photoVersion}`);
  if (!photo) throw new Error(`photo ${subject.photoKey} is missing`);
  const bytes = await renderCard(
    {
      applicantId: subject.applicantId,
      fullName: subject.fullName!,
      dateOfBirth: subject.dateOfBirth!,
      centre: subject.centre!,
      shift: subject.shift!,
      seatNo: subject.seatNo!,
      photo,
      version: card.desiredVersion,
    },
    deps.qrSecret,
  );
  // The name depends only on the content, so a repeated attempt writes the same file to the same place.
  const objectKey = `cards/${subject.applicantId}/v${card.desiredVersion}-${card.inputHash.slice(0, 16)}.pdf`;
  await deps.store.put(objectKey, bytes, 'application/pdf');
  const stored = await deps.store.head(objectKey);
  if (stored?.size !== bytes.length) throw new Error(`stored card for ${subject.applicantId} has the wrong size`);
  return {
    applicantId: subject.applicantId,
    version: card.desiredVersion,
    objectKey,
    checksum: createHash('sha256').update(bytes).digest('hex'),
    centre: subject.centre!,
    shift: subject.shift!,
    maskedName: maskName(subject.fullName!),
  };
}

type Made = Awaited<ReturnType<typeof makeCard>>;

/**
 * Marks cards ready only if they are still the desired version, and announces them in the same
 * transaction. A card made for a version that has since been replaced is simply not marked.
 */
async function commitCards(db: Db, made: Made[]) {
  if (made.length === 0) return 0;
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const done: Made[] = [];
    for (const m of made) {
      const updated = await t
        .update(admitCards)
        .set({ readyVersion: m.version, objectKey: m.objectKey, checksum: m.checksum, updatedAt: sql`now()` })
        .where(and(eq(admitCards.applicantId, m.applicantId), eq(admitCards.desiredVersion, m.version), sql`(${admitCards.readyVersion} is null or ${admitCards.readyVersion} < ${m.version})`))
        .returning({ applicantId: admitCards.applicantId });
      if (updated.length === 0) continue;
      await t.insert(cardAudit).values({ applicantId: m.applicantId, action: 'generated', version: m.version, detail: { objectKey: m.objectKey, checksum: m.checksum } });
      done.push(m);
    }
    if (done.length > 0) {
      await enqueue(
        t,
        createEvent(SERVICE, 'admitcards.ready', {
          cards: done.map((m) => ({ applicantId: m.applicantId, version: m.version, objectKey: m.objectKey, centre: m.centre, shift: m.shift, maskedName: m.maskedName })),
        }),
      );
    }
    return done.length;
  });
}

/** Makes every card in an ordinal range that is not yet current. Safe to run twice, or to resume after a crash. */
export async function renderRange(db: Db, deps: CardDeps, fromOrdinal: number, toOrdinal: number, hooks: RenderHooks = {}) {
  let cursor = fromOrdinal;
  let total = 0;
  for (;;) {
    const cards = await db
      .select()
      .from(admitCards)
      .where(and(sql`${admitCards.ordinal} >= ${cursor} and ${admitCards.ordinal} < ${toOrdinal}`, sql`(${admitCards.readyVersion} is null or ${admitCards.readyVersion} < ${admitCards.desiredVersion})`))
      .orderBy(asc(admitCards.ordinal))
      .limit(RENDER_BATCH);
    if (cards.length === 0) return total;
    const made: Made[] = [];
    for (const card of cards) {
      await hooks.beforeCard?.(total + made.length);
      const [subject] = await db.select().from(subjects).where(eq(subjects.applicantId, card.applicantId));
      if (!subject || !complete(subject)) continue;
      made.push(await makeCard(deps, card, subject));
    }
    total += await commitCards(db, made);
    cursor = cards[cards.length - 1]!.ordinal + 1;
  }
}

/** The urgent lane: one candidate's replacement card, ahead of the bulk run. */
export async function renderOne(db: Db, deps: CardDeps, applicantId: string, hooks: RenderHooks = {}) {
  const [card] = await db.select().from(admitCards).where(eq(admitCards.applicantId, applicantId));
  if (!card || (card.readyVersion !== null && card.readyVersion >= card.desiredVersion)) return 0;
  return renderRange(db, deps, card.ordinal, card.ordinal + 1, hooks);
}

export type CardState = 'not-started' | 'pending' | 'regenerating' | 'ready';

/** Where a candidate's card is: ready, or how far back in the queue. */
export async function cardStatus(db: Db, applicantId: string) {
  const [card] = await db.select().from(admitCards).where(eq(admitCards.applicantId, applicantId));
  if (!card) return { state: 'not-started' as CardState, version: null, position: null, pendingTotal: null };
  if (card.readyVersion !== null && card.readyVersion >= card.desiredVersion) {
    return { state: 'ready' as CardState, version: card.readyVersion, position: null, pendingTotal: null };
  }
  const [ahead] = await queryRows<{ position: number; total: number }>(
    db,
    sql`select (count(*) filter (where ordinal < ${card.ordinal}))::int + 1 as position, count(*)::int as total
        from admit_cards where ready_version is null or ready_version < desired_version`,
  );
  return {
    state: (card.readyVersion === null ? 'pending' : 'regenerating') as CardState,
    version: card.desiredVersion,
    position: ahead?.position ?? null,
    pendingTotal: ahead?.total ?? null,
  };
}

/** The PDF of the current card, only if it is current. */
export async function downloadCard(db: Db, store: ObjectStore, applicantId: string) {
  const [card] = await db.select().from(admitCards).where(eq(admitCards.applicantId, applicantId));
  if (!card || card.readyVersion === null || card.readyVersion < card.desiredVersion || !card.objectKey) return undefined;
  const bytes = await store.get(card.objectKey);
  return bytes ? { bytes, version: card.readyVersion, checksum: card.checksum } : undefined;
}

export async function cardProgress(db: Db) {
  const [row] = await queryRows<{ total: number; ready: number; pending: number; stale: number }>(
    db,
    sql`select count(*)::int as total,
          (count(*) filter (where ready_version = desired_version))::int as ready,
          (count(*) filter (where ready_version is null))::int as pending,
          (count(*) filter (where ready_version < desired_version))::int as stale
        from admit_cards`,
  );
  return row!;
}

/**
 * Reads every current card back from object storage and compares it with the recorded checksum, and
 * checks that no card version was recorded as generated twice. This is the "no gaps, no duplicates" proof.
 */
export async function verifyCards(db: Db, store: ObjectStore, concurrency = 16) {
  let cursor = '';
  let checked = 0;
  let missing = 0;
  const mismatched: string[] = [];
  for (;;) {
    const page = await db
      .select()
      .from(admitCards)
      .where(and(gt(admitCards.applicantId, cursor), sql`${admitCards.readyVersion} = ${admitCards.desiredVersion}`))
      .orderBy(asc(admitCards.applicantId))
      .limit(500);
    if (page.length === 0) break;
    for (let i = 0; i < page.length; i += concurrency) {
      await Promise.all(
        page.slice(i, i + concurrency).map(async (card) => {
          const bytes = card.objectKey ? await store.get(card.objectKey) : undefined;
          if (!bytes) missing += 1;
          else if (createHash('sha256').update(bytes).digest('hex') !== card.checksum) mismatched.push(card.applicantId);
          checked += 1;
        }),
      );
    }
    cursor = page[page.length - 1]!.applicantId;
  }
  const [dups] = await queryRows<{ repeated: number; replaced: number }>(
    db,
    // A version may be generated again once for each time it was deliberately repaired (a lost or damaged file); anything more is a duplicate.
    sql`select (select count(*)::int from (select applicant_id, version from card_audit where action in ('generated', 'repaired') group by 1, 2
                 having count(*) filter (where action = 'generated') > 1 + count(*) filter (where action = 'repaired')) d) as repeated,
               (select count(distinct applicant_id)::int from card_audit where action = 'replaced') as replaced`,
  );
  const progress = await cardProgress(db);
  return { ...progress, checked, missingObjects: missing, checksumMismatches: mismatched.slice(0, 20), mismatchCount: mismatched.length, versionsGeneratedTwice: dups!.repeated, candidatesWithReplacedCards: dups!.replaced };
}

/**
 * Brings the database and the object store back into agreement after a partial failure.
 *
 *  - A card recorded as ready whose file is missing or does not match its checksum (a lost or damaged
 *    write) is made unavailable and queued to be made again. Its version is NOT raised: the card says the
 *    same thing, so its QR code stays valid; only the file is rebuilt (the same bytes, because rendering is
 *    deterministic). The repair is written to the audit trail.
 *  - A card still waiting although no work is queued for it (a message was lost or dead-lettered) is queued again.
 *  - A file under `cards/` that no committed card ever recorded (written, then the worker died before the
 *    database commit) is reported as an orphan. Nothing is deleted: an operator decides.
 *
 * `repair: false` only reports. Safe to repeat, and safe while the bulk run is going: a card made twice is
 * committed once.
 */
export async function reconcileCards(db: Db, store: ObjectStore, options: { repair: boolean; orphanScanLimit?: number } = { repair: true }) {
  const damaged: { applicantId: string; reason: 'missing object' | 'checksum mismatch'; ordinal: number; objectKey: string | null }[] = [];
  let cursor = '';
  let checked = 0;
  for (;;) {
    const page = await db
      .select()
      .from(admitCards)
      .where(and(gt(admitCards.applicantId, cursor), sql`${admitCards.readyVersion} = ${admitCards.desiredVersion}`))
      .orderBy(asc(admitCards.applicantId))
      .limit(200);
    if (page.length === 0) break;
    const found: typeof damaged = [];
    for (let i = 0; i < page.length; i += 16) {
      await Promise.all(
        page.slice(i, i + 16).map(async (card) => {
          const bytes = card.objectKey ? await store.get(card.objectKey) : undefined;
          checked += 1;
          if (!bytes) found.push({ applicantId: card.applicantId, reason: 'missing object', ordinal: card.ordinal, objectKey: card.objectKey });
          else if (createHash('sha256').update(bytes).digest('hex') !== card.checksum) found.push({ applicantId: card.applicantId, reason: 'checksum mismatch', ordinal: card.ordinal, objectKey: card.objectKey });
        }),
      );
    }
    if (options.repair && found.length > 0) {
      await db.transaction(async (tx) => {
        const t = tx as unknown as Db;
        const chunks = new Set<number>();
        for (const d of found) {
          const updated = await t
            .update(admitCards)
            .set({ readyVersion: null, updatedAt: sql`now()` })
            .where(and(eq(admitCards.applicantId, d.applicantId), sql`${admitCards.readyVersion} = ${admitCards.desiredVersion}`))
            .returning({ version: admitCards.desiredVersion });
          if (updated.length === 0) continue;
          await t.insert(cardAudit).values({ applicantId: d.applicantId, action: 'repaired', version: updated[0]!.version, detail: { reason: d.reason, objectKey: d.objectKey } });
          chunks.add(Math.floor(d.ordinal / BULK_CHUNK));
        }
        for (const c of chunks) await enqueue(t, createEvent(SERVICE, 'cards.render-bulk', { fromOrdinal: c * BULK_CHUNK, toOrdinal: (c + 1) * BULK_CHUNK }));
      });
    }
    damaged.push(...found);
    cursor = page[page.length - 1]!.applicantId;
  }

  // Cards that are waiting (including the ones just repaired): make sure work is queued for all of them.
  let requeuedChunks = 0;
  const waiting = await queryRows<{ chunk: number }>(
    db,
    sql`select distinct (ordinal / ${BULK_CHUNK})::int as chunk from admit_cards where ready_version is null or ready_version < desired_version order by 1`,
  );
  if (options.repair && waiting.length > 0) {
    for (let i = 0; i < waiting.length; i += 200) {
      await db.transaction(async (tx) => {
        await enqueue(
          tx as unknown as Db,
          ...waiting.slice(i, i + 200).map((w) => createEvent(SERVICE, 'cards.render-bulk', { fromOrdinal: w.chunk * BULK_CHUNK, toOrdinal: (w.chunk + 1) * BULK_CHUNK })),
        );
      });
    }
    requeuedChunks = waiting.length;
  }

  // Files nobody committed.
  const scanLimit = options.orphanScanLimit ?? 5000;
  const keys = await store.list('cards/', scanLimit);
  const orphans: string[] = [];
  for (let i = 0; i < keys.length; i += 500) {
    const batch = keys.slice(i, i + 500);
    const known = await queryRows<{ key: string }>(
      db,
      sql`select distinct detail->>'objectKey' as key from card_audit where action = 'generated' and detail->>'objectKey' in (${sql.join(batch.map((k) => sql`${k}`), sql`, `)})`,
    );
    const recorded = new Set(known.map((k) => k.key));
    for (const k of batch) if (!recorded.has(k)) orphans.push(k);
  }
  return {
    repair: options.repair,
    checked,
    damaged: damaged.length,
    damagedSample: damaged.slice(0, 20).map((d) => ({ applicantId: d.applicantId, reason: d.reason })),
    waitingChunksQueued: requeuedChunks,
    objectsScanned: keys.length,
    objectScanComplete: keys.length < scanLimit,
    orphanObjects: orphans.length,
    orphanSample: orphans.slice(0, 20),
  };
}

export async function cardEvidence(db: Db, applicantId: string) {
  const [card] = await db.select().from(admitCards).where(eq(admitCards.applicantId, applicantId));
  const history = await db.select().from(cardAudit).where(eq(cardAudit.applicantId, applicantId)).orderBy(asc(cardAudit.id));
  return { card: card ?? null, history };
}
