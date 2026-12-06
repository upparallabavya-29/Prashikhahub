/**
 * Payment gateway simulator. Deterministic: it has its own virtual clock and
 * delivers callbacks only when that clock is advanced, so "an hour late" needs
 * no waiting. State is in memory and resets with the process.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { sign } from '../../packages/shared/src/signature';

const planSchema = z.object({
  /** `timeout`: the charge is processed but the caller never gets an answer. */
  response: z.enum(['ok', 'timeout']).default('ok'),
  outcome: z.enum(['success', 'failed']).default('success'),
  callbacks: z
    .array(z.object({ delayMs: z.number().int().min(0), status: z.enum(['success', 'failed']).optional() }))
    .default([{ delayMs: 0 }]),
  /** What the status query says; anything but `truthful` makes it disagree. */
  statusQuery: z.enum(['truthful', 'success', 'failed', 'pending', 'unavailable']).default('truthful'),
});
export type Plan = z.infer<typeof planSchema>;

interface Charge {
  orderId: string;
  amountPaise: number;
  status: 'success' | 'failed';
  txnId: string;
  plan: Plan;
  requests: number;
  successfulCharges: number;
}

interface Scheduled {
  dueMs: number;
  seq: number;
  orderId: string;
  txnId: string;
  status: 'success' | 'failed';
  amountPaise: number;
}

export interface Delivery {
  orderId: string;
  atMs: number;
  httpStatus: number;
  outcome: string | null;
}

export interface GatewayOptions {
  secret: string;
  callbackUrl: () => string;
  /** If set, control endpoints require it in `x-operator-token`. */
  operatorToken?: string;
}

export function createPaymentGateway(options: GatewayOptions) {
  let nowMs = 0;
  let seq = 0;
  const charges = new Map<string, Charge>();
  const plans = new Map<string, Plan>();
  let scheduled: Scheduled[] = [];
  const hanging = new Set<Response>();
  const refunds = new Map<string, { refundId: string; orderId: string; amountPaise: number }>();
  const refundedByOrder = new Map<string, number>();
  const refundStats = { requests: 0, firstRequests: 0, duplicateRequests: 0, overRefundRejected: 0 };
  const refundFaults = { timeoutEvery: 0 };

  const reply = (c: Charge, status: string = c.status) => ({
    orderId: c.orderId,
    status,
    txnId: status === 'success' ? c.txnId : null,
    amountPaise: c.amountPaise,
  });

  const app = express();
  app.use(express.json());

  app.post('/charges', (req, res) => {
    const body = z.object({ orderId: z.string().min(1), amountPaise: z.number().int().positive() }).parse(req.body);
    const existing = charges.get(body.orderId);
    // Idempotent on order ID: a successful order is never charged again.
    if (existing?.status === 'success') {
      existing.requests += 1;
      return void res.json(reply(existing));
    }
    const plan = plans.get(body.orderId) ?? planSchema.parse({});
    plans.delete(body.orderId);
    const requests = (existing?.requests ?? 0) + 1;
    const charge: Charge = {
      orderId: body.orderId,
      amountPaise: body.amountPaise,
      status: plan.outcome,
      txnId: `TXN-${body.orderId}-${requests}`,
      plan,
      requests,
      successfulCharges: plan.outcome === 'success' ? 1 : 0,
    };
    charges.set(body.orderId, charge);
    for (const callback of plan.callbacks) {
      scheduled.push({
        dueMs: nowMs + callback.delayMs,
        seq: (seq += 1),
        orderId: charge.orderId,
        txnId: charge.txnId,
        status: callback.status ?? charge.status,
        amountPaise: charge.amountPaise,
      });
    }
    if (plan.response === 'timeout') {
      hanging.add(res);
      res.on('close', () => hanging.delete(res));
      return;
    }
    res.json(reply(charge));
  });

  // Refunds: idempotent on the refund ID, never more than was charged. With a fault switched on, some
  // refunds are processed but their answer never arrives; asking again must not pay again.
  app.post('/refunds', (req, res) => {
    const body = z.object({ refundId: z.string().min(1), orderId: z.string().min(1), amountPaise: z.number().int().positive() }).parse(req.body);
    refundStats.requests += 1;
    const existing = refunds.get(body.refundId);
    if (existing) {
      refundStats.duplicateRequests += 1;
      return void res.json({ refundId: existing.refundId, status: 'refunded', amountPaise: existing.amountPaise });
    }
    const charge = charges.get(body.orderId);
    if (!charge || charge.status !== 'success') return void res.status(422).json({ error: 'No successful charge for that order' });
    const already = refundedByOrder.get(body.orderId) ?? 0;
    if (already + body.amountPaise > charge.amountPaise) {
      refundStats.overRefundRejected += 1;
      return void res.status(409).json({ error: 'Refund would exceed the amount charged' });
    }
    refunds.set(body.refundId, { refundId: body.refundId, orderId: body.orderId, amountPaise: body.amountPaise });
    refundedByOrder.set(body.orderId, already + body.amountPaise);
    refundStats.firstRequests += 1;
    if (refundFaults.timeoutEvery > 0 && refundStats.firstRequests % refundFaults.timeoutEvery === 0) {
      hanging.add(res);
      res.on('close', () => hanging.delete(res));
      return;
    }
    res.json({ refundId: body.refundId, status: 'refunded', amountPaise: body.amountPaise });
  });

  app.get('/charges/:orderId', (req, res) => {
    const charge = charges.get(req.params.orderId);
    if (!charge) return void res.json({ orderId: req.params.orderId, status: 'not_found', txnId: null, amountPaise: null });
    const mode = charge.plan.statusQuery;
    if (mode === 'unavailable') return void res.status(503).json({ error: 'unavailable' });
    res.json(reply(charge, mode === 'truthful' ? charge.status : mode));
  });

  app.get('/health/ready', (_req, res) => void res.json({ status: 'ready' }));

  const control = express.Router();
  control.use((req, res, next) => {
    if (options.operatorToken && req.header('x-operator-token') !== options.operatorToken) {
      return void res.status(401).json({ error: 'Operator token required' });
    }
    next();
  });
  control.post('/plan', (req, res) => {
    const body = z.object({ orderId: z.string().min(1), plan: planSchema }).parse(req.body);
    plans.set(body.orderId, body.plan);
    res.json({ ok: true });
  });
  control.post('/advance', async (req, res) => {
    nowMs += z.object({ ms: z.number().int().min(0) }).parse(req.body).ms;
    res.json({ nowMs, deliveries: await deliverDue() });
  });
  control.get('/ledger/:orderId', (req, res) => {
    const charge = charges.get(req.params.orderId);
    res.json({
      chargeRequests: charge?.requests ?? 0,
      successfulCharges: charge?.successfulCharges ?? 0,
      callbacksWaiting: scheduled.filter((s) => s.orderId === req.params.orderId).length,
    });
  });
  control.post('/refund-faults', (req, res) => {
    refundFaults.timeoutEvery = z.object({ timeoutEvery: z.number().int().min(0) }).parse(req.body).timeoutEvery;
    res.json(refundFaults);
  });
  control.get('/refunds', (_req, res) => {
    const total = [...refunds.values()].reduce((a, r) => a + r.amountPaise, 0);
    res.json({ distinctRefunds: refunds.size, totalRefundedPaise: total, ...refundStats, mostRefundedOnOneOrder: Math.max(0, ...refundedByOrder.values()) });
  });
  control.post('/reset', (_req, res) => {
    reset();
    res.json({ ok: true });
  });
  app.use('/control', control);

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error instanceof ZodError ? 400 : 500).json({ error: String(error) });
  });

  /** Delivers due callbacks one at a time, in due order. Failures are retried a minute later. */
  async function deliverDue(): Promise<Delivery[]> {
    const due = scheduled.filter((s) => s.dueMs <= nowMs).sort((a, b) => a.dueMs - b.dueMs || a.seq - b.seq);
    scheduled = scheduled.filter((s) => s.dueMs > nowMs);
    const deliveries: Delivery[] = [];
    for (const item of due) {
      const body = JSON.stringify({
        orderId: item.orderId,
        status: item.status,
        txnId: item.status === 'success' ? item.txnId : null,
        amountPaise: item.amountPaise,
      });
      let httpStatus = 0;
      let outcome: string | null = null;
      try {
        const response = await fetch(options.callbackUrl(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(body, options.secret) },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        httpStatus = response.status;
        outcome = ((await response.json()) as { outcome?: string }).outcome ?? null;
      } catch {
        httpStatus = 0;
      }
      if (httpStatus < 200 || httpStatus >= 300) scheduled.push({ ...item, dueMs: nowMs + 60_000 });
      deliveries.push({ orderId: item.orderId, atMs: nowMs, httpStatus, outcome });
    }
    return deliveries;
  }

  function reset() {
    for (const response of hanging) response.destroy();
    hanging.clear();
    charges.clear();
    refunds.clear();
    refundedByOrder.clear();
    Object.assign(refundStats, { requests: 0, firstRequests: 0, duplicateRequests: 0, overRefundRejected: 0 });
    refundFaults.timeoutEvery = 0;
    plans.clear();
    scheduled = [];
    nowMs = 0;
  }

  return { app, reset };
}
