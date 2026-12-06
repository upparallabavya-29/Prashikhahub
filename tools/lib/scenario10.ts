/**
 * Scenario 10: marks are computed per shift against versioned answer keys, normalised across shifts,
 * and published as numbered revisions. Then the key is corrected (three answers changed, one question
 * dropped, one answer made multi-answer): every affected sheet is rescored under the new key version,
 * statistics and normalisation are recalculated, each candidate gets an explanation, and the earlier
 * scores and revision stay on record.
 *
 * The expected marks are worked out here, from what the scanner read, with a separate small scorer:
 * +1 correct, -0.25 wrong, 0 blank, a dropped question +1 for everyone, any listed answer accepted.
 */
import { connectPlatform, HttpFailure, type PlatformConfig } from './platform';
import { preparePopulation, randomKey, type Seat } from './population';
import type { Check } from './scenario2';

const HOUR = 3_600_000;

/** Marks for one sheet, in quarters. */
export function expectedQuarters(answers: string, key: string[]): number {
  let total = 0;
  for (let i = 0; i < 150; i += 1) {
    const accepted = key[i]!;
    const given = answers[i]!;
    if (accepted === '!') total += 4;
    else if (given === '-') total += 0;
    else total += accepted.includes(given) ? 4 : -1;
  }
  return total;
}
export function expectedWrong(answers: string, key: string[]): number {
  let wrong = 0;
  for (let i = 0; i < 150; i += 1) if (key[i] !== '!' && answers[i] !== '-' && !key[i]!.includes(answers[i]!)) wrong += 1;
  return wrong;
}

interface Dist {
  mean: number;
  sd: number;
}
const distOf = (marks: number[]): Dist => {
  const mean = marks.reduce((a, b) => a + b, 0) / marks.length;
  return { mean, sd: Math.sqrt(marks.reduce((a, b) => a + (b - mean) ** 2, 0) / marks.length) };
};

/** The normalisation formula from the brief, to two decimals, worked out independently. */
export function expectedNormalised(candidates: { shift: number; raw: number }[]): number[] {
  const overall = distOf(candidates.map((c) => c.raw));
  const byShift = new Map<number, Dist>();
  for (const shift of [1, 2, 3]) {
    const group = candidates.filter((c) => c.shift === shift).map((c) => c.raw);
    if (group.length > 0) byShift.set(shift, distOf(group));
  }
  return candidates.map((c) => {
    const s = byShift.get(c.shift)!;
    const value = s.sd === 0 ? overall.mean : ((c.raw - s.mean) / s.sd) * overall.sd + overall.mean;
    return Math.round(value * 100) / 100;
  });
}

interface MeritRow {
  rank: number;
  applicant_id: string;
  shift: number;
  raw_marks: string;
  normalised: string;
  wrong: number;
}
interface Trace {
  sheet: { sheetId: string; imageKey: string | null; imageSha256: string | null } | null;
  results: { release_id: number; answer_key_id: number; key_version: number; shift: number; normalisation_version: string; raw_quarters: number }[];
  revisions: { revision: number; reason: string }[];
}
interface PublicResult {
  found?: boolean;
  published?: boolean;
  latest?: number;
  revisions: { revision: number; reason: string; rawMarks: number; normalisedMarks: number; rank: number; explanation: { summary: string; changes: unknown[]; rawBefore?: number; rawAfter?: number } | null }[];
}

export async function scenario10(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const { seats } = await preparePopulation(platform, config, options.seed, options.scale ?? 240);
  const n = seats.length;
  const prefix = `S10-${options.seed}`;

  const dobs = new Map<string, string>();
  for (const seat of seats) {
    dobs.set(seat.applicantId, (await platform.registration<{ dateOfBirth: string }>('GET', `/api/admin/applicants/${seat.applicantId}`)).dateOfBirth);
  }

  // ---- keys: version 1 for each shift's own paper, then the first release ----
  const v1: Record<number, string[]> = Object.fromEntries([1, 2, 3].map((s) => [s, randomKey(options.seed, s)]));
  const key1: Record<number, number> = {};
  for (const shift of [1, 2, 3]) {
    key1[shift] = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift, answers: v1[shift], reason: 'initial key' })).id;
  }
  const release1 = (await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', { label: 'initial', reason: 'initial key', keys: key1 })).releaseId;

  // ---- sheets arrive from the hub ----
  const sheetId = (s: Seat) => `${prefix}-${s.applicantId}`;
  await platform.hub('POST', '/control/generate', {
    batchId: `${prefix}-all`,
    seed: options.seed,
    keys: v1,
    sheets: seats.map((s) => ({ applicantId: s.applicantId, shift: s.shift, sheetId: sheetId(s) })),
  });
  const uploaded = await platform.hub<{ completed: boolean }>('POST', '/control/upload', { batchId: `${prefix}-all` });
  const read = await platform.hub<{ answers: Record<string, string> }>('GET', `/control/batches/${prefix}-all/answers`);
  const answersOf = (s: Seat) => read.answers[sheetId(s)]!;
  check('every sheet reached the Evaluation service', uploaded.completed && Object.keys(read.answers).length === n, `${Object.keys(read.answers).length} sheets`);

  const waitScored = (releaseId: number) =>
    platform.until(`release ${releaseId} to be fully scored`, async () => {
      const d = await platform.evaluation<{ progress: { complete: boolean; scored: number; scoreable: number } }>('controller', 'GET', `/api/admin/releases/${releaseId}`);
      return d.progress.complete && d.progress.scored === n ? d.progress : undefined;
    });
  await waitScored(release1);

  // ---- normalisation against the independent calculation ----
  const premature = await platform.evaluation('board', 'POST', `/api/admin/releases/${release1}/publish`, { publishAt: new Date(Date.now() + HOUR).toISOString(), reason: 'too early' }).then(() => 'accepted', (e: unknown) => (e instanceof HttpFailure ? String(e.status) : 'error'));
  check('publishing before normalisation is refused', premature === '409', `status ${premature}`);
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${release1}/normalise`);

  const meritOf = async (releaseId: number) => {
    const { rows } = await platform.evaluation<{ rows: MeritRow[] }>('controller', 'GET', `/api/admin/merit?releaseId=${releaseId}&limit=1000`);
    return rows;
  };
  const verifyMarks = async (label: string, releaseId: number, key: Record<number, string[]>) => {
    const raws = seats.map((s) => expectedQuarters(answersOf(s), key[s.shift]!) / 4);
    const norm = expectedNormalised(seats.map((s, i) => ({ shift: s.shift, raw: raws[i]! })));
    const expected = new Map(seats.map((s, i) => [s.applicantId, { raw: raws[i]!, norm: norm[i]!, wrong: expectedWrong(answersOf(s), key[s.shift]!) }]));
    const rows = await meritOf(releaseId);
    const compared = rows.length;
    const rawBad = rows.filter((r) => Number(r.raw_marks) !== expected.get(r.applicant_id)!.raw);
    const normBad = rows.filter((r) => Math.abs(Number(r.normalised) - expected.get(r.applicant_id)!.norm) > 0.0100001);
    const exact = rows.filter((r) => Math.abs(Number(r.normalised) - expected.get(r.applicant_id)!.norm) < 1e-9).length;
    check(`${label}: raw marks match an independent scorer`, compared === Math.min(n, 1000) && rawBad.length === 0, `${compared} compared, ${rawBad.length} differ`);
    check(`${label}: normalised marks match the formula to 2 decimals`, normBad.length === 0, `${exact}/${compared} identical, ${compared - exact} differ by one hundredth in the last place`);
    const order = [...seats].sort((a, b) => {
      const x = expected.get(a.applicantId)!;
      const y = expected.get(b.applicantId)!;
      const text = (p: string, q: string) => (p < q ? -1 : p > q ? 1 : 0);
      return y.norm - x.norm || x.wrong - y.wrong || text(dobs.get(a.applicantId)!, dobs.get(b.applicantId)!) || text(a.applicantId, b.applicantId);
    });
    const sameOrder = rows.every((r, i) => r.applicant_id === order[i]!.applicantId && r.rank === i + 1);
    check(`${label}: merit order is normalised marks, then fewer wrong, then earlier birth date`, sameOrder, `${compared} ranks compared`);
    return expected;
  };
  const expected1 = await verifyMarks('first release', release1, v1);

  // ---- revision 1, embargoed until its minute ----
  const startedAt = new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms: 0 })).now);
  const publishAt1 = new Date(startedAt.getTime() + HOUR);
  const rev1 = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${release1}/publish`, { publishAt: publishAt1.toISOString(), reason: 'First publication of results' });
  const probe = seats[Math.floor(n / 2)]!;
  const lookup = (s: Seat, dob = dobs.get(s.applicantId)!) =>
    platform.public<PublicResult>('GET', `/api/public/results?applicantId=${encodeURIComponent(s.applicantId)}&dob=${dob}`).catch((e: unknown) => ({ error: e instanceof HttpFailure ? e.status : -1 }) as never);
  await platform.until('the public read model to hold every first-revision result', async () => {
    const view = await platform.publicStaff<{ counts: { results: number } }>('controller', 'GET', '/api/admin/publication');
    return view.counts.results >= n ? true : undefined;
  });
  const early = await lookup(probe);
  check('nobody sees results before the announced minute', early.published === false && !early.revisions, JSON.stringify(early).slice(0, 120));
  await platform.registration('POST', '/api/admin/clock/advance', { ms: HOUR + 1000 });
  const live1 = await lookup(probe);
  check('results appear once the minute arrives', live1.found === true && live1.latest === rev1.revision && live1.revisions.length === 1, `latest ${live1.latest}`);
  const wrongDob = await lookup(probe, '1900-01-01');
  check('a wrong date of birth looks the same as an unknown candidate', JSON.stringify(wrongDob).includes('404') || (wrongDob as { error?: number }).error === 404, JSON.stringify(wrongDob).slice(0, 80));
  const sample1 = seats.filter((_, i) => i % Math.max(1, Math.floor(n / 25)) === 0).slice(0, 25);
  const shown1 = await Promise.all(sample1.map(async (s) => ({ s, r: await lookup(s) })));
  check('candidates see exactly their own computed marks', shown1.every(({ s, r }) => r.found && r.revisions[0]!.rawMarks === expected1.get(s.applicantId)!.raw && Math.abs(r.revisions[0]!.normalisedMarks - expected1.get(s.applicantId)!.norm) <= 0.0100001), `${sample1.length} candidates checked`);

  // ---- the key is corrected ----
  const other = (letter: string) => 'ABCD'[('ABCD'.indexOf(letter) + 1) % 4]!;
  const v2: Record<number, string[]> = { 1: [...v1[1]!], 2: [...v1[2]!], 3: v1[3]! };
  const changed = [4, 57, 120]; // zero-based question numbers whose accepted answer changes (shift 1)
  for (const q of changed) v2[1]![q] = other(v1[1]![q]![0]!);
  v2[1]![33] = '!'; // one question dropped
  v2[2]![10] = v1[2]![10]![0]! + other(v1[2]![10]![0]!); // shift 2: both answers now accepted
  const key2 = { ...key1 };
  key2[1] = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift: 1, answers: v2[1], reason: 'Questions 5, 58 and 121 re-keyed; question 34 dropped' })).id;
  key2[2] = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift: 2, answers: v2[2], reason: 'Question 11 accepts two answers' })).id;
  const release2 = (await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', { label: 'corrected key', reason: 'Answer key corrections', keys: key2 })).releaseId;
  await waitScored(release2);

  const stale = await platform.evaluation('board', 'POST', `/api/admin/releases/${release1}/publish`, { publishAt: new Date(startedAt.getTime() + 3 * HOUR).toISOString(), reason: 'old release' }).then(() => 'accepted', (e: unknown) => (e instanceof HttpFailure ? String(e.status) : 'error'));
  check('results from a superseded key release cannot be published', stale === '409', `status ${stale}`);
  const unnormalised = await platform.evaluation('board', 'POST', `/api/admin/releases/${release2}/publish`, { publishAt: new Date(startedAt.getTime() + 3 * HOUR).toISOString(), reason: 'not normalised' }).then(() => 'accepted', (e: unknown) => (e instanceof HttpFailure ? String(e.status) : 'error'));
  check('the corrected release cannot be published before it is normalised', unnormalised === '409', `status ${unnormalised}`);
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${release2}/normalise`);
  const expected2 = await verifyMarks('corrected release', release2, v2);

  // Every affected sheet was rescored under the right key version; nothing else was touched.
  const affectedShifts = new Set([1, 2]);
  const traces = new Map<string, Trace>();
  for (const s of seats) traces.set(s.applicantId, await platform.evaluation<Trace>('controller', 'GET', `/api/admin/marks/${s.applicantId}`));
  let wrongPaper = 0;
  let wrongVersion = 0;
  let missingTrace = 0;
  for (const s of seats) {
    const t = traces.get(s.applicantId)!;
    const r1 = t.results.find((r) => r.release_id === release1);
    const r2 = t.results.find((r) => r.release_id === release2);
    if (!r1 || !r2 || !t.sheet?.imageKey || !t.sheet.imageSha256 || r2.normalisation_version === '') missingTrace += 1;
    else {
      if (r1.shift !== s.shift || r2.shift !== s.shift) wrongPaper += 1;
      if (r1.key_version !== 1 || r2.key_version !== (affectedShifts.has(s.shift) ? 2 : 1)) wrongVersion += 1;
      if (r1.answer_key_id !== key1[s.shift] || r2.answer_key_id !== key2[s.shift]) wrongVersion += 1;
    }
  }
  check('every sheet was rescored under its own shift’s paper and the right key version', wrongPaper === 0 && wrongVersion === 0 && missingTrace === 0, `${n} sheets: ${wrongPaper} wrong paper, ${wrongVersion} wrong version, ${missingTrace} incomplete traces`);
  const overview = await platform.evaluation<{ scores: number }>('controller', 'GET', '/api/admin/overview');
  const affectedCount = seats.filter((s) => affectedShifts.has(s.shift)).length;
  check('only sheets of shifts with a changed key were scored again', overview.scores === n + affectedCount, `${overview.scores} scores = ${n} + ${affectedCount} rescored`);
  check('the first release’s marks are still on record, unchanged', seats.every((s) => traces.get(s.applicantId)!.results.find((r) => r.release_id === release1)!.raw_quarters === expected1.get(s.applicantId)!.raw * 4), `${n} first-release marks re-read`);
  check('each result traces back to the sheet image, key version and normalisation version', missingTrace === 0, `${n} traces complete`);

  // ---- revision 2 ----
  const nowMs = new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms: 0 })).now).getTime();
  const rev2 = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${release2}/publish`, { publishAt: new Date(nowMs + 600_000).toISOString(), reason: 'Answer key corrected: 3 answers changed, 1 question dropped, 1 question accepts two answers' });
  check('the correction is a new numbered revision', rev2.revision === rev1.revision + 1, `revision ${rev2.revision}`);
  await platform.until('the public read model to hold every revision-2 result', async () => {
    const view = await platform.publicStaff<{ counts: { results: number } }>('controller', 'GET', '/api/admin/publication');
    return view.counts.results >= 2 * n ? true : undefined;
  });
  const beforeMinute = await lookup(probe);
  check('the correction stays hidden until its own minute', beforeMinute.latest === rev1.revision && beforeMinute.revisions.length === 1, `latest ${beforeMinute.latest}`);
  await platform.registration('POST', '/api/admin/clock/advance', { ms: 600_000 + 1000 });
  const status = await platform.public<{ live: number[] }>('GET', '/api/public/results/status');
  check('both revisions are live and numbered', status.live.join() === `${rev1.revision},${rev2.revision}`, JSON.stringify(status.live));

  const changedRaw = seats.filter((s) => expected2.get(s.applicantId)!.raw !== expected1.get(s.applicantId)!.raw);
  const unchangedRaw = seats.filter((s) => expected2.get(s.applicantId)!.raw === expected1.get(s.applicantId)!.raw);
  const sampleChanged = changedRaw.slice(0, 20);
  const shown2 = await Promise.all(sampleChanged.map(async (s) => ({ s, r: await lookup(s) })));
  const explained = shown2.every(({ s, r }) => {
    const latest = r.revisions?.[0];
    const e = latest?.explanation;
    return r.found && r.latest === rev2.revision && r.revisions.length === 2 && !!e && e.summary.length > 10 && e.changes.length >= 1
      && latest!.rawMarks === expected2.get(s.applicantId)!.raw && e.rawBefore === expected1.get(s.applicantId)!.raw && e.rawAfter === expected2.get(s.applicantId)!.raw
      && latest!.reason.includes('Answer key corrected') && r.revisions[1]!.revision === rev1.revision;
  });
  check('candidates whose marks changed see old and new marks, the reason and the questions involved', sampleChanged.length > 0 && explained, `${sampleChanged.length} of ${changedRaw.length} affected candidates checked`);
  const sampleSame = unchangedRaw.slice(0, 10);
  const shownSame = await Promise.all(sampleSame.map(async (s) => ({ s, r: await lookup(s) })));
  check('candidates whose raw marks did not change still get an explanation', shownSame.every(({ r }) => r.found && r.revisions[0]!.explanation !== null && r.revisions[0]!.explanation!.summary.length > 5), `${sampleSame.length} checked`);
  check('the first revision remains visible to the candidate', shown2.every(({ r }) => r.revisions.some((x) => x.revision === rev1.revision)), 'history kept');

  // Departments read the merit list through their own signed-in endpoint: ranks and marks only.
  const dept = await platform.publicStaff<{ results: { applicantId: string; rank: number; normalised: number }[]; total: number }>('department', 'GET', `/api/department/merit?revision=${rev2.revision}&limit=50`);
  const top = (await meritOf(release2)).slice(0, 50);
  check('a department sees the live merit list in rank order, with no personal details', dept.total === n && dept.results.length === Math.min(50, n) && dept.results.every((r, i) => r.applicantId === top[i]!.applicant_id && r.rank === i + 1 && !('fullName' in r)), `${dept.results.length} rows`);
  const anonymous = await fetch(`${config.publicUrl}/api/department/merit?revision=${rev2.revision}`);
  check('the department endpoint refuses callers who are not signed in', anonymous.status === 401, String(anonymous.status));

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 10,
    seed: options.seed,
    candidates: n,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : n >= 900_000 ? 'PASSED at full scale (9 lakh)' : `checks passed at ${n} candidates; scale-up not demonstrated`,
    invariants: {
      '5 marks traceable to sheet image, key version and normalisation version': 'checked',
      '6 published only when every sheet is scored against the final key, and not before the announced minute': 'checked',
      '7 corrections are numbered revisions with a reason visible to the candidate': 'checked',
      '1-4, 8-10': 'not checked by this scenario',
    },
  };
}
