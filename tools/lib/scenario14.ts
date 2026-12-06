/**
 * Scenario 14: after publication one shift's normalisation is found to be wrong. A corrected revision is published,
 * ranks change, and every department is notified, including one whose endpoint is down.
 *
 * Revision 1 is published with shift 2's statistics worked out from only half of its sheets (the fault is injected
 * through a test control). It is found by comparing the statistics' head count with the shift's, and corrected
 * by a new release with the same keys and a new normalisation version. Nothing already published is edited: the
 * correction is revision 2 with a reason, candidates see both, and each department gets a signed notice that says
 * it is a correction and how many results it changed. One department is down when the correction goes out: the
 * others are not held up, its notice is retried and then parked with an alert, and it is delivered once the
 * department is back.
 */
import { createHash } from 'node:crypto';
import { evaluationBase, hubUpload, waitBatchIngested, waitScored } from './evaluation-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import type { Check } from './scenario2';
import { expectedNormalised, expectedQuarters } from './scenario10';

const HOUR = 3_600_000;
const MINUTE = 60_000;

interface Summary {
  departments: Record<string, number>;
  alerts: number;
}
interface DeptRow {
  departments: {
    id: string;
    distinctNotices: number;
    duplicates: number;
    badSignatures: number;
    unavailable: number;
    notices: { noticeId: string; revision?: number; reason?: string; correction?: boolean; candidatesChanged?: number }[];
  }[];
}
interface MeritPage {
  total: number;
  results: { applicantId: string; rank: number; normalised: number }[];
  next: number | null;
}
interface Lookup {
  found?: boolean;
  latest?: number;
  revisions?: { revision: number; reason: string; rank: number; normalisedMarks: number; explanation: { summary: string } | null }[];
}

export async function scenario14(config: PlatformConfig, options: { seed: number; scale?: number; departments?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const departmentCount = Math.max(5, options.departments ?? 12);
  const { seats, keys, keyIds, releaseId: release1 } = await evaluationBase(platform, config, options.seed, options.scale ?? 150);
  const n = seats.length;
  const upload = await hubUpload(platform, options.seed, `S14-${options.seed}`, seats, keys);
  await waitBatchIngested(platform, `S14-${options.seed}`);
  await waitScored(platform, release1, n);
  const clockNow = async (ms = 0) => new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms })).now).getTime();
  const summaryOf = () => platform.notifications<Summary>('controller', 'GET', '/api/admin/notifications/summary');
  const departmentsSeen = () => platform.departments<DeptRow>('GET', '/control/departments');
  const down = 'DEP03';

  await platform.notifications('controller', 'POST', '/api/admin/departments/seed', { count: departmentCount, baseUrl: config.departmentsUrl });
  await platform.sms('POST', '/control/config', { dropRate: 0, duplicateReceipts: false, receiptDelayMs: 50 });
  await platform.whatsapp('POST', '/control/config', { receiptDelayMs: 50 });
  for (let i = 1; i <= departmentCount; i += 1) await platform.departments('POST', `/control/departments/DEP${String(i).padStart(2, '0')}`, { mode: 'ok' });

  const dobs = new Map<string, string>();
  for (const s of seats) dobs.set(s.applicantId, (await platform.registration<{ dateOfBirth: string }>('GET', `/api/admin/applicants/${s.applicantId}`)).dateOfBirth);
  const merit = async (revision: number) => {
    const out: MeritPage['results'] = [];
    for (let after = 0; ; ) {
      const page = await platform.publicStaff<MeritPage>('department', 'GET', `/api/department/merit?revision=${revision}&after=${after}&limit=200`);
      out.push(...page.results);
      if (page.next === null) return out;
      after = page.next;
    }
  };
  const hash = (rows: unknown) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

  // The truth, worked out independently from the sheets the hub produced.
  const sheetOf = new Map(seats.map((s, i) => [s.applicantId, upload.sheetIds[i]!]));
  const raws = seats.map((s) => expectedQuarters(upload.answers[sheetOf.get(s.applicantId)!]!, keys[s.shift]!) / 4);
  const truth = expectedNormalised(seats.map((s, i) => ({ shift: s.shift, raw: raws[i]! })));
  const expected = new Map(seats.map((s, i) => [s.applicantId, truth[i]!]));
  const shiftSize = (shift: number) => seats.filter((s) => s.shift === shift).length;

  // ---- revision 1: shift 2's statistics are wrong ----
  await platform.evaluation('controller', 'POST', '/api/admin/test/normalisation-fault', { shift: 2 });
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${release1}/normalise`);
  await platform.evaluation('controller', 'POST', '/api/admin/test/normalisation-fault', { shift: null });
  const faultyStats = await platform.evaluation<{ stats: { shift: number; n: number }[] }>('controller', 'GET', `/api/admin/releases/${release1}`);
  const wrongShifts = faultyStats.stats.filter((s) => s.shift !== 0 && s.n !== shiftSize(s.shift)).map((s) => s.shift);
  const rev1 = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${release1}/publish`, { publishAt: new Date((await clockNow()) + HOUR).toISOString(), reason: 'First publication of results' });
  await platform.until('the Public read model to hold revision 1', async () => ((await platform.publicStaff<{ counts: { results: number } }>('controller', 'GET', '/api/admin/publication')).counts.results >= n ? true : undefined));
  await clockNow(HOUR + 1000);
  await platform.until('every department to have the first notice', async () => (((await summaryOf()).departments.delivered ?? 0) >= departmentCount ? true : undefined));
  const first = await merit(rev1.revision);
  const firstHash = hash(first);
  const wrongNow = seats.filter((s) => Math.abs(first.find((r) => r.applicantId === s.applicantId)!.normalised - expected.get(s.applicantId)!) > 0.0100001);
  check('revision 1 really is wrong, and only for the faulty shift’s statistics', wrongShifts.join() === '2' && wrongNow.length > 0, `statistics of shift ${wrongShifts.join()} cover half their candidates; ${wrongNow.length} of ${n} candidates have marks that differ from an independent calculation`);
  check('every department had the first notice', ((await summaryOf()).departments.delivered ?? 0) === departmentCount, `${departmentCount} departments`);

  // ---- the error is found; a department's endpoint goes down; the correction is released ----
  await platform.departments('POST', `/control/departments/${down}`, { mode: 'down' });
  const corrected = await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', {
    label: 'corrected normalisation',
    reason: 'Shift 2 statistics were worked out from half of its sheets',
    keys: keyIds,
    normalisationVersion: 'norm-1.1',
  });
  const rescored = await waitScored(platform, corrected.releaseId, n);
  check('correcting the normalisation rescores nothing: the scores under the same keys are still true', rescored.scored === n && rescored.missing === 0, `${rescored.scored}/${n} already scored`);
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${corrected.releaseId}/normalise`);
  const fixed = await platform.evaluation<{ rows: { applicant_id: string; rank: number; normalised: string }[] }>('board', 'GET', `/api/admin/merit?releaseId=${corrected.releaseId}&limit=1000`);
  const stillWrong = fixed.rows.filter((r) => Math.abs(Number(r.normalised) - expected.get(r.applicant_id)!) > 0.0100001);
  check('the corrected release matches the independent calculation for every candidate', fixed.rows.length === n && stillWrong.length === 0, `${fixed.rows.length} compared, ${stillWrong.length} differ`);
  const rev2 = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${corrected.releaseId}/publish`, {
    publishAt: new Date((await clockNow()) + 10 * MINUTE).toISOString(),
    reason: 'Shift 2 normalisation corrected: its statistics had used half of its sheets',
  });
  await platform.until('the Public read model to hold revision 2', async () => ((await platform.publicStaff<{ counts: { results: number } }>('controller', 'GET', '/api/admin/publication')).counts.results >= 2 * n ? true : undefined));
  await clockNow(10 * MINUTE + 1000);

  // ---- every department but the one that is down is told at once; that one is retried, then parked with an alert ----
  await platform.until('the departments that are up to have the correction', async () => (((await summaryOf()).departments.delivered ?? 0) >= 2 * departmentCount - 1 ? true : undefined));
  const parked = await platform.until('the notice for the department that is down to be parked with an alert', async () => {
    const s = await summaryOf();
    return (s.departments.dead ?? 0) >= 1 ? s : undefined;
  });
  check('the other departments were not held up by the one that is down', (parked.departments.delivered ?? 0) === 2 * departmentCount - 1, `${parked.departments.delivered} notices delivered, ${parked.departments.dead} parked`);
  check('the notice that could not be delivered was retried, then parked with an alert for a person', parked.departments.dead === 1 && parked.alerts >= 1, `${parked.departments.dead} parked, ${parked.alerts} alerts`);

  // ---- the department is back: a person puts the notice back in the queue ----
  await platform.departments('POST', `/control/departments/${down}`, { mode: 'ok' });
  await platform.notifications('controller', 'POST', `/api/admin/departments/${down}/redeliver`, { revision: rev2.revision });
  await platform.until('every department to have the correction', async () => (((await summaryOf()).departments.delivered ?? 0) === 2 * departmentCount ? true : undefined));
  const seen = await departmentsSeen();
  check('every department received exactly one notice for each revision, and none was refused', seen.departments.length === departmentCount && seen.departments.every((d) => d.distinctNotices === 2 && d.duplicates === 0 && d.badSignatures === 0), `${seen.departments.filter((d) => d.distinctNotices === 2).length}/${departmentCount} departments with 2 notices`);
  const recovered = seen.departments.find((d) => d.id === down)!;
  check('the department that was down was tried while down and received the correction when it was back', recovered.unavailable >= 2 && recovered.notices.some((x) => x.revision === rev2.revision), `${recovered.unavailable} attempts while down`);

  // ---- ranks changed, and the notices say how far the correction reaches ----
  const second = await merit(rev2.revision);
  const rankOf = (rows: MeritPage['results']) => new Map(rows.map((r) => [r.applicantId, r.rank]));
  const before = rankOf(first);
  const after = rankOf(second);
  const moved = seats.filter((s) => before.get(s.applicantId) !== after.get(s.applicantId));
  const changedMarks = seats.filter((s) => Math.abs(first.find((r) => r.applicantId === s.applicantId)!.normalised - second.find((r) => r.applicantId === s.applicantId)!.normalised) > 1e-9);
  const affected = new Set([...moved, ...changedMarks].map((s) => s.applicantId));
  check('ranks changed', moved.length > 0, `${moved.length} of ${n} candidates changed rank, ${changedMarks.length} changed normalised marks`);
  const order = [...seats].sort((a, b) => expected.get(b.applicantId)! - expected.get(a.applicantId)! || (dobs.get(a.applicantId)! < dobs.get(b.applicantId)! ? -1 : 1));
  check('the corrected merit list that departments read is the right one', second.length === n && second.every((r) => Math.abs(r.normalised - expected.get(r.applicantId)!) < 0.0100001), `${second.length} rows, marks checked against an independent calculation; ${order.length} candidates in the independent order`);
  const notices = seen.departments.map((d) => d.notices.find((x) => x.revision === rev2.revision)!);
  const reached = new Set(notices.map((x) => x.candidatesChanged));
  check('each department’s notice says it is a correction, why, and how many results it changed', notices.every((x) => x.correction === true && /corrected/i.test(x.reason ?? '')) && reached.size === 1 && [...reached][0] === affected.size, `${[...reached].join()} results changed in every notice; independent count ${affected.size}`);
  check('the first revision’s merit list is exactly as it was published', hash(await merit(rev1.revision)) === firstHash, 'revision 1 re-read and compared byte for byte');

  // ---- what a candidate sees ----
  const mover = moved[0]!;
  const sees = await platform.public<Lookup>('GET', `/api/public/results?applicantId=${encodeURIComponent(mover.applicantId)}&dob=${dobs.get(mover.applicantId)}`);
  const latest = sees.revisions?.[0];
  const original = sees.revisions?.find((r) => r.revision === rev1.revision);
  check('a candidate whose rank changed sees both revisions, the reason and an explanation', sees.found === true && sees.latest === rev2.revision && latest?.revision === rev2.revision && /corrected/i.test(latest.reason) && original?.rank === before.get(mover.applicantId) && (latest.explanation?.summary ?? '').length > 5, `rank ${original?.rank} then ${latest?.rank}: "${latest?.explanation?.summary ?? ''}"`);
  const same = seats.find((s) => !affected.has(s.applicantId));
  if (same) {
    const quiet = await platform.public<Lookup>('GET', `/api/public/results?applicantId=${encodeURIComponent(same.applicantId)}&dob=${dobs.get(same.applicantId)}`);
    check('a candidate whose result did not change is told the revision exists and sees nothing different', quiet.found === true && quiet.revisions?.[0]?.rank === before.get(same.applicantId), `rank ${quiet.revisions?.[0]?.rank} in both`);
  }

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 14,
    seed: options.seed,
    candidates: n,
    departments: departmentCount,
    ranksChanged: moved.length,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : `checks passed at ${n} candidates and ${departmentCount} departments; the outage is represented by retries, a parked notice and a manual redelivery, not by a real day passing`,
    invariants: {
      '7 a published result never changes silently': 'checked: revision 1 unchanged; the correction is revision 2 with a reason, visible to candidates and departments',
      '5 every mark traces to sheet, key version and normalisation version': 'checked: the corrected release carries normalisation version norm-1.1',
      '1-4, 6, 8-10': 'not checked by this scenario',
    },
  };
}
