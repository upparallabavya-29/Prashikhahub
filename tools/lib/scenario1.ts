/**
 * Scenario 1: an applicant pays, the gateway times out, then sends the success
 * callback twice, one of them an hour late.
 */
import { seededRandom } from '../../packages/shared/src/random';
import { connectPlatform, type PlatformConfig } from './platform';
import type { Check } from './scenario2';

const HOUR = 60 * 60 * 1000;

interface Evidence {
  feeStatus: string;
  payment: { status: string; gatewayTxnId: string | null; orderId: string } | null;
  notices: { source: string; outcome: string; receivedAt: string }[];
  eligibilityEvents: number;
}

interface Advance {
  deliveries: { orderId: string; httpStatus: number; outcome: string | null }[];
}

export async function scenario1(config: PlatformConfig, options: { seed: number }) {
  const platform = await connectPlatform(config);
  const random = seededRandom(options.seed);
  const district = () => `D${String(random.int(1, 30)).padStart(2, '0')}`;
  const three = (): [string, string, string] => {
    const picked = new Set<string>();
    while (picked.size < 3) picked.add(district());
    return [...picked] as [string, string, string];
  };

  const { applicantId, token } = await platform.registration<{ applicantId: string; token: string }>(
    'POST',
    '/api/applications',
    { fullName: `Scenario One ${options.seed}`, dateOfBirth: '1999-04-12', preferences: three() },
  );
  const orderId = `FEE-${applicantId}`;
  await platform.gateway('POST', '/control/plan', {
    orderId,
    plan: { response: 'timeout', outcome: 'success', callbacks: [{ delayMs: 1000 }, { delayMs: 1000 + HOUR }] },
  });

  const paying = await platform.candidate<Evidence>(token, 'POST', '/api/payments');
  config.log(`payment request returned while the gateway timed out: ${paying.payment?.status}`);

  const deliver = async (ms: number) => {
    await platform.registration('POST', '/api/admin/clock/advance', { ms });
    const { deliveries } = await platform.gateway<Advance>('POST', '/control/advance', { ms });
    return deliveries.filter((d) => d.orderId === orderId);
  };
  const first = await deliver(1000);
  config.log(`first callback: ${first.map((d) => d.outcome).join()}`);
  const second = await deliver(HOUR);
  config.log(`callback an hour later: ${second.map((d) => d.outcome).join()}`);
  const again = await platform.candidate<Evidence>(token, 'POST', '/api/payments');

  const evidence = await platform.registration<Evidence>('GET', `/api/admin/payments/${applicantId}`);
  const ledger = await platform.gateway<{ chargeRequests: number; successfulCharges: number; callbacksWaiting: number }>(
    'GET',
    `/control/ledger/${orderId}`,
  );
  await platform.until('the exam service to learn of the payment', async () =>
    (await platform.exam<{ eligible: boolean }>('GET', `/api/admin/eligibility/${applicantId}`)).eligible ? true : undefined,
  );

  const callbacks = evidence.notices.filter((n) => n.source === 'callback');
  const gapMs = callbacks.length === 2 ? Date.parse(callbacks[1]!.receivedAt) - Date.parse(callbacks[0]!.receivedAt) : 0;
  const check = (name: string, passed: boolean, detail: string): Check => ({ name, passed, detail });
  const checks = [
    check('payment stays pending after the timeout', paying.payment?.status === 'pending', String(paying.payment?.status)),
    check('first callback confirms', first.length === 1 && first[0]!.outcome === 'confirmed', JSON.stringify(first)),
    check('late callback is a harmless duplicate', second.length === 1 && second[0]!.outcome === 'duplicate', JSON.stringify(second)),
    check('second callback arrived an hour later', gapMs >= HOUR, `${Math.round(gapMs / 1000)} s apart`),
    check('paid exactly once', evidence.payment?.status === 'paid' && evidence.feeStatus === 'paid' && again.feeStatus === 'paid', evidence.feeStatus),
    check('gateway charged once', ledger.successfulCharges === 1 && ledger.chargeRequests === 1, JSON.stringify(ledger)),
    check('eligibility announced once', evidence.eligibilityEvents === 1, String(evidence.eligibilityEvents)),
    check('exam service received the applicant', true, applicantId),
  ];
  const ok = checks.every((c) => c.passed);
  return {
    scenario: 1,
    seed: options.seed,
    applicantId,
    checks,
    ok,
    verdict: ok ? 'all scenario 1 checks passed in this environment' : 'FAILED',
    invariants: {
      '1 fee charged at most once': checks[4]!.passed && checks[5]!.passed ? 'checked for this applicant: holds' : 'checked: VIOLATED',
      '1 objection refunds': 'not implemented yet',
      '2-10': 'not checked by this scenario',
    },
  };
}
