/**
 * Scenario 16: a corrupt sheet image enters the queue. It does not block anything behind it, and someone is told.
 *
 * A batch contains truncated scans. The batches uploaded after it must be ingested and scored at once, the
 * corrupt sheets must be parked (not scored, not lost), an alert must reach the people who watch the audit
 * log, and the release must refuse to be normalised or published until a good rescan replaces them.
 */
import { evaluationBase, failureStatus, hubUpload, progressOf, waitBatchIngested, waitScored } from './evaluation-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import type { Check } from './scenario2';

export async function scenario16(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const n = options.scale ?? 120;
  const { seats, keys, releaseId } = await evaluationBase(platform, config, options.seed, n);
  const prefix = `S16-${options.seed}`;
  const total = seats.length;
  const corruptCount = 3;
  const first = seats.slice(0, Math.floor(total / 2));
  const second = seats.slice(Math.floor(total / 2));

  // The batch holding corrupt scans goes first; a healthy batch is uploaded straight after it.
  const bad = await hubUpload(platform, options.seed, `${prefix}-bad`, first, keys, { corrupt: corruptCount });
  const good = await hubUpload(platform, options.seed, `${prefix}-good`, second, keys);
  check('both uploads were accepted', bad.completed && good.completed, `bad batch ${bad.sheetIds.length} sheets, good batch ${good.sheetIds.length} sheets`);

  const badDone = await waitBatchIngested(platform, `${prefix}-bad`);
  await waitBatchIngested(platform, `${prefix}-good`);
  check('the batch with corrupt images is still ingested', (badDone.outcomes.corrupt ?? 0) === corruptCount && (badDone.outcomes.new ?? 0) === first.length - corruptCount, JSON.stringify(badDone.outcomes));

  // Nothing waits behind them: every readable sheet, in both batches, gets scored.
  const readable = total - corruptCount;
  const progress = await waitScored(platform, releaseId, readable);
  check('every readable sheet is scored without waiting for the corrupt ones', progress.scored === readable && progress.blocking.corrupt === corruptCount, `${progress.scored}/${readable} scored, ${progress.blocking.corrupt} corrupt parked`);

  // The corrupt sheets are parked where a person can find them, and are never scored.
  const queue = await platform.evaluation<{ sheets: { sheetId: string; note: string }[] }>('expert', 'GET', '/api/review/sheets?status=corrupt');
  const corruptIds = bad.sheetIds.slice(first.length - corruptCount);
  const parked = queue.sheets.filter((s) => corruptIds.includes(s.sheetId));
  check('the corrupt sheets are in the review queue with the reason', parked.length === corruptCount && parked.every((s) => s.note.includes('damaged')), parked.map((s) => s.note).join(' | ').slice(0, 160));
  const scoredCheck = await platform.evaluation<{ found: number; maxScoresPerSheet: number }>('controller', 'POST', '/api/admin/sheets/check', { sheetIds: corruptIds });
  check('no corrupt sheet is lost', scoredCheck.found === corruptCount, `${scoredCheck.found}/${corruptCount} on record`);

  // Someone is told.
  const alerts = await platform.evaluation<{ entries: { action: string; detail: { batchId?: string; sample?: { sheet_id: string }[] } }[] }>('controller', 'GET', '/api/admin/audit?level=alert');
  const alert = alerts.entries.find((e) => e.action === 'batch.needs-attention' && e.detail.batchId === `${prefix}-bad`);
  const named = new Set((alert?.detail.sample ?? []).map((s) => s.sheet_id));
  check('an alert names the batch and the corrupt sheets', !!alert && corruptIds.every((id) => named.has(id)), alert ? `alert lists ${named.size} sheets` : 'no alert found');
  const calm = alerts.entries.filter((e) => e.action === 'batch.needs-attention' && e.detail.batchId === `${prefix}-good`);
  check('the healthy batch raised no alert', calm.length === 0, `${calm.length} alerts`);

  // A person cannot "fix" a damaged image by keying answers, and the release cannot move on.
  const keyed = await failureStatus(platform.evaluation('expert', 'POST', `/api/review/sheets/${corruptIds[0]}/resolve`, { answers: '-'.repeat(150) }));
  check('a corrupt image cannot be resolved by keying answers', keyed === '409', `status ${keyed}`);
  const normalise = await failureStatus(platform.evaluation('expert', 'POST', `/api/admin/releases/${releaseId}/normalise`));
  check('normalisation is refused while a corrupt sheet is outstanding', normalise === '409', `status ${normalise}`);

  // The hub rescans the damaged sheets under the same IDs; the good copy replaces the parked one and is scored.
  const damaged = first.slice(first.length - corruptCount);
  await hubUpload(platform, options.seed, `${prefix}-rescan`, damaged, keys, { sheetIds: corruptIds });
  const rescanned = await waitBatchIngested(platform, `${prefix}-rescan`);
  check('a good rescan replaces each parked sheet', rescanned.outcomes.replaced === corruptCount, JSON.stringify(rescanned.outcomes));
  const final = await waitScored(platform, releaseId, total);
  check('after the rescan every sheet is scored once and nothing is outstanding', final.scored === total && final.complete && final.blocking.corrupt === 0, `${final.scored}/${total} scored, complete=${final.complete}`);
  const after = await platform.evaluation<{ found: number; maxScoresPerSheet: number }>('controller', 'POST', '/api/admin/sheets/check', { sheetIds: [...bad.sheetIds, ...good.sheetIds] });
  check('no sheet was lost or scored twice', after.found === total && after.maxScoresPerSheet === 1, `${after.found}/${total} on record, at most ${after.maxScoresPerSheet} score each`);
  const normalised = await failureStatus(platform.evaluation('expert', 'POST', `/api/admin/releases/${releaseId}/normalise`));
  check('the release can now be normalised', normalised === 'accepted', `status ${normalised}`);

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 16,
    seed: options.seed,
    sheets: total,
    checks,
    ok,
    verdict: ok ? 'all scenario 16 checks passed in this environment' : 'FAILED',
    invariants: {
      '4 no sheet lost or scored twice': checks.filter((c) => c.name.includes('lost') || c.name.includes('scored')).every((c) => c.passed) ? 'checked: holds' : 'checked: VIOLATED',
      '1-3, 5-10': 'not checked by this scenario',
    },
  };
}
