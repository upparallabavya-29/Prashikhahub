import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPlatform } from './harness';

describe('registration: applying', () => {
  let platform: Awaited<ReturnType<typeof startPlatform>>;
  beforeAll(async () => {
    platform = await startPlatform();
  });
  afterAll(() => platform.stop());

  const apply = (preferences: unknown, extra: Record<string, unknown> = {}) =>
    fetch(`${platform.config.registrationUrl}/api/applications`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fullName: 'Test Person', dateOfBirth: '2000-01-31', preferences, ...extra }),
    });

  it('accepts three different districts and lets the candidate sign in with the ID and date of birth', async () => {
    const response = await apply(['D01', 'D15', 'D30']);
    expect(response.status).toBe(201);
    const { applicantId, token } = (await response.json()) as { applicantId: string; token: string };
    expect(token.length).toBeGreaterThan(20);
    const login = await fetch(`${platform.config.registrationUrl}/api/auth/candidate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ applicantId, dateOfBirth: '2000-01-31' }),
    });
    expect(login.status).toBe(200);
  });

  it('refuses districts that do not exist, repeated districts and incomplete or malformed applications', async () => {
    expect((await apply(['D99', 'D01', 'D02'])).status).toBe(400);
    expect((await apply(['D00', 'D01', 'D02'])).status).toBe(400);
    expect((await apply(['D31', 'D01', 'D02'])).status).toBe(400);
    expect((await apply(['D01', 'D01', 'D02'])).status).toBe(400);
    expect((await apply(['D01', 'D02'])).status).toBe(400);
    expect((await apply(['D01', 'D02', 'D03'], { dateOfBirth: 'not-a-date' })).status).toBe(400);
    expect((await apply(['D01', 'D02', 'D03'], { fullName: '' })).status).toBe(400);
  });

  describe('fee waiver', () => {
    const login = async (role: string) => {
      const r = await fetch(`${platform.config.registrationUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role, password: 'test-password' }),
      });
      return ((await r.json()) as { token: string }).token;
    };
    const newApplicant = async () => (await (await apply(['D01', 'D02', 'D03'])).json()) as { applicantId: string; token: string };
    const waive = (applicantId: string, token: string | undefined, body: unknown = { reason: 'Eligible for a full waiver' }) =>
      fetch(`${platform.config.registrationUrl}/api/admin/applicants/${applicantId}/waiver`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });

    it('waives the fee once, records who and why, makes the applicant eligible, and a repeat changes nothing', async () => {
      const finance = await login('finance');
      const controller = await login('controller');
      const { applicantId } = await newApplicant();
      const first = await waive(applicantId, finance);
      expect(first.status).toBe(201);
      expect(await first.json()).toMatchObject({ feeStatus: 'waived', changed: true });
      const again = await waive(applicantId, finance);
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ changed: false });

      const rows = await platform.registration.execute(sql`select granted_by, reason from fee_waivers where applicant_id = ${applicantId}`);
      expect((rows as unknown as { rows: unknown[] }).rows).toEqual([{ granted_by: 'demo-finance', reason: 'Eligible for a full waiver' }]);
      const events = await platform.registration.execute(sql`select count(*)::int as n from outbox where envelope::text like ${'%' + applicantId + '%'} and type = 'applicants.eligible'`);
      expect((events as unknown as { rows: { n: number }[] }).rows[0]!.n).toBe(1); // announced once, not twice

      // The exam service hears of the applicant through the event, like any paid applicant.
      const deadline = Date.now() + 15_000;
      let eligible = false;
      while (!eligible && Date.now() < deadline) {
        const r = await fetch(`${platform.config.examUrl}/api/admin/eligibility/${applicantId}`, { headers: { authorization: `Bearer ${controller}` } });
        eligible = ((await r.json()) as { eligible: boolean }).eligible;
        if (!eligible) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(eligible).toBe(true);
    });

    it('never charges a waived applicant', async () => {
      const finance = await login('finance');
      const { applicantId, token } = await newApplicant();
      await waive(applicantId, finance);
      const pay = await fetch(`${platform.config.registrationUrl}/api/payments`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      expect(await pay.json()).toMatchObject({ feeStatus: 'waived', payment: null });
      const charges = await fetch(`${platform.config.gatewayUrl}/control/ledger/FEE-${applicantId}`, { headers: { 'x-operator-token': 'test-operator' } });
      expect([404, 200]).toContain(charges.status);
      if (charges.status === 200) expect(await charges.json()).toMatchObject({ successfulCharges: 0 });
    });

    it('refuses a waiver after payment, without sign-in, from a candidate, or without a reason', async () => {
      const finance = await login('finance');
      const { applicantId, token } = await newApplicant();
      expect((await waive(applicantId, undefined)).status).toBe(401);
      expect((await waive(applicantId, token)).status).toBe(403); // a candidate cannot waive their own fee
      expect((await waive(applicantId, finance, {})).status).toBe(400);
      expect((await waive('A-does-not-exist', finance)).status).toBe(404);
      const paid = await fetch(`${platform.config.registrationUrl}/api/payments`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      expect(((await paid.json()) as { feeStatus: string }).feeStatus).toBe('paid');
      expect((await waive(applicantId, finance)).status).toBe(409); // a waiver cannot undo a charge
    });
  });

  // Last in the file: these use up the per-address allowances.
  describe('limits on guessing and flooding', () => {
    const postJson = (path: string, body: unknown) =>
      fetch(`${platform.config.registrationUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const count = async (n: number, send: (i: number) => Promise<Response>) => {
      const seen: Record<number, number> = {};
      for (let i = 0; i < n; i += 1) {
        const status = (await send(i)).status;
        seen[status] = (seen[status] ?? 0) + 1;
      }
      return seen;
    };

    it('stops guessing a date of birth after 20 tries for one candidate, but still lets other candidates in', async () => {
      const a = (await (await apply(['D01', 'D02', 'D03'])).json()) as { applicantId: string };
      const b = (await (await apply(['D04', 'D05', 'D06'])).json()) as { applicantId: string };
      const seen = await count(30, (i) => postJson('/api/auth/candidate', { applicantId: a.applicantId, dateOfBirth: `1990-02-${String(1 + (i % 28)).padStart(2, '0')}` }));
      expect(seen).toEqual({ 401: 20, 429: 10 });
      // Candidate b is not affected, and a's right date is also refused until the window passes.
      expect((await postJson('/api/auth/candidate', { applicantId: b.applicantId, dateOfBirth: '2000-01-31' })).status).toBe(200);
      expect((await postJson('/api/auth/candidate', { applicantId: a.applicantId, dateOfBirth: '2000-01-31' })).status).toBe(429);
    });

    it('stops guessing the staff password after 60 tries in a minute', async () => {
      const seen = await count(70, (i) => postJson('/api/auth/login', { role: 'controller', password: `wrong-${i}` }));
      expect(seen[401]).toBeGreaterThan(0);
      expect(seen[429]).toBeGreaterThanOrEqual(10);
      expect(seen[401]! + seen[429]!).toBe(70);
    });
  });
});
