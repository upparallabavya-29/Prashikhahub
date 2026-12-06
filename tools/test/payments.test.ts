import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sign } from '../../packages/shared/src/signature';
import { orderIdFor, paymentEvidence, reconcilePending } from '../../services/registration/src/payments';
import type { Plan } from '../../simulators/src/payment-gateway';
import { connectPlatform, type Platform } from '../lib/platform';
import { startPlatform } from './harness';

const HOUR = 3_600_000;
const FIVE_MINUTES = 300_000;

describe('exam fee payment against the gateway simulator', () => {
  let app: Awaited<ReturnType<typeof startPlatform>>;
  let client: Platform;
  beforeAll(async () => {
    app = await startPlatform();
    client = await connectPlatform(app.config);
  });
  afterAll(() => app.stop());

  async function applicant(plan?: Partial<Plan>) {
    const { applicantId, token } = await client.registration<{ applicantId: string; token: string }>(
      'POST',
      '/api/applications',
      { fullName: 'Test Person', dateOfBirth: '2000-01-31', preferences: ['D01', 'D02', 'D03'] },
    );
    const orderId = orderIdFor(applicantId);
    if (plan) await client.gateway('POST', '/control/plan', { orderId, plan });
    return {
      applicantId,
      orderId,
      token,
      pay: () => client.candidate<{ feeStatus: string; payment: { status: string } | null }>(token, 'POST', '/api/payments'),
      evidence: () => paymentEvidence(app.registration, applicantId),
      ledger: () => client.gateway<{ chargeRequests: number; successfulCharges: number }>('GET', `/control/ledger/${orderId}`),
    };
  }

  const advance = (ms: number) =>
    client.gateway<{ deliveries: { orderId: string; outcome: string }[] }>('POST', '/control/advance', { ms });

  async function callback(body: object, secret = app.gatewaySecret) {
    const raw = JSON.stringify(body);
    const response = await fetch(`${app.config.registrationUrl}/api/payments/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(raw, secret) },
      body: raw,
    });
    return { status: response.status, body: (await response.json()) as { outcome?: string } };
  }

  it('leaves a timed-out payment pending and never charges again on retry', async () => {
    const person = await applicant({ response: 'timeout', callbacks: [] });
    expect((await person.pay()).payment?.status).toBe('pending');
    expect((await person.evidence()).eligibilityEvents).toBe(0);
    // The candidate presses "pay" again: same order, and the gateway reports the charge it already made.
    expect((await person.pay()).feeStatus).toBe('paid');
    expect(await person.ledger()).toMatchObject({ chargeRequests: 2, successfulCharges: 1 });
    expect((await person.evidence()).eligibilityEvents).toBe(1);
  });

  it('applies a duplicate success callback once, including one an hour late', async () => {
    const person = await applicant({ response: 'timeout', callbacks: [{ delayMs: 1000 }, { delayMs: HOUR }] });
    await person.pay();
    const early = await advance(1000);
    expect(early.deliveries.map((d) => d.outcome)).toEqual(['confirmed']);
    const paidAt = (await person.evidence()).payment!.paidAt;
    await app.deps.clock.advance(HOUR);
    const late = await advance(HOUR);
    expect(late.deliveries.map((d) => d.outcome)).toEqual(['duplicate']);
    const evidence = await person.evidence();
    expect(evidence.payment).toMatchObject({ status: 'paid', paidAt });
    expect(evidence.notices.map((n) => n.outcome)).toEqual(['confirmed', 'duplicate']);
    expect(evidence.notices[1]!.receivedAt.getTime() - evidence.notices[0]!.receivedAt.getTime()).toBeGreaterThanOrEqual(HOUR);
    expect(evidence.eligibilityEvents).toBe(1);
  });

  it('handles two copies of a callback arriving together', async () => {
    const person = await applicant({ response: 'timeout', callbacks: [] });
    await person.pay();
    const body = { orderId: person.orderId, status: 'success', txnId: `TXN-${person.orderId}-1`, amountPaise: 50_000 };
    const both = await Promise.all([callback(body), callback(body)]);
    expect(both.map((r) => r.body.outcome).sort()).toEqual(['confirmed', 'duplicate']);
    expect((await person.evidence()).eligibilityEvents).toBe(1);
  });

  it('confirms by status query when no callback ever arrives, but only after a wait', async () => {
    const person = await applicant({ response: 'timeout', callbacks: [] });
    await person.pay();
    await reconcilePending(app.registration, app.deps, FIVE_MINUTES);
    expect((await person.evidence()).payment?.status).toBe('pending');
    await app.deps.clock.advance(FIVE_MINUTES + 1000);
    await reconcilePending(app.registration, app.deps, FIVE_MINUTES);
    expect((await person.evidence()).payment?.status).toBe('paid');
  });

  it('never downgrades a confirmed success when later notices disagree', async () => {
    const person = await applicant({ statusQuery: 'failed', callbacks: [{ delayMs: 0, status: 'failed' }] });
    expect((await person.pay()).feeStatus).toBe('paid');
    const { deliveries } = await advance(0);
    expect(deliveries.find((d) => d.orderId === person.orderId)?.outcome).toBe('stale-failure');
    expect((await person.evidence()).payment?.status).toBe('paid');
  });

  it('accepts a success that arrives after the status query said failed', async () => {
    const person = await applicant({ response: 'timeout', statusQuery: 'failed', callbacks: [{ delayMs: 1000 }] });
    await person.pay();
    await app.deps.clock.advance(FIVE_MINUTES + 1000);
    await reconcilePending(app.registration, app.deps, FIVE_MINUTES);
    expect((await person.evidence()).payment?.status).toBe('failed');
    await advance(1000);
    expect((await person.evidence()).payment?.status).toBe('paid');
    expect((await person.ledger()).successfulCharges).toBe(1);
  });

  it('rejects forged, mis-priced and conflicting notices', async () => {
    const person = await applicant({ response: 'timeout', callbacks: [] });
    await person.pay();
    const good = { orderId: person.orderId, status: 'success', txnId: 'T1', amountPaise: 50_000 };
    expect((await callback(good, 'wrong-secret')).status).toBe(401);
    expect((await callback({ ...good, amountPaise: 1 })).body.outcome).toBe('amount-mismatch');
    expect((await person.evidence()).payment?.status).toBe('pending');
    expect((await callback(good)).body.outcome).toBe('confirmed');
    expect((await callback({ ...good, txnId: 'T2' })).body.outcome).toBe('conflicting-transaction');
    expect((await callback({ ...good, orderId: 'FEE-nobody' })).status).toBe(404);
  });

  it("never shows one candidate another's payment", async () => {
    const first = await applicant();
    const second = await applicant();
    await first.pay();
    const mine = await client.candidate<{ applicantId: string; payment: unknown }>(second.token, 'GET', '/api/payments/me');
    expect(mine).toMatchObject({ applicantId: second.applicantId, payment: null });
    await expect(client.candidate(second.token, 'GET', `/api/admin/payments/${first.applicantId}`)).rejects.toThrow('403');
  });

  it('charges at most once under random sequences of retries, callbacks and queries (invariant 1)', async () => {
    const planArb = fc.record({
      response: fc.constantFrom('ok' as const, 'timeout' as const),
      outcome: fc.constantFrom('success' as const, 'failed' as const),
      callbacks: fc.array(
        fc.record({ delayMs: fc.constantFrom(0, 1000, HOUR), status: fc.constantFrom('success' as const, 'failed' as const) }),
        { maxLength: 3 },
      ),
      statusQuery: fc.constantFrom('truthful' as const, 'failed' as const, 'pending' as const, 'unavailable' as const),
    });
    const actions = fc.array(fc.constantFrom('pay', 'deliver', 'later', 'reconcile'), { minLength: 1, maxLength: 7 });
    await fc.assert(
      fc.asyncProperty(planArb, actions, async (plan, steps) => {
        // A gateway cannot report success for money it never took.
        const callbacks = plan.callbacks.map((c) => (plan.outcome === 'failed' ? { ...c, status: 'failed' as const } : c));
        const person = await applicant({ ...plan, callbacks });
        await person.pay();
        for (const step of steps) {
          if (step === 'pay') await person.pay();
          if (step === 'deliver') await advance(1000);
          if (step === 'later') {
            await app.deps.clock.advance(HOUR);
            await advance(HOUR);
          }
          if (step === 'reconcile') await reconcilePending(app.registration, app.deps, 0, 1000);
        }
        const evidence = await person.evidence();
        const ledger = await person.ledger();
        expect(ledger.successfulCharges).toBeLessThanOrEqual(1);
        expect(evidence.eligibilityEvents).toBe(evidence.payment?.status === 'paid' ? 1 : 0);
        expect(evidence.notices.filter((n) => n.outcome === 'confirmed').length).toBe(evidence.eligibilityEvents);
        if (evidence.payment?.status === 'paid') expect(ledger.successfulCharges).toBe(1);
      }),
      { seed: 99, numRuns: 25 },
    );
  });
});
