/**
 * Scenario 9: candidates file objections to questions and pay Rs 100 each. The gateway misbehaves
 * (timeouts, callbacks twice, a late contradicting failure, payments that fail). Reviewers uphold some
 * questions and reject others; every upheld, paid objection is refunded exactly once, even though refund
 * answers go missing and several workers process the same refunds at the same time.
 */
import { candidateToken } from './cards-helpers';
import { connectPlatform, type PlatformConfig } from './platform';
import { preparePopulation, type Seat } from './population';
import type { Check } from './scenario2';

interface ObjectionRow {
  id: number;
  applicantId: string;
  shift: number;
  question: number;
  orderId: string;
  status: string;
  refundStatus: string;
  refundId: string | null;
}
interface Summary {
  paid: number;
  refunded: number;
  refunded_paise: number | string;
  refund_ids: number;
  groups: { status: string; refundStatus: string; count: number }[];
}
interface RefundStats {
  distinctRefunds: number;
  totalRefundedPaise: number;
  requests: number;
  duplicateRequests: number;
  overRefundRejected: number;
  mostRefundedOnOneOrder: number;
}

const FEE = 10_000;
const UPHELD_QUESTIONS = [5, 42];
const REJECTED_QUESTIONS = [17];

export async function scenario9(config: PlatformConfig, options: { seed: number; scale?: number; objectors?: number }) {
  const platform = await connectPlatform(config);
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const { seats } = await preparePopulation(platform, config, options.seed, options.scale ?? 150);
  const objectors: Seat[] = seats.slice(0, Math.min(seats.length, options.objectors ?? 90));
  const questionFor = (i: number) => [...UPHELD_QUESTIONS, ...REJECTED_QUESTIONS][i % 3]!;
  const orderOf = (s: Seat, i: number) => `OBJ-${s.applicantId}-${s.shift}-${questionFor(i)}`;

  const file = async (s: Seat, i: number) => {
    const token = await candidateToken(platform, config, s.applicantId);
    const response = await fetch(`${config.registrationUrl}/api/objections`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ shift: s.shift, question: questionFor(i) }),
    });
    if (!response.ok) throw new Error(`filing failed: ${response.status} ${await response.text()}`);
    return token;
  };

  // The gateway plays up for some candidates. `failedPayments` never pay and are never refunded.
  const failedPayments = new Set<string>();
  for (const [i, s] of objectors.entries()) {
    const order = orderOf(s, i);
    if (i % 11 === 0) {
      failedPayments.add(order);
      await platform.gateway('POST', '/control/plan', { orderId: order, plan: { outcome: 'failed', callbacks: [{ delayMs: 0, status: 'failed' }], statusQuery: 'truthful' } });
    } else if (i % 5 === 0) {
      await platform.gateway('POST', '/control/plan', { orderId: order, plan: { response: 'timeout', outcome: 'success', callbacks: [{ delayMs: 100 }, { delayMs: 100 }], statusQuery: 'truthful' } });
    } else if (i % 7 === 0) {
      await platform.gateway('POST', '/control/plan', { orderId: order, plan: { outcome: 'success', callbacks: [{ delayMs: 0 }, { delayMs: 500, status: 'failed' }], statusQuery: 'truthful' } });
    }
  }
  const tokens = new Map<string, string>();
  for (const [i, s] of objectors.entries()) tokens.set(s.applicantId, await file(s, i));
  // A double click: everyone files again; nobody is charged again.
  for (const [i, s] of objectors.entries()) if (!failedPayments.has(orderOf(s, i))) await file(s, i);
  await platform.gateway('POST', '/control/advance', { ms: 1000 });
  await platform.registration('POST', '/api/admin/payments/reconcile', { olderThanMs: 0 });

  const summaryOf = () => platform.registration<Summary>('GET', '/api/admin/objections/summary');
  const mine = async (s: Seat) => ((await (await fetch(`${config.registrationUrl}/api/objections/me`, { headers: { authorization: `Bearer ${tokens.get(s.applicantId)}` } })).json()) as { objections: ObjectionRow[] }).objections;

  const expectedPaid = objectors.filter((s, i) => !failedPayments.has(orderOf(s, i)));
  const paid = await platform.until('every successful payment to be confirmed', async () => {
    const s = await summaryOf();
    return s.paid >= expectedPaid.length ? s : undefined;
  });
  const ledgers = await Promise.all(objectors.map((s, i) => platform.gateway<{ chargeRequests: number; successfulCharges: number }>('GET', `/control/ledger/${orderOf(s, i)}`)));
  check('each objection was charged at most once', ledgers.every((l) => l.successfulCharges <= 1), `most successful charges on one order: ${Math.max(...ledgers.map((l) => l.successfulCharges))}`);
  check('exactly the successful payments are recorded as paid', paid.paid === expectedPaid.length, `${paid.paid} paid of ${objectors.length} filed (${failedPayments.size} failed at the gateway)`);
  const stillPaid = (await Promise.all(expectedPaid.map(async (s) => (await mine(s)).filter((o) => o.orderId === orderOf(s, objectors.indexOf(s))).length))).every((c) => c === 1);
  check('filing twice created one objection each', stillPaid, `${expectedPaid.length} candidates checked`);

  // A failed payment can be retried by the candidate (a fresh attempt on the same order); one candidate does so now.
  const retrier = objectors.findIndex((s, i) => failedPayments.has(orderOf(s, i)));
  const failedBefore = (await mine(objectors[retrier]!))[0]!;
  await file(objectors[retrier]!, retrier);
  const retried = (await mine(objectors[retrier]!))[0]!;
  failedPayments.delete(orderOf(objectors[retrier]!, retrier));
  expectedPaid.push(objectors[retrier]!);
  check('a failed payment can be retried, on the same order, and is then charged once', failedBefore.status === 'payment-failed' && retried.status === 'paid' && retried.orderId === failedBefore.orderId, `${failedBefore.status} -> ${retried.status}`);

  // Reviewers decide. Some refund answers will never arrive.
  await platform.gateway('POST', '/control/refund-faults', { timeoutEvery: 3 });
  const decided: { shift: number; question: number; outcome: string; decided: number }[] = [];
  for (const shift of [1, 2, 3]) {
    for (const question of [...UPHELD_QUESTIONS, ...REJECTED_QUESTIONS]) {
      const outcome = UPHELD_QUESTIONS.includes(question) ? 'upheld' : 'rejected';
      const r = await platform.registration<{ decided: number }>('POST', '/api/admin/objections/adjudicate', { shift, question, outcome, reason: outcome === 'upheld' ? `Question ${question} key was wrong` : `Question ${question} key is correct` });
      decided.push({ shift, question, outcome, decided: r.decided });
    }
  }
  const expectedRefunds = expectedPaid.filter((s) => UPHELD_QUESTIONS.includes(questionFor(objectors.indexOf(s)))).length;
  check('every paid objection was decided, and none that were unpaid', decided.reduce((a, d) => a + d.decided, 0) === expectedPaid.length, `${decided.reduce((a, d) => a + d.decided, 0)} decided`);

  // Several workers settle the refunds at once, repeatedly, while answers go missing.
  const done = await platform.until('every refund to be confirmed', async () => {
    await Promise.all([1, 2, 3, 4].map(() => platform.registration('POST', '/api/admin/objections/refunds/process', {})));
    const s = await summaryOf();
    return s.refunded >= expectedRefunds ? s : undefined;
  });
  const stats = await platform.gateway<RefundStats>('GET', '/control/refunds');
  check('every upheld, paid objection was refunded', done.refunded === expectedRefunds, `${done.refunded}/${expectedRefunds}`);
  check('each was refunded exactly once at the gateway', stats.distinctRefunds === expectedRefunds && stats.totalRefundedPaise === expectedRefunds * FEE, `${stats.distinctRefunds} refunds, ${stats.totalRefundedPaise / 100} rupees`);
  check('lost answers and repeated requests did happen, and paid nothing extra', stats.duplicateRequests > 0 && stats.requests > stats.distinctRefunds, `${stats.requests} requests for ${stats.distinctRefunds} refunds (${stats.duplicateRequests} repeats)`);
  check('no order was refunded more than it was charged', stats.mostRefundedOnOneOrder <= FEE && Number(done.refunded_paise) === expectedRefunds * FEE, `largest refund total on one order ${stats.mostRefundedOnOneOrder / 100} rupees`);
  check('refund IDs are one per refunded objection', done.refund_ids === expectedRefunds, `${done.refund_ids} refund IDs`);

  // Rejected and unpaid objections are never refunded.
  const refundedGroups = done.groups.filter((g) => g.refundStatus === 'refunded');
  check('no rejected or unpaid objection was refunded', refundedGroups.every((g) => g.status === 'upheld') && done.groups.filter((g) => g.status === 'rejected' || g.status === 'payment-failed').every((g) => g.refundStatus === 'none'), JSON.stringify(done.groups));

  // Deciding again changes nothing.
  const again = await platform.registration<{ decided: number }>('POST', '/api/admin/objections/adjudicate', { shift: 1, question: UPHELD_QUESTIONS[0], outcome: 'upheld', reason: 'again' });
  const afterAgain = await platform.gateway<RefundStats>('GET', '/control/refunds');
  check('deciding a question a second time moves no money', again.decided === 0 && afterAgain.distinctRefunds === stats.distinctRefunds, `decided ${again.decided}`);

  // The gateway itself would refuse a second refund on the same order, whatever we asked.
  const sampleOrder = orderOf(expectedPaid.find((s) => UPHELD_QUESTIONS.includes(questionFor(objectors.indexOf(s))))!, objectors.indexOf(expectedPaid.find((s) => UPHELD_QUESTIONS.includes(questionFor(objectors.indexOf(s))))!));
  const over = await fetch(`${config.gatewayUrl}/refunds`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refundId: 'RFD-manual-extra', orderId: sampleOrder, amountPaise: FEE }) });
  check('the gateway refuses to refund an order twice', over.status === 409, String(over.status));

  const ok = checks.every((c) => c.passed);
  return {
    scenario: 9,
    seed: options.seed,
    objections: objectors.length,
    paid: paid.paid,
    refunded: done.refunded,
    checks,
    ok,
    verdict: !ok ? 'FAILED' : `checks passed with ${objectors.length} objections; the 12,000 in the brief is not demonstrated`,
    invariants: {
      '1 no objection fee charged twice; an upheld objection refunded exactly once': ok ? 'checked: holds' : 'checked: VIOLATED',
      '2-10': 'not checked by this scenario',
    },
  };
}
