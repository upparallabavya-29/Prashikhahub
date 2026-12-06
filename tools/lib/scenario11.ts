/**
 * Scenario 11: a scoring worker crashes halfway through re-scoring every sheet. After the restart the run
 * finishes with no sheet skipped and none scored twice under the same key, and the recomputed marks are right.
 *
 * The brief's 3 lakh sheets are scaled down; the crash is armed to fire in the middle of the work. Scores are
 * written in batches and a repeated message skips what is already scored, so the restarted worker only does
 * the rest. The expected marks are worked out here by an independent scorer.
 */
import { expectedNormalised, expectedQuarters } from './scenario10';
import { evaluationBase, hubUpload, waitBatchIngested, waitScored } from './evaluation-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import type { Check } from './scenario2';

export async function scenario11(config: PlatformConfig, options: { seed: number; scale?: number; scoringBatch?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const n = options.scale ?? 1000;
  const batch = options.scoringBatch ?? 500;
  const { seats, keys, keyIds, releaseId: release1 } = await evaluationBase(platform, config, options.seed, n);
  const total = seats.length;
  const batchId = `S11-${options.seed}`;

  const upload = await hubUpload(platform, options.seed, batchId, seats, keys);
  await waitBatchIngested(platform, batchId);
  await waitScored(platform, release1, total);
  const before = await platform.evaluation<{ scores: number }>('controller', 'GET', '/api/admin/overview');
  check('the first release scored every sheet once', upload.completed && before.scores === total, `${before.scores}/${total}`);

  // A corrected key for all three papers: every sheet has to be scored again.
  const v2: Record<number, string[]> = {};
  const keyIds2: Record<number, number> = {};
  for (const shift of [1, 2, 3]) {
    v2[shift] = [...keys[shift]!];
    for (const q of [3, 40 + shift, 99]) v2[shift]![q] = 'ABCD'[('ABCD'.indexOf(keys[shift]![q]![0]!) + 1) % 4]!;
    keyIds2[shift] = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift, answers: v2[shift], reason: 'corrected key for every paper' })).id;
  }
  void keyIds;

  // The worker is killed in the middle of the rescoring.
  const passes = Math.ceil(total / batch);
  const killAt = Math.max(2, Math.ceil(passes / 2));
  await platform.evaluation('controller', 'POST', '/api/admin/chaos', { name: 'scoring', after: killAt });
  const release2 = (await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', { label: 'corrected', reason: 'corrected key for every paper', keys: keyIds2 })).releaseId;
  config.log(`rescoring ${total} sheets in ${passes} passes; the worker will be killed at pass ${killAt}`);
  const finished = await waitScored(platform, release2, total);
  const armed = await platform.evaluation<{ armed: string | null }>('controller', 'GET', '/api/admin/chaos/scoring');
  check('the worker really was killed during the rescoring', armed.armed === null, armed.armed === null ? 'kill fired and cleared' : `still armed: ${armed.armed}`);
  check('after the restart every sheet is scored under the corrected key', finished.scored === total && finished.complete, `${finished.scored}/${total}`);

  const after = await platform.evaluation<{ scores: number }>('controller', 'GET', '/api/admin/overview');
  check('no sheet was scored twice under the same key: scores = first release + rescoring', after.scores === 2 * total, `${after.scores} scores = 2 x ${total}`);
  const sheetCheck = await platform.evaluation<{ found: number; maxScoresPerSheet: number }>('controller', 'POST', '/api/admin/sheets/check', { sheetIds: upload.sheetIds.slice(0, 5000) });
  check('every sheet is on record and has exactly one score per key version', sheetCheck.found === Math.min(total, 5000) && sheetCheck.maxScoresPerSheet === 2, `max ${sheetCheck.maxScoresPerSheet} scores per sheet (two key versions)`);

  // Normalise and compare every candidate with the independent calculation.
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${release2}/normalise`);
  const raws = seats.map((s, i) => expectedQuarters(upload.answers[upload.sheetIds[i]!]!, v2[s.shift]!) / 4);
  const norm = expectedNormalised(seats.map((s, i) => ({ shift: s.shift, raw: raws[i]! })));
  const { rows } = await platform.evaluation<{ rows: { applicant_id: string; raw_marks: string; normalised: string }[] }>('controller', 'GET', `/api/admin/merit?releaseId=${release2}&limit=1000`);
  const byApplicant = new Map(rows.map((r) => [r.applicant_id, r]));
  const wrong = seats.filter((s, i) => {
    const r = byApplicant.get(s.applicantId);
    return !r || Number(r.raw_marks) !== raws[i] || Math.abs(Number(r.normalised) - norm[i]!) > 0.0100001;
  });
  check('marks after the crash equal an independent calculation', rows.length === Math.min(total, 1000) && wrong.length === 0, `${rows.length} compared, ${wrong.length} differ`);

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 11,
    seed: options.seed,
    sheets: total,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : total >= 300_000 ? 'PASSED at the brief\'s scale (3 lakh)' : `checks passed at ${total} sheets; the brief's 3 lakh not run. The "kill" is a thrown fault with redelivery in the in-process stack, and a real process exit on the Compose stack`,
    invariants: {
      '4 no sheet lost or scored twice': checks.filter((c) => c.name.includes('twice') || c.name.includes('exactly one')).every((c) => c.passed) ? 'checked: holds' : 'checked: VIOLATED',
      '5 marks traceable to key version': 'checked in scenario 10',
      '1-3, 6-10': 'not checked by this scenario',
    },
  };
}
