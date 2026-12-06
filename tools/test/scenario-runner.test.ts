import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scenario1 } from '../lib/scenario1';
import { scenario2 } from '../lib/scenario2';
import { startPlatform } from './harness';

/** The real runner against the real HTTP APIs, with in-process data stores. */
describe('scenario runner over HTTP', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  it('runs scenario 1 end to end', async () => {
    const report = await scenario1(platform.config, { seed: 11 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
  });

  it('runs scenario 2 end to end and does not claim a pass below full scale', async () => {
    const report = await scenario2(platform.config, { seed: 5, scale: 1500 });
    expect(report.checks.filter((c) => !c.passed)).toEqual([]);
    expect(report.verdict).toContain('requires 9 lakh');
  });

  it('refuses admin and simulator control calls without credentials', async () => {
    const { examUrl, registrationUrl, gatewayUrl } = platform.config;
    expect((await fetch(`${examUrl}/api/admin/eligibility/count`)).status).toBe(401);
    expect((await fetch(`${gatewayUrl}/control/reset`, { method: 'POST' })).status).toBe(401);
    const wrong = await fetch(`${registrationUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'controller', password: 'nope' }),
    });
    expect(wrong.status).toBe(401);
  });

  it('refuses every other service’s staff endpoints and simulator controls without credentials', async () => {
    const c = platform.config;
    const get = async (url: string) => (await fetch(url)).status;
    const post = async (url: string) => (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status;
    expect(await get(`${c.evaluationUrl}/api/admin/overview`)).toBe(401);
    expect(await post(`${c.evaluationUrl}/api/admin/keys`)).toBe(401);
    expect(await post(`${c.evaluationUrl}/api/hub/batches`)).toBe(401);
    expect(await get(`${c.cardsUrl}/api/admin/cards/progress`)).toBe(401);
    expect(await get(`${c.cardsUrl}/api/cards/me`)).toBe(401);
    expect(await post(`${c.cardsUrl}/api/admin/chaos`)).toBe(401);
    expect(await get(`${c.publicUrl}/api/admin/publication`)).toBe(401);
    expect(await get(`${c.publicUrl}/api/department/merit?revision=1`)).toBe(401);
    expect(await get(`${c.notificationsUrl}/api/admin/notifications/summary`)).toBe(401);
    expect(await post(`${c.registrationUrl}/api/admin/objections/adjudicate`)).toBe(401);
    expect(await post(`${c.registrationUrl}/api/objections`)).toBe(401);
    for (const url of [c.hubUrl, c.smsUrl, c.whatsappUrl, c.departmentsUrl]) expect(await post(`${url}/control/reset`)).toBe(401);
  });

  it('rejects receipts and department notices that are not signed', async () => {
    const c = platform.config;
    const receipt = await fetch(`${c.notificationsUrl}/api/webhooks/sms/receipt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vendor-signature': 'forged' },
      body: JSON.stringify({ messageId: 'm', idempotencyKey: 'delivery-1', status: 'delivered' }),
    });
    expect(receipt.status).toBe(401);
    const notice = await fetch(`${c.departmentsUrl}/dept/DEP01/notify`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': 'forged', 'x-notice-id': 'x' }, body: '{}' });
    expect(notice.status).toBe(401);
  });
});
