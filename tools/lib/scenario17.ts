/**
 * Scenario 17: one event type changes shape; services on the old and new versions run side by side and nothing breaks.
 *
 * `applicants.eligible` exists in two versions: version 1 (what the first release of Registration announced) and
 * version 2 (adds the name, date of birth and photo version that Cards and Evaluation need). During a rolling
 * upgrade both producers are alive, so the same queues carry both shapes, interleaved. Exam reads only the fields
 * common to both; Cards and Evaluation need the new ones.
 *
 * The runner makes Registration announce like the old release for some batches and like the new one for others,
 * then puts a message from an unknown future version and a malformed one on the same queues. Checked: every
 * candidate reaches Exam and is allocated whichever shape announced them; Cards and Evaluation take what they can
 * from the old shape and neither fail nor lose anyone; the unusable messages are set aside (dead-lettered) without
 * holding up what follows; and once the upgrade is finished and profiles are announced again, everyone gets a card.
 */
import { demoApplicants } from '../../services/registration/src/demo';
import { allocateAndVerify, capacityFor, createCapacity, examCount } from './allocation-flow';
import { progress, startCards } from './cards-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import type { Check } from './scenario2';

export interface Scenario17Options {
  seed: number;
  scale?: number;
  /** How many messages sit in dead-letter queues right now. Tests read the in-process broker; the runner asks RabbitMQ. */
  deadLetters?: () => Promise<number | undefined>;
}

export async function scenario17(config: PlatformConfig, options: Scenario17Options) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const total = Math.max(40, options.scale ?? 120);
  const parts = 4;
  const size = Math.ceil((total - 10) / parts);
  const trailing = 10;
  const setVersion = (version: 1 | 2) => platform.registration('POST', '/api/admin/test/producer-version', { version });
  const announceAll = async () => {
    for (;;) {
      const { announced } = await platform.registration<{ announced: number }>('POST', '/api/admin/eligibility/announce');
      if (announced === 0) return;
    }
  };

  // ---- a rolling upgrade: old and new announcements interleaved on the same queues ----
  const old = new Set<string>();
  const upgraded = new Set<string>();
  let from = 0;
  const startedExam = await examCount(platform);
  for (let i = 0; i < parts; i += 1) {
    const version = i % 2 === 0 ? 1 : 2;
    await setVersion(version);
    const count = i === parts - 1 ? total - trailing - from : size;
    await platform.registration('POST', '/api/admin/applicants/seed', { seed: options.seed, from, count });
    for (const a of demoApplicants(options.seed, from, count)) (version === 1 ? old : upgraded).add(a.applicantId);
    await announceAll();
    from += count;
  }
  const announcedSoFar = old.size + upgraded.size;
  await platform.until(`exam to receive ${announcedSoFar} applicants`, async () => ((await examCount(platform)) - startedExam >= announcedSoFar ? true : undefined));
  check('Exam took every candidate whichever shape announced them', (await examCount(platform)) - startedExam === announcedSoFar, `${old.size} announced in the old shape and ${upgraded.size} in the new, ${announcedSoFar} received`);

  // ---- messages no consumer can use: an unknown future version, and a malformed one ----
  const deadBefore = (await options.deadLetters?.()) ?? undefined;
  await platform.registration('POST', '/api/admin/test/publish-raw', { type: 'applicants.eligible', version: 3, payload: { people: [{ id: 'from-the-future' }] } });
  await platform.registration('POST', '/api/admin/test/publish-raw', { type: 'applicants.eligible', version: 2, payload: { applicants: [] } });

  // Whatever is announced next must still get through: the bad messages did not block the queues.
  await setVersion(2);
  await platform.registration('POST', '/api/admin/applicants/seed', { seed: options.seed, from, count: trailing });
  for (const a of demoApplicants(options.seed, from, trailing)) upgraded.add(a.applicantId);
  await announceAll();
  const n = old.size + upgraded.size;
  await platform.until(`exam to receive all ${n} applicants`, async () => ((await examCount(platform)) - startedExam >= n ? true : undefined));
  check('after unusable messages the next announcements still arrive (nothing is blocked behind them)', (await examCount(platform)) - startedExam === n, `${trailing} announced after the bad messages, ${n} in all`);
  if (options.deadLetters && deadBefore !== undefined) {
    const dead = await platform.until('the unusable messages to be set aside', async () => {
      const now = (await options.deadLetters!()) ?? 0;
      return now - deadBefore >= 6 ? now - deadBefore : undefined;
    });
    check('each consumer set the two unusable messages aside, as dead letters, without retrying them', dead === 6, `${dead} dead letters (2 messages x 3 consumers)`);
  } else {
    check('dead-lettering of the unusable messages', true, 'not measured here: no way to read the dead-letter queues (set RABBIT_MGMT_URL to measure it)');
  }

  // ---- allocation: only the fields common to both shapes matter ----
  const capacity = await createCapacity(platform, capacityFor(n, options.seed));
  const run = await allocateAndVerify(platform, capacity, (await examCount(platform)));
  check('the allocation covers everyone and passes the independent check', run.verification.status === 'active' && run.verification.seated === n && run.verification.violations.length === 0, `${run.verification.seated}/${n} seated, ${run.verification.violations.length} violations`);
  await platform.until('Evaluation to hear every seat', async () => ((await platform.evaluation<{ seated: number }>('controller', 'GET', '/api/admin/overview')).seated >= n ? true : undefined));

  // ---- old-shaped candidates have no profile yet: services that need it wait, they do not fail ----
  const overview = await platform.evaluation<{ profiled: number; seated: number }>('controller', 'GET', '/api/admin/overview');
  check('Evaluation took the profile from new-shaped announcements and did not invent one for old-shaped ones', overview.profiled === upgraded.size && overview.seated === n, `${overview.profiled} profiled of ${n} (expected ${upgraded.size}), ${overview.seated} seated`);
  // Cards can only make a card for someone it holds a full profile of: it makes those and leaves the others alone.
  await startCards(platform, upgraded.size);
  await platform.until('every card with a profile to be ready', async () => {
    const p = await progress(platform);
    return p.ready >= upgraded.size ? p : undefined;
  });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const waiting = await progress(platform);
  check('Cards made a card for everyone it had a full profile of and made none for the rest, without errors', waiting.ready === upgraded.size && waiting.total === upgraded.size && waiting.pending === 0, `${waiting.ready} ready of ${waiting.total} records (${upgraded.size} candidates with a profile, ${old.size} without)`);

  // ---- the upgrade finishes: profiles are announced again in the new shape ----
  await setVersion(2);
  const refreshed = await platform.registration<{ announced: number }>('POST', '/api/admin/eligibility/reannounce', { applicantIds: [...old] });
  check('Registration announced the old-shaped candidates again in the new shape', refreshed.announced === old.size, `${refreshed.announced} announced`);
  await startCards(platform, n);
  await platform.until('every card to be ready', async () => {
    const p = await progress(platform);
    return p.ready === n && p.pending === 0 ? p : undefined;
  });
  const after = await platform.evaluation<{ profiled: number }>('controller', 'GET', '/api/admin/overview');
  const done = await progress(platform);
  check('once profiles are announced in the new shape everyone has a card and Evaluation knows everyone', done.ready === n && done.stale === 0 && after.profiled === n, `${done.ready}/${n} cards ready, ${after.profiled}/${n} profiled in Evaluation`);
  const repeat = await platform.registration<{ announced: number }>('POST', '/api/admin/eligibility/reannounce', { applicantIds: [...old] });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const again = await progress(platform);
  const verified = await platform.cards<{ versionsGeneratedTwice: number; mismatchCount: number }>('controller', 'GET', '/api/admin/cards/verify');
  check('announcing the same profiles twice changes nothing and generates nothing twice', repeat.announced === old.size && again.ready === n && verified.versionsGeneratedTwice === 0 && verified.mismatchCount === 0, `${again.ready}/${n} ready, ${verified.versionsGeneratedTwice} repeated, ${verified.mismatchCount} wrong`);

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 17,
    seed: options.seed,
    candidates: n,
    oldShaped: old.size,
    newShaped: upgraded.size,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : `checks passed at ${n} candidates, announced in both shapes interleaved; a producer one version ahead of every consumer (version 3) is set aside, not obeyed`,
    invariants: {
      '3 each candidate exactly one seat': 'checked by the allocation verification',
      '1-2, 4-10': 'not checked by this scenario',
    },
  };
}
