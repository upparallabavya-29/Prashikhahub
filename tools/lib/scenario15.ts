/**
 * Scenario 15: a centre's attendance arrives hours late and out of order, because the centre was offline. A sheet
 * uploaded for a candidate marked absent is flagged, not scored.
 *
 * While the centre is offline the sheets are scanned and scored as usual: nothing waits for it. Hours later its
 * attendance arrives in shuffled, overlapping batches with repeats, including marks that were later corrected and
 * delivered the wrong way round. The believed state must be decided by when each mark was made, never by when it
 * arrived. A sheet of someone found absent is held back (whether it was already scored or arrives afterwards), is
 * left out of the statistics, and needs a person; a correction delivered even later brings it back and it is scored
 * once. Results already normalised are never silently changed.
 */
import { evaluationBase, failureStatus, hubUpload, progressOf, waitBatchIngested, waitScored } from './evaluation-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import type { Seat } from './population';
import { QUESTIONS } from '../../services/evaluation/src/domain/scoring';
import { seededRandom } from '../../packages/shared/src/random';
import type { Check } from './scenario2';

const MINUTE = 60_000;
const HOURS = 3_600_000;

interface Mark {
  applicantId: string;
  status: 'present' | 'absent';
  markedAt: string;
}
interface Believed {
  current: { status: string; markedAt: string } | null;
  marks: unknown[];
}
interface Reply {
  received: number;
  accepted: number;
  stored: number;
  duplicates: number;
  rejected: { applicantId: string; reason: string }[];
  changed: number;
}

export async function scenario15(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const { seats, keys, releaseId } = await evaluationBase(platform, config, options.seed, options.scale ?? 120);
  const n = seats.length;
  const random = seededRandom(options.seed ^ 0x15);
  const shuffle = <T>(items: T[]) => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random.next() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };

  // The centre that was offline: the busiest one. Its candidates play the parts below.
  const perCentre = new Map<string, Seat[]>();
  for (const s of seats) perCentre.set(s.centre, [...(perCentre.get(s.centre) ?? []), s]);
  const [centre, here] = [...perCentre.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))[0]!;
  if (here.length < 7) throw new Error(`The busiest centre has only ${here.length} candidates; use a larger --scale`);
  const [absentScored, corrected, absentLater, absentThenPresent, present, lateAbsent] = here;
  const stranger = seats.find((s) => s.centre !== centre)!;
  const role = new Map<string, string>([
    [absentScored!.applicantId, 'absent, sheet scored before the news came'],
    [corrected!.applicantId, 'marked absent, then corrected to present (delivered the wrong way round)'],
    [absentLater!.applicantId, 'absent; sheet scanned only after the news came'],
    [absentThenPresent!.applicantId, 'absent, scored sheet held, then a later correction'],
    [present!.applicantId, 'present'],
    [lateAbsent!.applicantId, 'absent only after normalisation'],
  ]);
  config.log(`centre ${centre} was offline; ${role.size} of its ${here.length} candidates are in play`);

  const clockNow = async (ms = 0) => new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms })).now).getTime();
  const send = (marks: Mark[]) => platform.exam<Reply>('POST', '/api/centre/attendance', { centre, marks });
  const believed = (id: string) => platform.exam<Believed>('GET', `/api/admin/attendance/${encodeURIComponent(id)}`);
  const flagged = async () => (await platform.evaluation<{ sheets: { sheetId: string; applicantId: string; note: string | null }[] }>('expert', 'GET', '/api/review/sheets?status=flagged')).sheets;
  const sheetOf = new Map<string, string>();
  const upload = async (batchId: string, group: Seat[]) => {
    const u = await hubUpload(platform, options.seed, batchId, group, keys);
    group.forEach((s, i) => sheetOf.set(s.applicantId, u.sheetIds[i]!));
    await waitBatchIngested(platform, batchId);
  };

  // ---- the centre is offline: its sheets are scanned and scored, nothing waits for attendance ----
  const waiting = seats.filter((s) => s.applicantId !== absentLater!.applicantId);
  await upload(`S15a-${options.seed}`, waiting);
  const first = await waitScored(platform, releaseId, waiting.length);
  check('with the centre offline every sheet received is still scored; nothing waits for attendance', first.scored === waiting.length && first.blocking.flagged === 0, `${first.scored}/${waiting.length} scored, ${first.blocking.flagged} held`);

  // ---- hours later the attendance arrives: shuffled, overlapping, with repeats ----
  const now = await clockNow(6 * HOURS); // the platform clock now stands six hours on
  const t0 = now - 6 * HOURS; // the invigilators made their marks in the first hour of the exam
  const at = (minutes: number) => new Date(t0 + minutes * MINUTE).toISOString();
  const a = absentScored!.applicantId;
  const b = corrected!.applicantId;
  const c = absentLater!.applicantId;
  const d = absentThenPresent!.applicantId;
  const p = present!.applicantId;
  const mark = (applicantId: string, status: 'present' | 'absent', minutes: number): Mark => ({ applicantId, status, markedAt: at(minutes) });
  const marks: Mark[] = [
    mark(a, 'absent', 10), mark(a, 'absent', 10), // the same mark twice
    mark(b, 'absent', 12), mark(b, 'present', 40), // made in this order, delivered in whatever order the shuffle gives
    mark(c, 'absent', 15),
    mark(d, 'absent', 20),
    mark(p, 'present', 9),
    mark(stranger.applicantId, 'absent', 11), // not seated at this centre
  ];
  const mixed = shuffle(marks);
  // Force the interesting case: the later mark of the corrected candidate is delivered first, in a batch of its own.
  const lateFirst = mixed.filter((m) => m.applicantId === b && m.status === 'present');
  const rest = mixed.filter((m) => !(m.applicantId === b && m.status === 'present'));
  const cut = Math.ceil(rest.length / 2);
  const batches = [lateFirst, rest.slice(0, cut), rest.slice(cut)];
  const replies: Reply[] = [];
  for (const batch of batches) replies.push(await send(batch));
  const refused = replies.flatMap((r) => r.rejected);
  check('a mark for a candidate who is not seated at that centre is refused, and named', refused.length === 1 && refused[0]!.applicantId === stranger.applicantId, JSON.stringify(refused));
  check('a mark delivered twice is stored once', replies.reduce((x, r) => x + r.stored, 0) === marks.length - 2 && replies.reduce((x, r) => x + r.duplicates, 0) === 1, `${replies.reduce((x, r) => x + r.stored, 0)} stored, ${replies.reduce((x, r) => x + r.duplicates, 0)} repeats`);

  const expected = new Map<string, string>([[a, 'absent'], [b, 'present'], [c, 'absent'], [d, 'absent'], [p, 'present']]);
  const state = new Map<string, Believed>();
  for (const id of expected.keys()) state.set(id, await believed(id));
  const wrong = [...expected].filter(([id, status]) => state.get(id)!.current?.status !== status);
  check('what is believed follows when each mark was made, not when it arrived', wrong.length === 0, [...expected].map(([id, status]) => `${role.get(id)!.split(',')[0]}=${state.get(id)!.current?.status}(want ${status})`).join('; '));
  check('the corrected candidate keeps both marks on record', state.get(b)!.marks.length === 2 && state.get(b)!.current?.markedAt === at(40), `${state.get(b)!.marks.length} marks, current made at +40 min`);
  const strangerState = await believed(stranger.applicantId);
  check('the refused mark left no trace', strangerState.current === null && strangerState.marks.length === 0, 'nothing stored');

  const again = await Promise.all(batches.map((batch) => send(batch)));
  check('delivering everything again changes nothing', again.every((r) => r.changed === 0 && r.stored === 0), `${again.map((r) => `${r.stored} stored/${r.changed} changed`).join(', ')}`);

  // ---- the Evaluation service holds back the sheets of the absent ----
  const held = await platform.until('the absent candidates’ sheets to be held back', async () => {
    const list = await flagged();
    return [a, d].every((id) => list.some((s) => s.applicantId === id)) ? list : undefined;
  });
  const heldIds = new Set(held.map((s) => s.applicantId));
  check('a scored sheet of a candidate found absent is held back, with the reason', held.filter((s) => [a, d].includes(s.applicantId)).every((s) => s.note?.includes('marked absent')) && !heldIds.has(b) && !heldIds.has(p), `held: ${[...heldIds].map((id) => role.get(id)?.split(',')[0]).join(', ')}`);
  let progress = await progressOf(platform, releaseId);
  check('held sheets block normalisation: not every sheet is cleanly scored', progress.blocking.flagged === 2 && !progress.complete && (await failureStatus(platform.evaluation('expert', 'POST', `/api/admin/releases/${releaseId}/normalise`))) === '409', `${progress.blocking.flagged} held; normalisation refused with 409`);

  // The sheet of a candidate already marked absent arrives afterwards: flagged on arrival, never scored.
  await upload(`S15b-${options.seed}`, [absentLater!]);
  const lateSheet = sheetOf.get(c)!;
  const lateCheck = await platform.evaluation<{ byStatus: Record<string, number>; maxScoresPerSheet: number }>('controller', 'POST', '/api/admin/sheets/check', { sheetIds: [lateSheet] });
  check('a sheet that arrives for a candidate already marked absent is flagged on arrival and never scored', lateCheck.byStatus.flagged === 1 && lateCheck.maxScoresPerSheet === 0, JSON.stringify(lateCheck));
  const keyed = await failureStatus(platform.evaluation('expert', 'POST', `/api/review/sheets/${lateSheet}/resolve`, { answers: '-'.repeat(QUESTIONS) }));
  check('a person cannot simply key the sheet in: the attendance has to be corrected first, or the sheet rejected', keyed === '409', `status ${keyed}`);

  // A correction that arrives even later brings a held sheet back; it is scored once.
  const fix = await send([mark(d, 'present', 55)]);
  check('a still later correction is applied', fix.changed === 1 && (await believed(d)).current?.status === 'present', `${fix.changed} changed`);
  await platform.until('the corrected candidate’s sheet to be released', async () => ((await flagged()).some((s) => s.applicantId === d) ? undefined : true));
  const back = await platform.evaluation<{ byStatus: Record<string, number>; maxScoresPerSheet: number }>('controller', 'POST', '/api/admin/sheets/check', { sheetIds: [sheetOf.get(d)!] });
  check('the released sheet is scored exactly once', back.byStatus.ingested === 1 && back.maxScoresPerSheet === 1, JSON.stringify(back));

  // ---- a person decides about the two who really were absent ----
  for (const id of [a, c]) {
    await platform.evaluation('expert', 'POST', `/api/review/sheets/${sheetOf.get(id)!}/reject`, { reason: 'Candidate was marked absent at the centre; the sheet cannot be theirs' });
  }
  progress = await waitScored(platform, releaseId, n - 2);
  check('with the two sheets rejected, everything else is scored and nothing is blocking', progress.complete && progress.blocking.flagged === 0, `${progress.scored} scored, ${progress.blocking.flagged} held`);
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${releaseId}/normalise`);
  const detail = await platform.evaluation<{ stats: { shift: number; n: number }[] }>('controller', 'GET', `/api/admin/releases/${releaseId}`);
  const inStats = detail.stats.filter((s) => s.shift !== 0).reduce((x, s) => x + s.n, 0);
  const merit = await platform.evaluation<{ rows: { applicant_id: string }[] }>('board', 'GET', `/api/admin/merit?releaseId=${releaseId}&limit=1000`);
  const ranked = new Set(merit.rows.map((r) => r.applicant_id));
  check('absent candidates are in neither the statistics nor the merit list; everyone else is', inStats === n - 2 && merit.rows.length === n - 2 && !ranked.has(a) && !ranked.has(c) && ranked.has(b) && ranked.has(d), `${inStats} in the shift statistics, ${merit.rows.length} ranked of ${n}`);

  // ---- news that arrives after normalisation changes nothing silently ----
  const late = lateAbsent!.applicantId;
  await send([mark(late, 'absent', 30)]);
  await platform.until('the late news to reach the Evaluation service', async () => ((await flagged()).some((s) => s.applicantId === late) ? true : undefined));
  const after = await progressOf(platform, releaseId);
  const publish = await failureStatus(platform.evaluation('board', 'POST', `/api/admin/releases/${releaseId}/publish`, { publishAt: new Date((await clockNow()) + HOURS).toISOString(), reason: 'First publication of results' }));
  check('absence found after normalisation stops publication; the stored results are not edited', publish === '409' && after.staleResults === 1 && !after.complete, `publish refused with ${publish}; ${after.staleResults} stale result, release complete=${after.complete}`);

  const sheetIds = [...sheetOf.values()];
  const sheetsCheck = await platform.evaluation<{ found: number; missing: string[]; maxScoresPerSheet: number }>('controller', 'POST', '/api/admin/sheets/check', { sheetIds });
  check('no sheet was lost and none was scored twice', sheetsCheck.missing.length === 0 && sheetsCheck.found === sheetIds.length && sheetsCheck.maxScoresPerSheet <= 1, `${sheetsCheck.found}/${sheetIds.length} on record, at most ${sheetsCheck.maxScoresPerSheet} score each`);

  const ok = checks.every((x) => x.passed);
  return {
    scenario: 15,
    seed: options.seed,
    candidates: n,
    centre,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : `checks passed at ${n} candidates (one centre's attendance in 3 shuffled batches, 6 hours late); the brief's full volumes not run`,
    invariants: {
      '4 no sheet lost or scored twice': 'checked',
      '6 a result is published only when every sheet is scored against the final key': 'checked: held sheets block normalisation and publication',
      '7 a published result never changes silently': 'checked for news after normalisation (alert and block, no edit)',
      '1-3, 5, 8-10': 'not checked by this scenario',
    },
  };
}
