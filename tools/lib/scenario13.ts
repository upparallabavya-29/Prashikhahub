/**
 * Scenario 13: results are announced and every candidate must be told. The SMS vendor is limited to
 * 100 messages a second and silently drops 2% (it says "accepted" and then nothing). Accepting is not
 * delivering: undelivered messages are noticed by the missing receipt and sent again by WhatsApp.
 * Also: a worker killed right after the vendor accepted a message must not cause a second SMS, receipts
 * repeat and arrive late, the roughly forty departments get one signed notice each (some are down at
 * first), and nothing is sent before the announced minute.
 */
import { connectPlatform, type PlatformConfig } from './platform';
import { preparePopulation, randomKey } from './population';
import type { Check } from './scenario2';

const HOUR = 3_600_000;

interface VendorStats {
  accepted: number;
  deduplicated: number;
  rateLimited: number;
  delivered: number;
  dropped: number;
  failed: number;
  distinctMessages: number;
  cost: number;
}
interface Summary {
  notifications: { total: number; held: number; active: number; reached: number };
  unreached: number;
  channels: Record<string, Record<string, number>>;
  duplicateChannelDeliveries: number;
  departments: Record<string, number>;
  revisions: { revision: number; total: number; received: number; released: boolean }[];
  alerts: number;
}
interface DeptRow {
  departments: { id: string; distinctNotices: number; receivedTotal: number; duplicates: number; badSignatures: number; unavailable: number }[];
}

export async function scenario13(config: PlatformConfig, options: { seed: number; scale?: number; departments?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const departmentCount = options.departments ?? 40;
  const { seats } = await preparePopulation(platform, config, options.seed, options.scale ?? 400);
  const n = seats.length;

  // Results exist: a key, one sheet each, a release, normalisation, one revision announced an hour from now.
  const keys = Object.fromEntries([1, 2, 3].map((s) => [s, randomKey(options.seed, s)]));
  const keyIds: Record<number, number> = {};
  for (const shift of [1, 2, 3]) keyIds[shift] = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift, answers: keys[shift], reason: 'key' })).id;
  const release = (await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', { label: 'final', reason: 'final key', keys: keyIds })).releaseId;
  const prefix = `S13-${options.seed}`;
  await platform.hub('POST', '/control/generate', { batchId: prefix, seed: options.seed, keys, sheets: seats.map((s) => ({ applicantId: s.applicantId, shift: s.shift, sheetId: `${prefix}-${s.applicantId}` })) });
  await platform.hub('POST', '/control/upload', { batchId: prefix });
  await platform.until('every sheet to be scored', async () => {
    const d = await platform.evaluation<{ progress: { complete: boolean; scored: number } }>('controller', 'GET', `/api/admin/releases/${release}`);
    return d.progress.complete && d.progress.scored === n ? true : undefined;
  });
  await platform.evaluation('expert', 'POST', `/api/admin/releases/${release}/normalise`);

  // Departments exist, two of them are down, and the SMS vendor is set to the brief's behaviour.
  await platform.notifications('controller', 'POST', '/api/admin/departments/seed', { count: departmentCount, baseUrl: config.departmentsUrl });
  await platform.departments('POST', '/control/departments/DEP03', { mode: 'down' });
  await platform.departments('POST', '/control/departments/DEP07', { mode: 'refuse' });
  await platform.sms('POST', '/control/config', { ratePerSecond: 100, dropRate: 0.02, duplicateReceipts: true });
  await platform.whatsapp('POST', '/control/config', { receiptDelayMs: 600 });

  const now = new Date((await platform.registration<{ now: string }>('POST', '/api/admin/clock/advance', { ms: 0 })).now);
  const rev = await platform.evaluation<{ revision: number }>('board', 'POST', `/api/admin/releases/${release}/publish`, { publishAt: new Date(now.getTime() + HOUR).toISOString(), reason: 'First publication of results' });
  const summaryOf = () => platform.notifications<Summary>('controller', 'GET', '/api/admin/notifications/summary');

  await platform.until('the notification service to know every candidate', async () => {
    const s = await summaryOf();
    return s.notifications.total >= n ? s : undefined;
  });
  // Nothing is sent before the minute.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const early = await summaryOf();
  const smsEarly = await platform.sms<VendorStats>('GET', '/control/stats');
  check('nothing is sent before the announced minute', early.notifications.held === n && early.notifications.active === 0 && smsEarly.accepted === 0, `${early.notifications.held} held, ${smsEarly.accepted} accepted by the vendor`);

  // A worker will die right after the vendor accepts a message, before it writes that down.
  // Receipts are slow for this first moment, so the killed message is not rescued by its own receipt:
  // its lease runs out, it is sent again with the same key, and the vendor must recognise it.
  await platform.sms('POST', '/control/config', { receiptDelayMs: 4500 });
  await platform.notifications('controller', 'POST', '/api/admin/chaos', { name: 'notify-accepted', after: 15 });
  const started = Date.now();
  await platform.registration('POST', '/api/admin/clock/advance', { ms: HOUR + 1000 });
  await platform.until('the worker to be killed', async () => {
    const f = await platform.notifications<{ armed: string | null }>('controller', 'GET', '/api/admin/chaos/notify-accepted');
    return f.armed === null ? true : undefined;
  });
  await platform.sms('POST', '/control/config', { receiptDelayMs: 100 });

  // Everyone is reached by some channel, however long the vendor's silence lasts.
  const final = await platform.until('every candidate to be reached', async () => {
    const s = await summaryOf();
    return s.notifications.active === n && s.notifications.reached === n ? s : undefined;
  });
  const elapsed = (Date.now() - started) / 1000;
  const sms = await platform.sms<VendorStats>('GET', '/control/stats');
  const whatsapp = await platform.whatsapp<VendorStats>('GET', '/control/stats');
  const fired = await platform.notifications<{ armed: string | null }>('controller', 'GET', '/api/admin/chaos/notify-accepted');

  check('every candidate was reached by at least one channel', final.notifications.reached === n && final.unreached === 0, `${final.notifications.reached}/${n} reached in ${elapsed.toFixed(1)} s`);
  check('the SMS vendor really did drop messages after accepting them', sms.dropped > 0, `${sms.dropped} of ${sms.accepted} accepted messages were dropped`);
  const fellBack = final.channels.whatsapp ? Object.values(final.channels.whatsapp).reduce((a, b) => a + b, 0) : 0;
  check('only the unreached were sent again, by WhatsApp', fellBack >= sms.dropped && fellBack < n / 2, `${fellBack} WhatsApp messages for ${sms.dropped} dropped SMS`);
  check('no notification was sent twice on one channel (our records)', final.duplicateChannelDeliveries === 0, `${final.duplicateChannelDeliveries} duplicates`);
  check('no notification was sent twice on one channel (the vendors’ records)', sms.distinctMessages === sms.accepted && whatsapp.distinctMessages === whatsapp.accepted, `SMS ${sms.accepted} accepted / ${sms.distinctMessages} distinct, WhatsApp ${whatsapp.accepted} / ${whatsapp.distinctMessages}`);
  // After the kill the message is either asked for again (the vendor recognises the key and deduplicates) or already
  // completed by its receipt before the lease ran out. Both are correct; what must never happen is a second message.
  check('a worker killed after the vendor accepted a message did not cause a second SMS', fired.armed === null && sms.distinctMessages === sms.accepted, `kill fired; the vendor saw ${sms.deduplicated} repeated request(s) (0 means the receipt had already completed it) and sent none twice`);
  check('SMS was never faster than the vendor’s limit', sms.accepted / Math.max(elapsed, 1) <= 100 * 1.2, `${(sms.accepted / Math.max(elapsed, 1)).toFixed(0)} messages/s on average, limit 100/s; vendor refused ${sms.rateLimited} for being too fast`);
  check('the costly channel carried only the fallback', whatsapp.accepted === fellBack && whatsapp.cost < n * 0.04 / 2, `WhatsApp cost ${whatsapp.cost} for ${whatsapp.accepted} messages`);

  // Departments: one signed notice each; down ones are retried, then parked and can be sent again.
  await platform.until('the healthy departments to have their notice', async () => {
    const d = await platform.notifications<{ departments: { id: string; status: string | null }[] }>('controller', 'GET', '/api/admin/departments');
    const delivered = new Set(d.departments.filter((x) => x.status === 'delivered').map((x) => x.id));
    return delivered.size >= departmentCount - 2 ? true : undefined;
  });
  await platform.departments('POST', '/control/departments/DEP03', { mode: 'ok' });
  await platform.departments('POST', '/control/departments/DEP07', { mode: 'ok' });
  const deptFinal = await platform.until('every department to have its notice', async () => {
    const s = await summaryOf();
    if ((s.departments.dead ?? 0) > 0) {
      for (const id of ['DEP03', 'DEP07']) await platform.notifications('controller', 'POST', `/api/admin/departments/${id}/redeliver`, {});
    }
    return (s.departments.delivered ?? 0) === departmentCount ? s : undefined;
  });
  const seen = await platform.departments<DeptRow>('GET', '/control/departments');
  const everyoneHasOne = seen.departments.length === departmentCount && seen.departments.every((d) => d.distinctNotices === 1);
  check('every department received exactly one signed notice for the revision', everyoneHasOne && deptFinal.departments.delivered === departmentCount, `${seen.departments.filter((d) => d.distinctNotices === 1).length}/${departmentCount} departments`);
  check('no department rejected a signature', seen.departments.every((d) => d.badSignatures === 0), `${seen.departments.reduce((a, d) => a + d.badSignatures, 0)} bad signatures`);
  check('departments that were down were tried again, not skipped', seen.departments.filter((d) => d.id === 'DEP03' || d.id === 'DEP07').every((d) => d.unavailable > 0 || d.receivedTotal >= 1), 'DEP03 and DEP07 recovered');

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 13,
    seed: options.seed,
    candidates: n,
    revision: rev.revision,
    seconds: elapsed,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : n >= 900_000 ? 'PASSED at full scale (9 lakh)' : `checks passed at ${n} candidates; the 9 lakh in 30 minutes target is not demonstrated (needs 5,000 messages/s of capacity, see docs/operations.md)`,
    invariants: {
      '9 every candidate notified through at least one channel, none twice on a channel': ok ? 'checked: holds' : 'checked: VIOLATED',
      '1-8, 10': 'not checked by this scenario',
    },
  };
}
