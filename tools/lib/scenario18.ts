/**
 * Scenario 18: the merit list is deleted. It is rebuilt from the system's own history and matches the published
 * one exactly.
 *
 * Two revisions are published (the second after a key correction). The runner records, for every live revision, the
 * whole department merit list and every candidate's result history with its explanations, and hashes them. Then the
 * Public read model is wiped. The Evaluation service re-announces each revision from its stored, immutable records;
 * the read model is rebuilt from those events alone, and the second snapshot must be byte-for-byte the first.
 * No candidate is notified again, and nothing about the revisions (number, reason, minute) changes.
 */
import { createHash } from 'node:crypto';
import { evaluationBase, hubUpload, waitBatchIngested, waitScored } from './evaluation-helpers';
import { connectPlatform, HttpFailure, type PlatformConfig } from './platform';
import type { Check } from './scenario2';

const HOUR = 3_600_000;

interface MeritPage {
  revision: number;
  total: number;
  publishedAt: string;
  results: { applicantId: string; rank: number; normalised: number; shift: number }[];
  next: number | null;
}

export async function scenario18(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const { seats, keys, keyIds, releaseId: release1 } = await evaluationBase(platform, config, options.seed, options.scale ?? 150);
  const n = seats.length;
  await hubUpload(platform, options.seed, `S18-${options.seed}`, seats, keys);
  await waitBatchIngested(platform, `S18-${options.seed}`);
  await waitScored(platform, release1, n);
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${release1}/normalise`);

  const clockNow = async (ms = 0) => new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms })).now).getTime();
  const waitRows = (rows: number) =>
    platform.until(`the Public read model to hold ${rows} result rows`, async () => {
      const view = await platform.publicStaff<{ counts: { results: number } }>('controller', 'GET', '/api/admin/publication');
      return view.counts.results >= rows ? true : undefined;
    });

  // ---- revision 1, then a key correction and revision 2, both live ----
  const rev1 = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${release1}/publish`, { publishAt: new Date((await clockNow()) + HOUR).toISOString(), reason: 'First publication of results' });
  await waitRows(n);
  await clockNow(HOUR + 1000);
  const corrected = [...keys[1]!];
  for (const q of [2, 70]) corrected[q] = 'ABCD'[('ABCD'.indexOf(keys[1]![q]![0]!) + 1) % 4]!;
  const newKey = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift: 1, answers: corrected, reason: 'Two answers re-keyed' })).id;
  const release2 = (await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', { label: 'corrected', reason: 'Two answers re-keyed', keys: { ...keyIds, 1: newKey } })).releaseId;
  await waitScored(platform, release2, n);
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${release2}/normalise`);
  const rev2 = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${release2}/publish`, { publishAt: new Date((await clockNow()) + 600_000).toISOString(), reason: 'Answer key corrected: two answers re-keyed' });
  await waitRows(2 * n);
  await clockNow(601_000);
  const revisions = [rev1.revision, rev2.revision];

  const dobs = new Map<string, string>();
  for (const s of seats) dobs.set(s.applicantId, (await platform.registration<{ dateOfBirth: string }>('GET', `/api/admin/applicants/${s.applicantId}`)).dateOfBirth);

  /** Everything the public can read about the results, in a fixed order, as one string. */
  const snapshot = async () => {
    const meritLists: Record<number, MeritPage[]> = {};
    for (const revision of revisions) {
      const pages: MeritPage[] = [];
      let after = 0;
      for (;;) {
        const page = await platform.publicStaff<MeritPage>('department', 'GET', `/api/department/merit?revision=${revision}&after=${after}&limit=50`);
        pages.push(page);
        if (page.next === null) break;
        after = page.next;
      }
      meritLists[revision] = pages;
    }
    const lookups: unknown[] = [];
    for (const s of seats) {
      lookups.push(await platform.public('GET', `/api/public/results?applicantId=${encodeURIComponent(s.applicantId)}&dob=${dobs.get(s.applicantId)}`));
    }
    const status = await platform.public('GET', '/api/public/results/status');
    const text = JSON.stringify({ meritLists, lookups, live: (status as { live: number[] }).live });
    return { text, hash: createHash('sha256').update(text).digest('hex'), meritLists, live: (status as { live: number[] }).live };
  };

  const published = await snapshot();
  const listed = revisions.map((r) => published.meritLists[r]!.reduce((a, p) => a + p.results.length, 0));
  check('before the loss both revisions are live with every candidate on the merit list', published.live.join() === revisions.join() && listed.every((c) => c === n), `live ${published.live.join()}; ${listed.join(' + ')} ranked`);
  const notified = await platform.sms<{ accepted: number }>('GET', '/control/stats');

  // ---- the merit list is deleted ----
  await platform.publicStaff('controller', 'POST', '/api/admin/publication/wipe');
  const gone = await platform.publicStaff('department', 'GET', `/api/department/merit?revision=${rev2.revision}`).then(
    () => 'still there',
    (e: unknown) => (e instanceof HttpFailure ? String(e.status) : 'error'),
  );
  const lookup = await platform.public<{ published?: boolean; found?: boolean }>('GET', `/api/public/results?applicantId=${encodeURIComponent(seats[0]!.applicantId)}&dob=${dobs.get(seats[0]!.applicantId)}`);
  check('after the deletion the merit list and the lookups are really gone', gone === '404' && lookup.published === false, `merit list: ${gone}; lookup published=${lookup.published}`);

  // ---- rebuilt from history ----
  for (const revision of revisions) await platform.evaluation('controller', 'POST', `/api/admin/revisions/${revision}/reannounce`);
  await waitRows(2 * n);
  await platform.until('both revisions to be live again', async () => {
    const status = await platform.public<{ live: number[] }>('GET', '/api/public/results/status');
    return status.live.join() === revisions.join() ? true : undefined;
  });
  const rebuilt = await snapshot();
  check('the rebuilt merit list and every candidate’s history match the published ones exactly', rebuilt.hash === published.hash, rebuilt.hash === published.hash ? `identical (sha256 ${rebuilt.hash.slice(0, 16)}…, ${published.text.length} bytes)` : `differ: ${published.hash.slice(0, 12)} vs ${rebuilt.hash.slice(0, 12)}`);
  check('both revisions are live again with the same numbers', rebuilt.live.join() === revisions.join(), rebuilt.live.join());

  // Rebuilding changes nothing for anyone else: nobody was messaged again, and the history shows it.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const afterRebuild = await platform.sms<{ accepted: number }>('GET', '/control/stats');
  check('rebuilding the read model did not notify anyone a second time', afterRebuild.accepted === notified.accepted, `${notified.accepted} messages before, ${afterRebuild.accepted} after`);
  const history = await platform.evaluation<{ entries: { action: string; detail: { revision?: number } }[] }>('controller', 'GET', '/api/admin/audit');
  const logged = history.entries.filter((e) => e.action === 'revision.reannounced').map((e) => e.detail.revision);
  check('the re-announcement is on the audit log', revisions.every((r) => logged.includes(r)), `logged for revisions ${logged.join(',')}`);
  const again = await platform.evaluation('controller', 'POST', `/api/admin/revisions/${rev2.revision + 5}/reannounce`).then(
    () => 'accepted',
    (e: unknown) => (e instanceof HttpFailure ? String(e.status) : 'error'),
  );
  check('a revision that does not exist cannot be re-announced', again === '404', `status ${again}`);

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 18,
    seed: options.seed,
    candidates: n,
    snapshotBytes: published.text.length,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : `checks passed at ${n} candidates and 2 revisions; the Public read model was rebuilt. The Evaluation service's own tables were not deleted (scores and results are immutable), and a rebuild at 9 lakh rows is not timed`,
    invariants: {
      '7 a published result never changes silently': ok ? 'checked: the rebuilt history is identical, revisions and reasons included' : 'VIOLATED',
      '1-6, 8-10': 'not checked by this scenario',
    },
  };
}
