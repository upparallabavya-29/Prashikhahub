/**
 * Scenario 7: a hub's upload breaks halfway and resumes; another hub uploads the same batch twice.
 * Also: files damaged in transit, the same sheets under a second batch ID, and an ingestion
 * worker killed halfway. Afterwards no sheet is lost, none is recorded twice and none is scored twice.
 */
import { connectPlatform, type PlatformConfig } from './platform';
import { preparePopulation, randomKey, type Seat } from './population';
import type { Check } from './scenario2';

interface BatchStatus {
  status: string;
  sheets: number;
  partsExpected: number;
  partsReceived: number;
  missingCount: number;
  outcomes: Record<string, number>;
}
interface Upload {
  sent: number;
  rejected: number;
  interrupted: boolean;
  completed: boolean;
}
interface Check2 {
  requested: number;
  found: number;
  missing: string[];
  byStatus: Record<string, number>;
  maxScoresPerSheet: number;
}

export async function scenario7(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const people = options.scale ?? 260;
  const { seats } = await preparePopulation(platform, config, options.seed, people);
  const keys = Object.fromEntries([1, 2, 3].map((shift) => [shift, randomKey(options.seed, shift)]));
  const keyIds: Record<number, number> = {};
  for (const shift of [1, 2, 3]) {
    keyIds[shift] = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift, answers: keys[shift], reason: 'provisional key' })).id;
  }
  const release = await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', { label: 'provisional', reason: 'provisional key', keys: keyIds });

  const prefix = `S7-${options.seed}`;
  const slice = (from: number, to: number): Seat[] => seats.slice(from, to);
  const generate = (batchId: string, group: Seat[], extra: object = {}, sheetPrefix = batchId) =>
    platform.hub<{ sheetIds: string[] }>('POST', '/control/generate', {
      batchId,
      seed: options.seed,
      keys,
      sheets: group.map((s, i) => ({ applicantId: s.applicantId, shift: s.shift, sheetId: `${sheetPrefix}-${String(i).padStart(4, '0')}` })),
      ...extra,
    });
  const upload = (batchId: string, extra: object = {}) => platform.hub<Upload>('POST', '/control/upload', { batchId, ...extra });
  const status = (batchId: string) => platform.evaluation<BatchStatus>('hub', 'GET', `/api/hub/batches/${batchId}`);
  const ingested = (batchId: string) =>
    platform.until(`batch ${batchId} to be ingested`, async () => ((await status(batchId)).status === 'ingested' ? await status(batchId) : undefined));
  const sheetsCheck = (sheetIds: string[]) => platform.evaluation<Check2>('controller', 'POST', '/api/admin/sheets/check', { sheetIds });
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });

  // 1. Hub A: the connection drops after 25 files, then it resumes.
  const groupA = slice(0, 40);
  const a = await generate(`${prefix}-A`, groupA);
  const firstTry = await upload(`${prefix}-A`, { breakAfterParts: 25 });
  const midway = await status(`${prefix}-A`);
  check('an interrupted upload stays open and nothing is ingested yet', firstTry.interrupted && midway.status === 'open' && midway.partsReceived === 25 && (await sheetsCheck(a.sheetIds)).found === 0, `${midway.partsReceived}/${midway.partsExpected} files, status ${midway.status}`);
  const resumed = await upload(`${prefix}-A`);
  check('the resumed upload sends only the missing files', resumed.sent === midway.partsExpected - 25 && resumed.completed, `sent ${resumed.sent} of ${midway.partsExpected}`);
  const doneA = await ingested(`${prefix}-A`);
  const foundA = await sheetsCheck(a.sheetIds);
  check('every sheet of the resumed batch is on record once', foundA.found === 40 && foundA.missing.length === 0 && doneA.outcomes.new === 40, JSON.stringify(doneA.outcomes));

  // 2. Hub B sends the same batch again, twice over, then the same sheets under a new batch ID.
  const again = await upload(`${prefix}-A`);
  const againOpen = await platform.hub<Upload>('POST', '/control/upload', { batchId: `${prefix}-A`, resume: false });
  const afterAgain = await status(`${prefix}-A`);
  check('sending a finished batch again changes nothing', again.sent === 0 && afterAgain.status === 'ingested' && afterAgain.partsReceived === 80 && againOpen.completed, `resumed sent ${again.sent}, full resend completed=${againOpen.completed}`);
  await generate(`${prefix}-A2`, groupA, {}, `${prefix}-A`);
  await upload(`${prefix}-A2`);
  const doneA2 = await ingested(`${prefix}-A2`);
  check('the same sheets under a second batch ID are recognised as duplicates', doneA2.outcomes.duplicate === 40 && !doneA2.outcomes.new, JSON.stringify(doneA2.outcomes));

  // 3. Files damaged in transit are rejected and resent.
  const groupB = slice(40, 70);
  const b = await generate(`${prefix}-B`, groupB);
  const damaged = await upload(`${prefix}-B`, { damageInTransit: 4 });
  check('damaged files are rejected by checksum and resent', damaged.rejected === 4 && damaged.completed, `rejected ${damaged.rejected}`);
  await ingested(`${prefix}-B`);

  // 4. An ingestion worker is killed after its first group of 100 sheets.
  const groupC = slice(70, Math.min(seats.length, 70 + 160));
  const c = await generate(`${prefix}-C`, groupC);
  await platform.evaluation('controller', 'POST', '/api/admin/chaos', { name: 'ingest', after: 2 });
  await upload(`${prefix}-C`);
  const doneC = await ingested(`${prefix}-C`);
  const foundC = await sheetsCheck(c.sheetIds);
  check('a killed ingestion worker loses and repeats nothing', foundC.found === groupC.length && doneC.outcomes.new === groupC.length, `${foundC.found}/${groupC.length} on record; ${JSON.stringify(doneC.outcomes)}`);

  // 5. Scoring catches up and nobody is scored twice.
  const allIds = [...a.sheetIds, ...b.sheetIds, ...c.sheetIds];
  const progress = await platform.until('every sheet to be scored', async () => {
    const detail = await platform.evaluation<{ progress: { scoreable: number; scored: number; complete: boolean } }>('controller', 'GET', `/api/admin/releases/${release.releaseId}`);
    return detail.progress.scored === allIds.length ? detail.progress : undefined;
  });
  const finalCheck = await sheetsCheck(allIds);
  check('no sheet is lost', finalCheck.found === allIds.length && finalCheck.missing.length === 0, `${finalCheck.found}/${allIds.length}`);
  check('no sheet is scored twice', finalCheck.maxScoresPerSheet === 1 && progress.scored === allIds.length, `max scores per sheet ${finalCheck.maxScoresPerSheet}`);
  const overview = await platform.evaluation<{ sheets: Record<string, number>; scores: number }>('controller', 'GET', '/api/admin/overview');
  check('the number of sheets and scores matches the distinct sheets sent', (overview.sheets.ingested ?? 0) === allIds.length && overview.scores === allIds.length, JSON.stringify({ sheets: overview.sheets, scores: overview.scores }));

  const ok = checks.every((c2) => c2.passed);
  return {
    scenario: 7,
    seed: options.seed,
    sheets: allIds.length,
    checks,
    ok,
    verdict: ok ? 'all scenario 7 checks passed in this environment' : 'FAILED',
    invariants: {
      '4 no sheet lost or scored twice': checks.slice(-3).every((x) => x.passed) ? 'checked: holds' : 'checked: VIOLATED',
      '1-3, 5-10': 'not checked by this scenario',
    },
  };
}
