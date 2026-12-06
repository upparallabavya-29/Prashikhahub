/**
 * Invariant 4 (no answer sheet is lost, or scored twice, however many times it is uploaded) under random sequences
 * of actions, not hand-picked cases.
 *
 * A generated sequence mixes: uploads of batches that overlap, repeat or reuse an ID, uploads cut short and resumed,
 * ingestion (also attempted and abandoned), sheets that are unreadable, damaged or re-read differently, a person
 * keying in an unreadable sheet, new key releases, and scoring that is killed halfway and run again. A small model of
 * the rules (written here, not taken from the service) is advanced alongside the real service functions on a real
 * database. At the end every batch that was completed is ingested and the latest release scored, and then:
 *   - every sheet of every completed batch is on record exactly once, with the status and answers the model expects;
 *   - every score the service holds is one the model says must exist, once, and equals an independent scorer;
 *   - no sheet that should be scored under the latest release is missing a score.
 */
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError } from '../../../packages/shared/src/http';
import { memoryObjectStore } from '../../../packages/shared/src/objectstore';
import { makePng } from '../../../packages/shared/src/png';
import { createTestDb } from '../../../packages/shared/src/testing';
import { expectedQuarters } from '../../../tools/lib/scenario10';
import { completeBatch, ingestBatch, openBatch, partKey, receivePart, resolveSheet, sha256 } from '../src/ingest';
import { addKey, createRelease } from '../src/keys';
import { answerKeys, scores, sheets, subjects, scanBatches } from '../src/schema';
import { scoreRange } from '../src/scoring-service';

process.env.SCORING_BATCH_SIZE = '2';

/** How often the random sequences actually reached each situation, so a property that never bites cannot pass quietly. */
const reached = { new: 0, duplicate: 0, replaced: 0, conflict: 0, resumedUpload: 0, repeatedUpload: 0, reusedBatchId: 0, abandonedIngest: 0, killedScoring: 0, rescored: 0, keyed: 0, scoreActions: 0, scoredSomething: 0 };

const PEOPLE = [
  { id: 'P1', shift: 1 },
  { id: 'P2', shift: 2 },
  { id: 'P3', shift: 3 },
  { id: 'P4', shift: 1 },
];
const sheetIdOf = (person: number) => `SH-${PEOPLE[person]!.id}`;

type Variant = { kind: 'good'; salt: number } | { kind: 'unreadable' } | { kind: 'corrupt' };
interface Item {
  person: number;
  variant: Variant;
}
type Action =
  | { t: 'upload'; batch: number; alt: number; stopAfter: number | null; complete: boolean }
  | { t: 'ingest'; pick: number; unknown: boolean; abandon: boolean }
  | { t: 'newRelease'; salts: (number | null)[] }
  | { t: 'score'; release: number; kill: boolean }
  | { t: 'key'; person: number; salt: number };

const answersFor = (person: number, salt: number) => {
  let x = (person + 1) * 7919 + salt * 104729;
  return Array.from({ length: 150 }, () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return 'ABCD-'[x % 5]!;
  }).join('');
};
const keyFor = (shift: number, salt: number) => {
  let x = shift * 6007 + salt * 7919;
  return Array.from({ length: 150 }, () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return 'ABCD'[x % 4]!;
  });
};

/** What a variant puts on the wire, and what the service must conclude from it. */
function contentOf(person: number, variant: Variant) {
  const { id, shift } = PEOPLE[person]!;
  const colour = (n: number): [number, number, number] => [(n * 37) & 255, (n * 91) & 255, (n * 53) & 255];
  if (variant.kind === 'corrupt') {
    const image = Buffer.from(`this is not an image ${id}`);
    const omr = Buffer.from(JSON.stringify({ applicantId: id, shift, readable: true, answers: answersFor(person, 0) }));
    return { image, omr, answers: null as string | null, status: 'corrupt' as const };
  }
  if (variant.kind === 'unreadable') {
    const image = makePng(8, 8, () => colour(person + 50));
    const omr = Buffer.from(JSON.stringify({ applicantId: id, shift, readable: false, answers: null }));
    return { image, omr, answers: null as string | null, status: 'unreadable' as const };
  }
  const answers = answersFor(person, variant.salt);
  const image = makePng(8, 8, () => colour(person * 3 + variant.salt));
  const omr = Buffer.from(JSON.stringify({ applicantId: id, shift, readable: true, answers }));
  return { image, omr, answers: answers as string | null, status: 'ingested' as const };
}

interface ModelSheet {
  ordinal: number;
  status: 'ingested' | 'resolved' | 'unreadable' | 'corrupt';
  answers: string | null;
  imageSha: string;
}
interface ModelBatch {
  items: Item[];
  status: 'open' | 'uploaded' | 'ingested';
  parts: Set<string>;
}

const variantArb: fc.Arbitrary<Variant> = fc.oneof(
  { weight: 5, arbitrary: fc.integer({ min: 0, max: 1 }).map((salt): Variant => ({ kind: 'good', salt })) },
  { weight: 2, arbitrary: fc.constant<Variant>({ kind: 'unreadable' }) },
  { weight: 1, arbitrary: fc.constant<Variant>({ kind: 'corrupt' }) },
);
const itemsArb = fc
  .uniqueArray(fc.integer({ min: 0, max: PEOPLE.length - 1 }), { minLength: 1, maxLength: PEOPLE.length })
  .chain((people) => fc.tuple(...people.map((person) => variantArb.map((variant): Item => ({ person, variant })))));
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  // Mostly the usual contents of a batch, sometimes a different set under the same ID, which the service must refuse.
  { weight: 7, arbitrary: fc.record({ t: fc.constant('upload' as const), batch: fc.integer({ min: 0, max: 3 }), alt: fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.constant(1) }), stopAfter: fc.option(fc.integer({ min: 0, max: 6 }), { nil: null, freq: 4 }), complete: fc.oneof({ weight: 3, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }) }) },
  { weight: 7, arbitrary: fc.record({ t: fc.constant('ingest' as const), pick: fc.nat(9), unknown: fc.oneof({ weight: 1, arbitrary: fc.constant(true) }, { weight: 9, arbitrary: fc.constant(false) }), abandon: fc.oneof({ weight: 1, arbitrary: fc.constant(true) }, { weight: 4, arbitrary: fc.constant(false) }) }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant('newRelease' as const), salts: fc.array(fc.option(fc.integer({ min: 0, max: 2 }), { nil: null }), { minLength: 3, maxLength: 3 }) }) },
  { weight: 5, arbitrary: fc.record({ t: fc.constant('score' as const), release: fc.integer({ min: 0, max: 5 }), kill: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('key' as const), person: fc.integer({ min: 0, max: PEOPLE.length - 1 }), salt: fc.integer({ min: 0, max: 1 }) }) },
);

describe('invariant 4: no sheet is lost or scored twice, under random sequences of uploads, repeats, crashes and rescoring', () => {
  let ctx: Awaited<ReturnType<typeof createTestDb>>;
  const store = memoryObjectStore();
  beforeAll(async () => {
    ctx = await createTestDb(fileURLToPath(new URL('../migrations', import.meta.url)));
    await ctx.db.insert(subjects).values(PEOPLE.map((p) => ({ applicantId: p.id, shift: p.shift, centre: 'C1', fullName: p.id, dateOfBirth: '2000-01-01' })));
  }, 120_000);
  afterAll(() => ctx.close());

  async function reset() {
    await ctx.db.execute(sql`truncate table scores, sheets, scan_outcomes, scan_parts, scan_batches, release_results, release_stats, key_release_items, key_releases, answer_keys, audit_log, outbox, inbox restart identity cascade`);
  }

  async function run(catalogue: Item[][][], actions: Action[]) {
    await reset();
    const db = ctx.db;
    // ---- the model: the rules as they are written in the brief and the service's documentation ----
    const batches = new Map<number, ModelBatch>();
    const model = new Map<string, ModelSheet>();
    let nextOrdinal = 1;
    const releases: { keys: Record<number, number> }[] = [];
    const keyBodies = new Map<number, string[]>();
    const latestKey: Record<number, number> = {};
    const modelScores = new Map<string, Set<number>>(); // sheetId -> key ids it is scored under
    const completed = new Set<number>();

    const partsOf = (items: Item[]) => items.flatMap((i) => [`${sheetIdOf(i.person)}/image`, `${sheetIdOf(i.person)}/omr`]);
    const sameItems = (a: Item[], b: Item[]) => JSON.stringify([...a].sort((x, y) => x.person - y.person)) === JSON.stringify([...b].sort((x, y) => x.person - y.person));
    const scoreable = (s: ModelSheet) => (s.status === 'ingested' || s.status === 'resolved') && s.answers !== null;

    for (const action of actions) {
      if (action.t === 'upload') {
        const batchId = `B${action.batch}`;
        const items = catalogue[action.batch]![action.alt]!;
        const known = batches.get(action.batch);
        if (known && !sameItems(known.items, items)) {
          await expect(openBatch(db, 'hub-1', batchId, manifestOf(items))).rejects.toThrow(HttpError); // an ID may not be reused with other contents
          reached.reusedBatchId += 1;
          continue;
        }
        await openBatch(db, 'hub-1', batchId, manifestOf(items));
        if (known) reached.repeatedUpload += 1;
        if (known && known.parts.size > 0 && known.status === 'open') reached.resumedUpload += 1;
        const batch = known ?? { items: items, status: 'open' as const, parts: new Set<string>() };
        batches.set(action.batch, batch);
        const toSend = action.stopAfter === null ? partsOf(items) : partsOf(items).slice(0, action.stopAfter);
        for (const part of toSend) {
          const [sheetId, kind] = part.split('/') as [string, 'image' | 'omr'];
          const item = items.find((i) => sheetIdOf(i.person) === sheetId)!;
          const c = contentOf(item.person, item.variant);
          await receivePart(db, store, batchId, sheetId, kind, kind === 'image' ? c.image : c.omr);
          batch.parts.add(part);
        }
        if (action.complete) {
          const missing = partsOf(batch.items).some((p) => !batch.parts.has(p));
          if (missing) await expect(completeBatch(db, batchId)).rejects.toThrow(HttpError);
          else {
            await completeBatch(db, batchId);
            if (batch.status === 'open') batch.status = 'uploaded';
            completed.add(action.batch);
          }
        }
      } else if (action.t === 'ingest') {
        const target = action.unknown || batches.size === 0 ? 9 : [...batches.keys()][action.pick % batches.size]!;
        const batchId = `B${target}`;
        const batch = batches.get(target);
        if (!batch) {
          await expect(ingestBatch(db, store, batchId)).rejects.toThrow(HttpError);
          continue;
        }
        if (batch.status === 'open') {
          await expect(ingestBatch(db, store, batchId)).rejects.toThrow(HttpError);
          continue;
        }
        if (action.abandon && batch.status === 'uploaded') {
          await expect(ingestBatch(db, store, batchId, { beforeGroup: async () => void (() => { throw new Error('worker killed'); })() })).rejects.toThrow('worker killed');
          reached.abandonedIngest += 1;
          continue; // nothing was written; the batch is still waiting
        }
        await ingestBatch(db, store, batchId);
        if (batch.status === 'uploaded') {
          for (const item of batch.items) ingestInModel(model, item, () => nextOrdinal++);
          batch.status = 'ingested';
        }
      } else if (action.t === 'key') {
        const body = keyFor(PEOPLE[action.person]!.shift, action.salt + 10);
        const added = await addKey(db, 'expert', PEOPLE[action.person]!.shift, body, 'a corrected key');
        keyBodies.set(added.id, body);
        latestKey[PEOPLE[action.person]!.shift] = added.id;
      } else if (action.t === 'newRelease') {
        const keys: Record<number, number> = {};
        for (const shift of [1, 2, 3]) {
          const salt = action.salts[shift - 1];
          if (salt !== null && salt !== undefined) {
            const body = keyFor(shift, salt);
            const added = await addKey(db, 'expert', shift, body, 'release key');
            keyBodies.set(added.id, body);
            latestKey[shift] = added.id;
          }
          if (latestKey[shift] === undefined) {
            const body = keyFor(shift, 0);
            const added = await addKey(db, 'expert', shift, body, 'first key');
            keyBodies.set(added.id, body);
            latestKey[shift] = added.id;
          }
          keys[shift] = latestKey[shift]!;
        }
        await createRelease(db, 'expert', { label: `r${releases.length + 1}`, reason: 'test', keys: keys as Record<1 | 2 | 3, number> });
        releases.push({ keys });
      } else if (action.t === 'score') {
        if (releases.length === 0) continue;
        const index = action.release % releases.length;
        const release = releases[index]!;
        const todo = [...model.entries()]
          .filter(([id, s]) => scoreable(s) && !modelScores.get(id)?.has(release.keys[PEOPLE.find((p) => sheetIdOf(PEOPLE.indexOf(p)) === id)!.shift]!))
          .sort((a, b) => a[1].ordinal - b[1].ordinal);
        const hooks = { beforeBatch: async (done: number) => void (action.kill && done >= 2 && (() => { throw new Error('worker killed'); })()) };
        reached.scoreActions += 1;
        if (todo.length > 0) reached.scoredSomething += 1;
        const killed = action.kill && todo.length >= 2;
        if (killed) reached.killedScoring += 1;
        if (modelScores.size > 0 && [...modelScores.values()].some((k) => k.size > 0) && todo.some(([id]) => (modelScores.get(id)?.size ?? 0) > 0)) reached.rescored += 1;
        if (killed) await expect(scoreRange(db, index + 1, 0, 1_000_000, hooks)).rejects.toThrow('worker killed');
        else await scoreRange(db, index + 1, 0, 1_000_000, hooks);
        for (const [id] of killed ? todo.slice(0, 2) : todo) {
          const shift = PEOPLE.find((p) => sheetIdOf(PEOPLE.indexOf(p)) === id)!.shift;
          modelScores.set(id, new Set([...(modelScores.get(id) ?? []), release.keys[shift]!]));
        }
      }
      // After every step the real batches are in the state the model expects.
      const real = await db.select({ batchId: scanBatches.batchId, status: scanBatches.status }).from(scanBatches);
      for (const r of real) expect(r.status, `batch ${r.batchId}`).toBe(batches.get(Number(r.batchId.slice(1)))!.status);
      expect(real.length).toBe(batches.size);
    }

    // ---- the end: everything completed is ingested, the newest release scored; the person keys in one more sheet ----
    for (const [number, batch] of batches) {
      if (batch.status === 'uploaded') {
        await ingestBatch(db, store, `B${number}`);
        for (const item of batch.items) ingestInModel(model, item, () => nextOrdinal++);
        batch.status = 'ingested';
      }
    }
    const unreadable = [...model.entries()].find(([, s]) => s.status === 'unreadable');
    if (unreadable) {
      const keyed = answersFor(0, 99);
      await resolveSheet(db, 'expert', unreadable[0], keyed);
      reached.keyed += 1;
      unreadable[1].status = 'resolved';
      unreadable[1].answers = keyed;
    }
    if (releases.length > 0) {
      const latest = releases[releases.length - 1]!;
      await scoreRange(db, releases.length, 0, 1_000_000);
      for (const [id, s] of model) {
        if (!scoreable(s)) continue;
        const shift = PEOPLE.find((p) => sheetIdOf(PEOPLE.indexOf(p)) === id)!.shift;
        modelScores.set(id, new Set([...(modelScores.get(id) ?? []), latest.keys[shift]!]));
      }
    }

    // ---- invariant checks ----
    const onRecord = await db.select().from(sheets);
    const wanted = new Set([...completed].flatMap((b) => batches.get(b)!.items.map((i) => sheetIdOf(i.person))));
    for (const id of wanted) expect(onRecord.filter((r) => r.sheetId === id), `sheet ${id} must be on record exactly once`).toHaveLength(1);
    expect(onRecord.map((r) => r.sheetId).sort()).toEqual([...model.keys()].sort());
    for (const r of onRecord) {
      const m = model.get(r.sheetId)!;
      expect({ status: r.status, answers: r.answers, image: r.imageSha256 }, `sheet ${r.sheetId}`).toEqual({ status: m.status, answers: m.answers, image: m.imageSha });
    }
    const held = await db.select().from(scores);
    const seen = new Set<string>();
    for (const sc of held) {
      const key = `${sc.sheetId}/${sc.answerKeyId}`;
      expect(seen.has(key), `sheet scored twice under one key: ${key}`).toBe(false);
      seen.add(key);
      expect(modelScores.get(sc.sheetId)?.has(sc.answerKeyId), `a score the model did not expect: ${key}`).toBe(true);
      const sheet = model.get(sc.sheetId)!;
      expect(sc.quarters, `marks of ${key}`).toBe(expectedQuarters(sheet.answers!, keyBodies.get(sc.answerKeyId)!));
    }
    const expectedCount = [...modelScores.values()].reduce((a, b) => a + b.size, 0);
    expect(held.length, 'every sheet that must be scored is scored, once per key').toBe(expectedCount);
    void answerKeys;
  }

  const manifestOf = (items: Item[]) =>
    items.map((i) => {
      const c = contentOf(i.person, i.variant);
      return { sheetId: sheetIdOf(i.person), imageSha256: sha256(c.image), imageBytes: c.image.length, omrSha256: sha256(c.omr), omrBytes: c.omr.length };
    });

  function ingestInModel(model: Map<string, ModelSheet>, item: Item, nextOrdinal: () => number) {
    const id = sheetIdOf(item.person);
    const c = contentOf(item.person, item.variant);
    const imageSha = sha256(c.image);
    const existing = model.get(id);
    if (!existing) {
      reached.new += 1;
      model.set(id, { ordinal: nextOrdinal(), status: c.status, answers: c.answers, imageSha });
    } else if (existing.imageSha === imageSha && existing.answers === c.answers) {
      reached.duplicate += 1; // the same sheet again: nothing happens
    } else if ((existing.status === 'corrupt' || existing.status === 'unreadable') && c.status === 'ingested') {
      reached.replaced += 1;
      existing.status = 'ingested';
      existing.answers = c.answers;
      existing.imageSha = imageSha;
    } else {
      reached.conflict += 1; // anything else is a conflict: the first good record stands
    }
    void partKey;
  }

  it('holds for any sequence of actions', async () => {
    const catalogueArb = fc.array(fc.tuple(itemsArb, itemsArb), { minLength: 4, maxLength: 4 }).map((pairs) => pairs.map(([a, b]) => [a, b]));
    await fc.assert(fc.asyncProperty(catalogueArb, fc.array(actionArb, { minLength: 4, maxLength: 28 }), async (catalogue, actions) => run(catalogue, actions)), {
      numRuns: 150,
    });
    console.log(`random sequences reached: ${JSON.stringify(reached)}`);
    for (const [name, count] of Object.entries(reached)) expect(count, `the random sequences never reached "${name}"`).toBeGreaterThan(0);
  }, 600_000);
});
