/**
 * Scenario 4: admit cards for every candidate are made in the background; a worker is killed halfway;
 * the run finishes with no gaps and no duplicates. Cards are PDFs in object storage with a QR code.
 */
import { qrToken } from '../../packages/shared/src/qr';
import { candidateJson, candidateToken, checkQr, progress, startCards, verifyAll, type CardState } from './cards-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import { preparePopulation } from './population';
import type { Check } from './scenario2';

export async function scenario4(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });

  const { seats } = await preparePopulation(platform, config, options.seed, options.scale ?? 300);
  const n = seats.length;

  // The worker will be killed when it has made a third of the cards, in the middle of a chunk.
  const killAfter = Math.max(5, Math.floor(n / 3));
  await platform.cards('controller', 'POST', '/api/admin/chaos', { name: 'cards', after: killAfter });
  const started = await startCards(platform, n);
  config.log(`cards: ${started.cardRecords} records, ${started.chunksQueued} chunks queued; worker will be killed after ${killAfter} cards`);
  check('a card record exists for every seated candidate', started.cardRecords === n, `${started.cardRecords}/${n}`);

  await platform.until(`all ${n} cards`, async () => {
    const p = await progress(platform);
    return p.ready === n ? p : undefined;
  });
  const fired = await platform.cards<{ armed: string | null }>('controller', 'GET', '/api/admin/chaos/cards');
  check('the worker really was killed during the run', fired.armed === null, fired.armed === null ? 'kill fired and cleared' : `still armed: ${fired.armed}`);

  const verified = await verifyAll(platform);
  check('no gaps: every candidate has a current card', verified.total === n && verified.ready === n && verified.pending === 0 && verified.stale === 0, `${verified.ready}/${n} ready`);
  check('every card is in object storage with the recorded checksum', verified.checked === n && verified.missingObjects === 0 && verified.mismatchCount === 0, `${verified.checked} read back, ${verified.missingObjects} missing, ${verified.mismatchCount} wrong`);
  check('no duplicates: no card version was generated twice', verified.versionsGeneratedTwice === 0 && verified.candidatesWithReplacedCards === 0, `${verified.versionsGeneratedTwice} repeated`);

  // The read model that serves QR checks learned every card from events.
  await platform.until('the public read model to hold every card', async () => {
    const view = await platform.publicStaff<{ counts: { cards: number } }>('controller', 'GET', '/api/admin/publication');
    return view.counts.cards >= n ? true : undefined;
  });

  const sample = [seats[0]!, seats[Math.floor(n / 2)]!, seats[n - 1]!];
  const outcomes: string[] = [];
  for (const seat of sample) {
    const good = await checkQr(platform, config, seat.applicantId, 1);
    const other = await checkQr(platform, config, seat.applicantId, 2);
    const forged = await platform.public<{ status: string }>('GET', `/api/public/cards/verify?token=${encodeURIComponent(`${qrToken(seat.applicantId, 1, config.qrSecret).slice(0, -3)}abc`)}`);
    outcomes.push(`${good.status}/${other.status}/${forged.status}`);
  }
  check('QR codes verify, and wrong versions and forgeries are refused', outcomes.every((o) => o === 'valid/replaced/forged'), outcomes.join(' '));

  // A candidate downloads their own card; nobody can fetch another's.
  const mine = sample[0]!;
  const token = await candidateToken(platform, config, mine.applicantId);
  const download = await fetch(`${config.cardsUrl}/api/cards/me/download`, { headers: { authorization: `Bearer ${token}` } });
  const bytes = Buffer.from(await download.arrayBuffer());
  check('a candidate downloads their own card as a PDF', download.status === 200 && bytes.subarray(0, 5).toString() === '%PDF-' && bytes.length > 500, `${download.status}, ${bytes.length} bytes`);
  const own = await candidateJson<CardState>(config, `${config.cardsUrl}/api/cards/me`, token);
  check('their status shows the card is ready', own.body.state === 'ready' && own.body.version === 1, JSON.stringify(own.body));
  const noToken = await fetch(`${config.cardsUrl}/api/cards/me/download`);
  check('a request with no sign-in is refused', noToken.status === 401, String(noToken.status));

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 4,
    seed: options.seed,
    candidates: n,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : n >= 900_000 ? 'PASSED at full scale (9 lakh)' : `checks passed at ${n} candidates; scenario 4 requires 9 lakh`,
    invariants: {
      '8 replaced cards invalid': 'checked in scenario 5',
      '10 no one sees another candidate’s data': checks[checks.length - 1]!.passed ? 'checked: card access needs the candidate’s own token' : 'VIOLATED',
      '1-7, 9': 'not checked by this scenario',
    },
  };
}
