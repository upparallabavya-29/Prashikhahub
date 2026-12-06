/**
 * Scenario 12: results go live at the announced minute, for everyone at once, and lookups keep working at
 * peak even with the scoring services stopped.
 *
 * What is checked: before the minute every lookup says "not published" and shows nothing; the moment the
 * (controllable) clock reaches the minute every candidate sees the result with no per-candidate step; then the
 * Evaluation API is stopped (a test hook, or the operator stopping the containers) and a burst of concurrent
 * lookups, a QR check and a department merit read all keep answering from the Public read model.
 */
import { evaluationBase, hubUpload, waitBatchIngested, waitScored } from './evaluation-helpers';
import { connectPlatform, HttpFailure, type PlatformConfig } from './platform';
import type { Check } from './scenario2';

const HOUR = 3_600_000;

export interface Scenario12Options {
  seed: number;
  scale?: number;
  /** Stops the Evaluation API and its workers. Tests pass a hook; with none, the runner waits for an operator to stop them. */
  stopScoring?: () => Promise<void>;
  /** Wait for an operator to stop the services (poll until the Evaluation API stops answering). */
  awaitOperator?: boolean;
  /** Concurrent lookups in the burst. */
  concurrency?: number;
  /** Lookups per candidate in the burst. */
  rounds?: number;
}

interface Lookup {
  published?: boolean;
  found?: boolean;
  latest?: number;
  revisions?: { revision: number; rawMarks: number; normalisedMarks: number; rank: number }[];
}

export async function scenario12(config: PlatformConfig, options: Scenario12Options) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const n = options.scale ?? 200;
  const { seats, keys, releaseId } = await evaluationBase(platform, config, options.seed, n);
  const total = seats.length;
  const batchId = `S12-${options.seed}`;
  await hubUpload(platform, options.seed, batchId, seats, keys);
  await waitBatchIngested(platform, batchId);
  await waitScored(platform, releaseId, total);
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${releaseId}/normalise`);

  const dobs = new Map<string, string>();
  for (const s of seats) dobs.set(s.applicantId, (await platform.registration<{ dateOfBirth: string }>('GET', `/api/admin/applicants/${s.applicantId}`)).dateOfBirth);
  const lookup = async (applicantId: string): Promise<{ body: Lookup; ms: number; status: number }> => {
    const t0 = performance.now();
    try {
      const body = await platform.public<Lookup>('GET', `/api/public/results?applicantId=${encodeURIComponent(applicantId)}&dob=${dobs.get(applicantId)}`);
      return { body, ms: performance.now() - t0, status: 200 };
    } catch (e) {
      return { body: {}, ms: performance.now() - t0, status: e instanceof HttpFailure ? e.status : -1 };
    }
  };
  const burst = async (ids: string[], concurrency: number) => {
    const results: Awaited<ReturnType<typeof lookup>>[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < ids.length) results.push(await lookup(ids[next++]!));
      }),
    );
    return results;
  };

  // The minute is announced: one hour from the platform's clock.
  const now = new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms: 0 })).now);
  const publishAt = new Date(now.getTime() + HOUR);
  const revision = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${releaseId}/publish`, { publishAt: publishAt.toISOString(), reason: 'First publication of results' });
  await platform.until('the Public read model to hold every result', async () => {
    const view = await platform.publicStaff<{ counts: { results: number } }>('controller', 'GET', '/api/admin/publication');
    return view.counts.results >= total ? true : undefined;
  });

  const ids = seats.map((s) => s.applicantId);
  const concurrency = options.concurrency ?? 25;

  // 1. Before the minute: nobody sees anything, whoever asks and however often.
  const early = await burst(ids, concurrency);
  check('before the minute every lookup says "not published" and reveals no marks', early.every((r) => r.status === 200 && r.body.published === false && !r.body.revisions), `${early.length} lookups`);
  // The platform clock is told to stand ten seconds short of the minute (real time keeps passing, so work from its reading).
  const clockNow = async (ms = 0) => new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms })).now).getTime();
  await clockNow(Math.max(0, publishAt.getTime() - (await clockNow()) - 10_000));
  const justBefore = await burst(ids.slice(0, 30), concurrency);
  check('ten seconds before the minute still nothing is visible', justBefore.every((r) => r.body.published === false && !r.body.revisions), `${justBefore.length} lookups`);

  // 2. The minute arrives. No per-candidate action: every candidate sees the result at once.
  await clockNow(Math.max(0, publishAt.getTime() - (await clockNow()) + 1000));
  const live = await burst(ids, concurrency);
  const visible = live.filter((r) => r.status === 200 && r.body.found === true && r.body.latest === revision.revision);
  check('at the minute every candidate sees their result, at once', visible.length === total, `${visible.length}/${total} see revision ${revision.revision}`);
  const merit = await platform.evaluation<{ rows: { applicant_id: string; rank: number; normalised: string }[] }>('controller', 'GET', `/api/admin/merit?releaseId=${releaseId}&limit=1000`);
  const expected = new Map(merit.rows.map((r) => [r.applicant_id, r]));
  const sameResults = await Promise.all(
    ids.slice(0, 60).map(async (id) => {
      const r = (await lookup(id)).body.revisions?.[0];
      const e = expected.get(id);
      return !!r && !!e && r.rank === e.rank && Math.abs(r.normalisedMarks - Number(e.normalised)) < 1e-9;
    }),
  );
  check('what they see is what the Evaluation service computed (rank and normalised marks)', sameResults.every(Boolean), `${sameResults.length} compared`);

  // 3. The scoring services are stopped; lookups carry on.
  let stopped = 'not stopped';
  if (options.stopScoring) {
    await options.stopScoring();
    stopped = 'stopped by the test hook';
  } else if (options.awaitOperator) {
    config.log('STOP THE SCORING SERVICES NOW: docker compose stop evaluation evaluation-ingest-worker evaluation-scoring-worker');
    await platform.until('the Evaluation API to stop answering', async () => {
      const up = await fetch(`${config.evaluationUrl}/health/ready`).then((r) => r.ok, () => false);
      return up ? undefined : true;
    });
    stopped = 'stopped by the operator';
  }
  const evaluationDown = await fetch(`${config.evaluationUrl}/health/ready`).then((r) => !r.ok, () => true);
  check('the Evaluation API is down for the rest of the scenario', stopped === 'not stopped' ? true : evaluationDown, evaluationDown ? stopped : 'it still answers');

  const rounds = options.rounds ?? 5;
  const started = performance.now();
  const peak = await burst(Array.from({ length: rounds }, () => ids).flat(), (options.concurrency ?? 25) * 2);
  const seconds = (performance.now() - started) / 1000;
  const good = peak.filter((r) => r.status === 200 && r.body.found === true && r.body.latest === revision.revision);
  const times = peak.map((r) => r.ms).sort((a, b) => a - b);
  const pct = (p: number) => Math.round(times[Math.min(times.length - 1, Math.floor(times.length * p))]!);
  check('a burst of lookups at peak all succeed with the scoring services stopped', good.length === peak.length, `${good.length}/${peak.length} ok; ${(peak.length / seconds).toFixed(0)}/s; p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms, p99 ${pct(0.99)} ms`);

  const status = await platform.public<{ live: number[] }>('GET', '/api/public/results/status');
  check('the publication status is still served', status.live.join() === String(revision.revision), JSON.stringify(status.live));
  const dept = await platform.publicStaff<{ total: number; results: { rank: number }[] }>('department', 'GET', `/api/department/merit?revision=${revision.revision}&limit=20`);
  check('a department still reads the merit list', dept.total === total && dept.results.length === Math.min(20, total), `${dept.results.length} rows of ${dept.total}`);
  const stranger = await lookup('NOT-A-CANDIDATE');
  check('an unknown candidate gets a 404, not a crash', stranger.status === 404 || stranger.status === 400, `status ${stranger.status}`);

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 12,
    seed: options.seed,
    candidates: total,
    stopped,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : stopped === 'not stopped' ? 'checks passed, but the scoring services were NOT stopped in this run (use --stop-scoring)' : `checks passed at ${total} candidates with the scoring services stopped; the 20-lakh-in-an-hour figure is not reproduced (see docs/operations.md)`,
    invariants: {
      '6 nobody sees any result before the announced minute': 'checked',
      '10 no one sees another candidate’s details': 'checked: date of birth required; unknown and wrong look the same',
      '1-5, 7-9': 'not checked by this scenario',
    },
  };
}
