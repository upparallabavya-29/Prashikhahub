/**
 * Scenario 3: a centre cancels. Its candidates are moved without disturbing anyone else, their admit cards are
 * reissued, their old cards show as invalid (QR included), and each of them is notified exactly once.
 *
 * The centre with the most candidates is the one that cancels (the brief's "900 candidates", scaled down).
 * Before and after, every seat is read through the Exam API and compared: the only seats that may differ are the
 * movers'. Cards are generated first so the reissue and the invalidation are real, and the SMS vendor's own count
 * proves each mover was messaged once.
 */
import { candidateJson, candidateToken, checkQr, progress, startCards, verifyAll, type CardState } from './cards-helpers';
import { connectPlatform, HttpFailure, type PlatformConfig } from './platform';
import { preparePopulation, type Seat } from './population';
import type { Check } from './scenario2';

interface VendorStats {
  accepted: number;
  distinctMessages: number;
  delivered: number;
  dropped: number;
}
interface CancelResult {
  runId: string;
  runSeq: number;
  moved: number;
  centre: string;
  previousRunId: string;
  outputHash: string;
}
interface Verification {
  status: string;
  seated: number;
  violations: string[];
}

async function allSeats(platform: Awaited<ReturnType<typeof connectPlatform>>): Promise<Seat[]> {
  const seats: Seat[] = [];
  let after = '';
  for (;;) {
    const page = await platform.exam<{ seats: Seat[]; next: string | null }>('GET', `/api/admin/seats?after=${encodeURIComponent(after)}&limit=1000`);
    seats.push(...page.seats);
    if (!page.next) return seats;
    after = page.next;
  }
}

export async function scenario3(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });

  // More seats than candidates than usual: a centre can only close if the others can absorb its people.
  const { seats: seated } = await preparePopulation(platform, config, options.seed, options.scale ?? 300, { headroom: 1.3 });
  const n = seated.length;
  await platform.sms('POST', '/control/config', { dropRate: 0, duplicateReceipts: false, receiptDelayMs: 100 });

  // Admit cards exist for everyone before the centre cancels.
  await startCards(platform, n);
  await platform.until(`all ${n} cards`, async () => ((await progress(platform)).ready === n ? true : undefined));
  const cardsBefore = await verifyAll(platform);
  check('every candidate had a valid admit card before the cancellation', cardsBefore.ready === n && cardsBefore.pending === 0, `${cardsBefore.ready}/${n} ready`);

  // The busiest centre cancels.
  const perCentre = new Map<string, Seat[]>();
  for (const s of seated) perCentre.set(s.centre, [...(perCentre.get(s.centre) ?? []), s]);
  const [centre, victims] = [...perCentre.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))[0]!;
  const moverIds = new Set(victims.map((v) => v.applicantId));
  config.log(`centre ${centre} cancels; ${victims.length} of ${n} candidates must move`);
  const before = await allSeats(platform);
  const beforeById = new Map(before.map((s) => [s.applicantId, s]));

  // Before the cancellation, the movers' QR codes are valid.
  const sample = victims.slice(0, 5);
  const qrBefore = await Promise.all(sample.map((s) => checkQr(platform, config, s.applicantId, 1)));
  check('before the cancellation the movers’ QR codes are valid', qrBefore.every((q) => q.status === 'valid'), qrBefore.map((q) => q.status).join(','));

  // ---- the cancellation ----
  const cancelled = await platform.exam<CancelResult>('POST', `/api/admin/centres/${centre}/cancel`, { reason: 'Centre unavailable: venue closed' });
  check('the cancellation moved exactly the candidates seated at that centre', cancelled.moved === victims.length, `${cancelled.moved} moved, ${victims.length} were seated there`);
  const repeat = await platform.exam('POST', `/api/admin/centres/${centre}/cancel`, { reason: 'again' }).then(
    () => 'accepted',
    (e: unknown) => (e instanceof HttpFailure ? String(e.status) : 'error'),
  );
  check('cancelling the same centre twice is refused', repeat === '409', `status ${repeat}`);
  const verification = await platform.exam<Verification>('GET', `/api/admin/allocations/${cancelled.runId}/verify`);
  check('the new allocation passes the independent check (no overfill, one seat each, accessibility met)', verification.status === 'active' && verification.violations.length === 0 && verification.seated === n, `status ${verification.status}, ${verification.violations.length} violations, ${verification.seated}/${n} seated`);

  // ---- nobody else was disturbed ----
  const after = await allSeats(platform);
  const afterById = new Map(after.map((s) => [s.applicantId, s]));
  const same = (a: Seat, b: Seat) => a.centre === b.centre && a.shift === b.shift && a.seatNo === b.seatNo;
  const changed = before.filter((b) => !same(b, afterById.get(b.applicantId)!));
  const disturbed = changed.filter((b) => !moverIds.has(b.applicantId));
  check('every candidate still holds exactly one seat', after.length === n && afterById.size === n, `${after.length} seats for ${n} candidates`);
  check('nobody who did not need to move was disturbed', disturbed.length === 0 && changed.length === victims.length, `${changed.length} seats changed, ${disturbed.length} of them not at the cancelled centre`);
  check('nobody is seated at the cancelled centre any more', after.every((s) => s.centre !== centre), `${after.filter((s) => s.centre === centre).length} still there`);
  const taken = new Set<string>();
  let doubled = 0;
  for (const s of after) {
    const key = `${s.centre}/${s.shift}/${s.seatNo}`;
    if (taken.has(key)) doubled += 1;
    taken.add(key);
  }
  check('no seat was given to two candidates', doubled === 0, `${doubled} seats doubled`);

  // ---- cards are reissued, old ones are invalid everywhere ----
  await platform.until('the reissued cards', async () => {
    const p = await progress(platform);
    return p.ready === n && p.stale === 0 && p.pending === 0 ? p : undefined;
  });
  const cardsAfter = await verifyAll(platform);
  check('every mover has a new card and nobody else’s was touched', cardsAfter.candidatesWithReplacedCards === victims.length && cardsAfter.ready === n, `${cardsAfter.candidatesWithReplacedCards} replaced of ${victims.length} movers; ${cardsAfter.ready}/${n} ready`);
  check('no card version was generated twice', cardsAfter.versionsGeneratedTwice === 0 && cardsAfter.missingObjects === 0 && cardsAfter.mismatchCount === 0, `${cardsAfter.versionsGeneratedTwice} repeated, ${cardsAfter.missingObjects} missing, ${cardsAfter.mismatchCount} wrong`);
  const qrOld = await Promise.all(sample.map((s) => checkQr(platform, config, s.applicantId, 1)));
  const qrNew = await Promise.all(sample.map((s) => checkQr(platform, config, s.applicantId, 2)));
  check('a mover’s old QR code now shows as invalid and the new one as valid', qrOld.every((q) => q.status === 'replaced') && qrNew.every((q) => q.status === 'valid'), `old ${qrOld.map((q) => q.status).join(',')}; new ${qrNew.map((q) => q.status).join(',')}`);
  const bystanders = seated.filter((s) => !moverIds.has(s.applicantId)).slice(0, 5);
  const qrOthers = await Promise.all(bystanders.map((s) => checkQr(platform, config, s.applicantId, 1)));
  check('everyone else’s QR code is still valid', qrOthers.every((q) => q.status === 'valid'), qrOthers.map((q) => q.status).join(','));
  const mover = sample[0]!;
  const token = await candidateToken(platform, config, mover.applicantId);
  const own = await candidateJson<CardState>(config, `${config.cardsUrl}/api/cards/me`, token);
  const newSeat = afterById.get(mover.applicantId)!;
  check('a mover sees their new card status and new centre', own.body.state === 'ready' && own.body.version === 2 && !same(beforeById.get(mover.applicantId)!, newSeat), JSON.stringify(own.body));

  // ---- each mover is told once ----
  await platform.until('every mover to be notified', async () => {
    const stats = await platform.sms<VendorStats>('GET', '/control/stats');
    return stats.accepted >= victims.length ? stats : undefined;
  });
  const summary = await platform.until('every notification to be delivered', async () => {
    const s = await platform.notifications<{ notifications: { total: number; reached: number }; duplicateChannelDeliveries: number }>('controller', 'GET', '/api/admin/notifications/summary');
    return s.notifications.reached === victims.length ? s : undefined;
  });
  const sms = await platform.sms<VendorStats>('GET', '/control/stats');
  check('each mover was messaged exactly once (the vendor’s own count)', sms.accepted === victims.length && sms.distinctMessages === victims.length, `${sms.accepted} accepted, ${sms.distinctMessages} distinct, ${victims.length} movers`);
  check('no notification is sent twice on a channel and only movers were told', summary.duplicateChannelDeliveries === 0 && summary.notifications.total === victims.length, `${summary.notifications.total} notifications, ${summary.duplicateChannelDeliveries} duplicates`);
  const mine = (await platform.notifications<{ notifications: { kind: string; channel: string | null; delivery: string | null }[] }>('controller', 'GET', `/api/admin/notifications/candidate/${mover.applicantId}`)).notifications;
  check('a mover has one seat-change notification, delivered by SMS', mine.length === 1 && mine[0]!.kind === 'seat' && mine[0]!.channel === 'sms' && mine[0]!.delivery === 'delivered', JSON.stringify(mine));

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 3,
    seed: options.seed,
    candidates: n,
    centre,
    moved: victims.length,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : victims.length >= 900 ? 'PASSED with a centre of 900 or more candidates' : `checks passed with ${victims.length} movers of ${n} candidates; the brief's 900 at 9 lakh not run`,
    invariants: {
      '2 no centre and shift over capacity': checks.some((c) => c.name.includes('independent check') && c.passed) ? 'checked by the SQL verification' : 'VIOLATED',
      '3 each candidate exactly one seat': checks.filter((c) => c.name.includes('exactly one seat') || c.name.includes('two candidates')).every((c) => c.passed) ? 'checked: holds' : 'VIOLATED',
      '8 replaced card invalid everywhere including QR': 'checked',
      '9 notified once per channel': 'checked',
      '1, 4-7, 10': 'not checked by this scenario',
    },
  };
}
