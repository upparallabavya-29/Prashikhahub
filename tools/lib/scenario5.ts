/**
 * Scenario 5: a candidate changes their photo after the cards were made. Only their card is made
 * again, ahead of the bulk work (even while the bulk lane is paused); the old card's QR code stops
 * being valid everywhere at once, and nobody else's card changes.
 */
import { candidateJson, candidateToken, checkQr, newPhoto, progress, startCards, uploadPhoto, type CardState } from './cards-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import { preparePopulation } from './population';
import type { Check } from './scenario2';

export async function scenario5(config: PlatformConfig, options: { seed: number; scale?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const { seats } = await preparePopulation(platform, config, options.seed, options.scale ?? 120);
  const n = seats.length;

  await startCards(platform, n);
  await platform.until(`all ${n} cards`, async () => ((await progress(platform)).ready === n ? true : undefined));
  const mine = seats[Math.floor(n / 3)]!;
  const bystander = seats[Math.floor(n / 2)]!;
  const token = await candidateToken(platform, config, mine.applicantId);
  const download = async (t: string) => {
    const r = await fetch(`${config.cardsUrl}/api/cards/me/download`, { headers: { authorization: `Bearer ${t}` } });
    return { status: r.status, version: r.headers.get('x-card-version'), bytes: Buffer.from(await r.arrayBuffer()) };
  };
  const before = await download(token);
  const bystanderBefore = await download(await candidateToken(platform, config, bystander.applicantId));
  check('version 1 of the card is valid before the change', before.status === 200 && (await checkQr(platform, config, mine.applicantId, 1)).status === 'valid', `v${before.version}`);

  // The bulk lane is paused (as if overloaded); a photo change must still be served.
  await platform.cards('controller', 'POST', '/api/admin/cards/lanes/bulk', { paused: true });
  const photo = await uploadPhoto(config, token, newPhoto(1));
  check('the new photo gets a new photo version', photo.photoVersion >= 1, `photo version ${photo.photoVersion}`);
  const state = await platform.until('the new card to be ready', async () => {
    const s = await candidateJson<CardState>(config, `${config.cardsUrl}/api/cards/me`, token);
    return s.body.state === 'ready' && s.body.version === 2 ? s.body : undefined;
  });
  check('the card is made again through the urgent lane while the bulk lane is paused', state.version === 2, JSON.stringify(state));
  await platform.cards('controller', 'POST', '/api/admin/cards/lanes/bulk', { paused: false });

  const after = await download(token);
  check('the new card is a different document', after.status === 200 && after.version === '2' && !after.bytes.equals(before.bytes), `v${after.version}, ${after.bytes.length} bytes`);
  await platform.until('the public read model to invalidate version 1', async () => ((await checkQr(platform, config, mine.applicantId, 1)).status === 'replaced' ? true : undefined));
  check('the old QR code is now rejected and the new one accepted', (await checkQr(platform, config, mine.applicantId, 1)).status === 'replaced' && (await checkQr(platform, config, mine.applicantId, 2)).status === 'valid', 'v1 replaced, v2 valid');

  // Sending the very same photo again changes nothing.
  await uploadPhoto(config, token, newPhoto(1));
  const again = await candidateJson<CardState>(config, `${config.cardsUrl}/api/cards/me`, token);
  check('uploading the same photo again does not create another version', again.body.version === 2, `version ${again.body.version}`);

  // Nobody else was disturbed.
  const bystanderAfter = await download(await candidateToken(platform, config, bystander.applicantId));
  check('other candidates’ cards are untouched', bystanderAfter.bytes.equals(bystanderBefore.bytes) && bystanderAfter.version === bystanderBefore.version, `v${bystanderAfter.version}`);
  const p = await progress(platform);
  check('no card is missing or stale', p.ready === n && p.stale === 0 && p.pending === 0, JSON.stringify(p));

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 5,
    seed: options.seed,
    candidates: n,
    checks,
    ok,
    verdict: ok ? `all scenario 5 checks passed at ${n} candidates` : 'FAILED',
    invariants: { '8 a replaced card is invalid everywhere including its QR': ok ? 'checked: holds' : 'checked: VIOLATED', '1-7, 9, 10': 'not checked by this scenario' },
  };
}
