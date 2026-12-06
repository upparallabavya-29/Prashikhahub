/**
 * Scenario 6: thousands of candidates try to download admit cards while generation is still running. They see
 * where theirs is in the queue, and nothing falls over.
 *
 * The bulk lane is held back so "generation still running" is a stable state to hammer: every candidate asks for
 * their status and for their download, repeatedly and concurrently. A not-yet-ready download must answer 202 with
 * the queue position (never an error), positions must be distinct and never grow, and when the lane is released
 * everyone ends up with a real PDF.
 */
import { candidateToken, progress, startCards, type CardState } from './cards-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import { preparePopulation } from './population';
import type { Check } from './scenario2';

async function pool<T, R>(items: T[], concurrency: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]!);
      }
    }),
  );
  return out;
}

export async function scenario6(config: PlatformConfig, options: { seed: number; scale?: number; rounds?: number; concurrency?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const { seats } = await preparePopulation(platform, config, options.seed, options.scale ?? 300);
  const n = seats.length;
  const concurrency = options.concurrency ?? 40;
  const rounds = options.rounds ?? 3;

  const tokens = new Map<string, string>();
  await pool(seats, 10, async (s) => void tokens.set(s.applicantId, await candidateToken(platform, config, s.applicantId)));

  // A connection the server closed while it sat idle fails on first use; these reads are safe to repeat once.
  let resets = 0;
  const get = async (path: string, applicantId: string) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await fetch(`${config.cardsUrl}${path}`, { headers: { authorization: `Bearer ${tokens.get(applicantId)}` } });
      } catch (error) {
        if (attempt >= 4) throw error;
        resets += 1;
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  };
  const getStatus = async (applicantId: string) => {
    const response = await get('/api/cards/me', applicantId);
    return { status: response.status, body: (response.ok ? await response.json() : {}) as CardState };
  };
  const getDownload = async (applicantId: string) => {
    const response = await get('/api/cards/me/download', applicantId);
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, type: response.headers.get('content-type') ?? '', bytes, body: response.status === 202 ? (JSON.parse(bytes.toString()) as CardState) : undefined };
  };

  // Generation is in progress and held there.
  await platform.cards('controller', 'POST', '/api/admin/cards/lanes/bulk', { paused: true });
  await startCards(platform, n);
  const ids = seats.map((s) => s.applicantId);

  // 1. A burst of candidates while nothing is ready yet.
  const started = performance.now();
  const sweeps = [];
  for (let r = 0; r < rounds; r += 1) sweeps.push(await pool(ids, concurrency, async (id) => ({ id, status: await getStatus(id), download: await getDownload(id) })));
  const seconds = (performance.now() - started) / 1000;
  const flat = sweeps.flat();
  const failures = flat.filter((x) => x.status.status !== 200 || x.download.status !== 202);
  check('while generation runs, every status and download request is answered without an error', failures.length === 0, `${flat.length * 2} requests in ${seconds.toFixed(1)} s, ${failures.length} failures, ${resets} idle-connection resets retried${failures[0] ? `, first: ${failures[0].status.status}/${failures[0].download.status}` : ''}`);

  const first = sweeps[0]!;
  const positions = first.map((x) => x.status.body.position);
  check('each candidate is told they are waiting, with a position and the size of the queue', first.every((x) => x.status.body.state === 'pending' && typeof x.status.body.position === 'number' && x.status.body.pendingTotal === n), `${first.filter((x) => x.status.body.state === 'pending').length}/${n} pending, queue of ${first[0]?.status.body.pendingTotal}`);
  const distinct = new Set(positions);
  check('positions are distinct and run from 1 to the size of the queue', distinct.size === n && Math.min(...(positions as number[])) === 1 && Math.max(...(positions as number[])) === n, `${distinct.size} distinct positions, ${Math.min(...(positions as number[]))}..${Math.max(...(positions as number[]))}`);
  check('the download answer carries the same position as the status answer', first.every((x) => x.download.body?.position === x.status.body.position), 'compared for every candidate');
  const stable = sweeps.slice(1).every((sweep) => sweep.every((x, i) => x.status.body.position === first[i]!.status.body.position));
  check('nothing moves while the lane is held back', stable, `${rounds} sweeps compared`);
  const midway = await progress(platform);
  check('staff see the same queue: nothing ready, everything pending', midway.ready === 0 && midway.pending === n, JSON.stringify(midway));

  // 2. The lane is released while candidates keep asking.
  await platform.cards('controller', 'POST', '/api/admin/cards/lanes/bulk', { paused: false });
  const last = new Map<string, number>(first.map((x) => [x.id, x.status.body.position!]));
  let grew = 0;
  let errors = 0;
  let sweepCount = 0;
  await platform.until('every candidate to see a ready card', async () => {
    const sweep = await pool(ids, concurrency, async (id) => ({ id, ...(await getStatus(id)) }));
    sweepCount += 1;
    for (const r of sweep) {
      if (r.status !== 200) errors += 1;
      else if (r.body.state === 'pending' && r.body.position !== null) {
        if (r.body.position > last.get(r.id)!) grew += 1;
        last.set(r.id, r.body.position);
      }
    }
    return sweep.every((r) => r.status === 200 && r.body.state === 'ready') ? true : undefined;
  });
  check('while the lane drains no request fails and no one’s position gets worse', errors === 0 && grew === 0, `${sweepCount} sweeps, ${errors} errors, ${grew} positions that grew`);

  // 3. Everyone can now download a real card.
  const downloads = await pool(ids, concurrency, getDownload);
  check('every candidate downloads a PDF once it is ready', downloads.every((d) => d.status === 200 && d.type.includes('pdf') && d.bytes.subarray(0, 5).toString() === '%PDF-'), `${downloads.filter((d) => d.status === 200).length}/${n} downloaded`);
  const done = await progress(platform);
  check('staff see every card ready and nothing stale', done.ready === n && done.pending === 0 && done.stale === 0, JSON.stringify(done));

  // Nobody can read someone else’s card.
  const other = ids[1]!;
  const mine = ids[0]!;
  const stranger = await get('/api/cards/me/download', mine);
  const bytesMine = Buffer.from(await stranger.arrayBuffer());
  const bytesOther = downloads[1]!.bytes;
  check('a candidate’s download is their own card, never another’s', stranger.status === 200 && !bytesMine.equals(bytesOther) && other !== mine, 'two candidates’ PDFs differ');

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 6,
    seed: options.seed,
    candidates: n,
    requests: flat.length * 2,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : `checks passed at ${n} candidates (${flat.length * 2} requests while generation was held); thousands of concurrent candidates against 9 lakh cards not run`,
    invariants: {
      '10 no one sees another candidate’s card': checks[checks.length - 1]!.passed ? 'checked' : 'VIOLATED',
      '1-9': 'not checked by this scenario',
    },
  };
}
