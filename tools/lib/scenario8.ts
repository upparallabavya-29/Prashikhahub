/**
 * Scenario 8: sheets the machine could not read go to a review queue for people, and the rest of scoring
 * does not wait for them unless it must.
 *
 * DECISION (see docs/solution.md): scoring never waits, because one sheet's score depends only on its own
 * answers and the key. Normalisation and publication DO wait, because every candidate's normalised mark and
 * rank depend on the shift mean and standard deviation, which include every sheet. Publishing without the
 * unread sheets would change everyone's marks later, which invariant 6 forbids.
 */
import { expectedNormalised, expectedQuarters } from './scenario10';
import { evaluationBase, failureStatus, hubUpload, waitBatchIngested, waitScored } from './evaluation-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import { seededRandom } from '../../packages/shared/src/random';
import type { Check } from './scenario2';

export async function scenario8(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const n = options.scale ?? 150;
  const { seats, keys, releaseId } = await evaluationBase(platform, config, options.seed, n);
  const total = seats.length;
  const unreadableCount = Math.max(5, Math.round(total * 0.2));
  const batchId = `S8-${options.seed}`;

  const upload = await hubUpload(platform, options.seed, batchId, seats, keys, { unreadable: unreadableCount });
  const done = await waitBatchIngested(platform, batchId);
  check('the batch with unreadable sheets is ingested', upload.completed && (done.outcomes.unreadable ?? 0) === unreadableCount, JSON.stringify(done.outcomes));

  // 1. Scoring does not wait for the people.
  const readable = total - unreadableCount;
  const progress = await waitScored(platform, releaseId, readable);
  check('every readable sheet is scored while the unreadable ones wait for a person', progress.scored === readable && progress.blocking.unreadable === unreadableCount, `${progress.scored}/${readable} scored, ${progress.blocking.unreadable} in the review queue`);

  // 2. The queue holds exactly those sheets, and they are not scored.
  const queue = await platform.evaluation<{ sheets: { sheetId: string; applicantId: string }[] }>('expert', 'GET', '/api/review/sheets?status=unreadable');
  const queued = new Set(queue.sheets.map((s) => s.sheetId));
  const unreadableIds = upload.sheetIds.slice(0, unreadableCount);
  check('the review queue lists exactly the unreadable sheets', queue.sheets.length === unreadableCount && unreadableIds.every((id) => queued.has(id)), `${queue.sheets.length} queued`);

  // 3. Where scoring MUST wait: normalisation and publication.
  const early = await failureStatus(platform.evaluation('expert', 'POST', `/api/admin/releases/${releaseId}/normalise`));
  check('normalisation is refused while any sheet is still with a person', early === '409', `status ${early}`);
  const earlyPublish = await failureStatus(platform.evaluation('board', 'POST', `/api/admin/releases/${releaseId}/publish`, { publishAt: new Date(Date.now() + 3_600_000).toISOString(), reason: 'too early' }));
  check('publication is refused while any sheet is still with a person', earlyPublish === '409' || earlyPublish === '400', `status ${earlyPublish}`);

  // 4. People key in the answers; each resolved sheet is scored as soon as it is resolved.
  const random = seededRandom(options.seed * 7 + 3);
  const keyed = new Map<string, string>();
  const [first, ...rest] = unreadableIds;
  const keyIn = async (sheetId: string) => {
    const answers = Array.from({ length: 150 }, () => (random.next() < 0.08 ? '-' : 'ABCD'[random.int(0, 3)]!)).join('');
    keyed.set(sheetId, answers);
    await platform.evaluation('expert', 'POST', `/api/review/sheets/${sheetId}/resolve`, { answers });
  };
  await keyIn(first!);
  const afterOne = await waitScored(platform, releaseId, readable + 1);
  check('a resolved sheet is scored straight away, without waiting for the others', afterOne.scored === readable + 1 && afterOne.blocking.unreadable === unreadableCount - 1, `${afterOne.scored} scored, ${afterOne.blocking.unreadable} still queued`);
  const wrong = await failureStatus(platform.evaluation('expert', 'POST', `/api/review/sheets/${first}/resolve`, { answers: '-'.repeat(150) }));
  check('a sheet already resolved cannot be keyed a second time', wrong === '409', `status ${wrong}`);
  const notExpert = await failureStatus(platform.evaluation('helpdesk', 'POST', `/api/review/sheets/${rest[0]}/resolve`, { answers: '-'.repeat(150) }));
  check('only a subject expert may resolve a sheet', notExpert === '403', `status ${notExpert}`);
  for (const id of rest) await keyIn(id);
  const final = await waitScored(platform, releaseId, total);
  check('once every sheet is resolved the release is complete', final.complete && final.blocking.unreadable === 0 && final.scored === total, `${final.scored}/${total} scored`);
  const overview = await platform.evaluation<{ scores: number }>('controller', 'GET', '/api/admin/overview');
  check('each sheet was scored exactly once', overview.scores === total, `${overview.scores} scores for ${total} sheets`);

  // 5. Normalisation now succeeds and uses the keyed sheets, checked against an independent calculation.
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${releaseId}/normalise`);
  const answerOf = (sheetId: string) => keyed.get(sheetId) ?? upload.answers[sheetId]!;
  const raws = seats.map((s, i) => expectedQuarters(answerOf(upload.sheetIds[i]!), keys[s.shift]!) / 4);
  const norm = expectedNormalised(seats.map((s, i) => ({ shift: s.shift, raw: raws[i]! })));
  const { rows } = await platform.evaluation<{ rows: { applicant_id: string; raw_marks: string; normalised: string }[] }>('controller', 'GET', `/api/admin/merit?releaseId=${releaseId}&limit=1000`);
  const byApplicant = new Map(rows.map((r) => [r.applicant_id, r]));
  const bad = seats.filter((s, i) => {
    const r = byApplicant.get(s.applicantId);
    return !r || Number(r.raw_marks) !== raws[i] || Math.abs(Number(r.normalised) - norm[i]!) > 0.0100001;
  });
  check('the merit list includes every candidate, keyed sheets too, with marks matching an independent calculation', rows.length === Math.min(total, 1000) && bad.length === 0, `${rows.length} ranked, ${bad.length} differ`);

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 8,
    seed: options.seed,
    sheets: total,
    unreadable: unreadableCount,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : total >= 900_000 ? 'PASSED at full scale' : `checks passed at ${total} sheets (${unreadableCount} unreadable); the brief's 3,000 unreadable among 9 lakh not run`,
    invariants: {
      '6 published only when every sheet is scored against the final key': 'checked: normalisation and publication refused while sheets were with a person',
      '4 no sheet lost or scored twice': checks.filter((c) => c.name.includes('exactly once')).every((c) => c.passed) ? 'checked: holds' : 'checked: VIOLATED',
      '1-3, 5, 7-10': 'not checked by this scenario',
    },
  };
}

