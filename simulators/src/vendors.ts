/**
 * Messaging vendor simulators: SMS (fast, cheap, rate limited, silently drops some messages) and
 * WhatsApp (reliable, costly, receipts arrive late). Both accept a message, may or may not deliver
 * it, and report the outcome later by a signed receipt call. Accepting a message is NOT delivering it.
 *
 * A vendor remembers the idempotency key of every message it accepted: sending the same key
 * again returns the same message and sends nothing more.
 */
import { createHash } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { sign } from '../../packages/shared/src/signature';

export type VendorKind = 'sms' | 'whatsapp';

export interface VendorOptions {
  kind: VendorKind;
  /** Where receipts are posted, e.g. the notification service's webhook. */
  receiptUrl: () => string;
  /** Signs the receipts; the notification service checks it. */
  secret: string;
  operatorToken?: string;
  /** Overrides the defaults below (also settable at run time through /control/config). */
  config?: Partial<VendorConfig>;
}

export interface VendorConfig {
  /** Accepted messages per second before the vendor answers 429. */
  ratePerSecond: number;
  /** Fraction of accepted messages that are silently never delivered and never reported. */
  dropRate: number;
  /** Fraction of accepted messages the vendor reports as failed. */
  failRate: number;
  /** Delay before a receipt is sent. */
  receiptDelayMs: number;
  /** Send every receipt twice. */
  duplicateReceipts: boolean;
  /** Answer every send with 503. */
  down: boolean;
  /** Cost of one message, to make the price of the fallback channel visible. */
  unitCost: number;
  /** Decides each message's fate repeatably. */
  seed: number;
}

const DEFAULTS: Record<VendorKind, VendorConfig> = {
  sms: { ratePerSecond: 100, dropRate: 0.02, failRate: 0, receiptDelayMs: 200, duplicateReceipts: false, down: false, unitCost: 0.0025, seed: 1 },
  whatsapp: { ratePerSecond: 1000, dropRate: 0, failRate: 0, receiptDelayMs: 1500, duplicateReceipts: false, down: false, unitCost: 0.04, seed: 2 },
};

const sendBody = z.object({ to: z.string().min(3).max(64), text: z.string().min(1).max(1000), idempotencyKey: z.string().min(1).max(100) });
const configBody = z
  .object({
    ratePerSecond: z.number().int().min(1).max(1_000_000),
    dropRate: z.number().min(0).max(1),
    failRate: z.number().min(0).max(1),
    receiptDelayMs: z.number().int().min(0).max(600_000),
    duplicateReceipts: z.boolean(),
    down: z.boolean(),
    seed: z.number().int(),
  })
  .partial();

type Fate = 'delivered' | 'dropped' | 'failed';

interface Message {
  messageId: string;
  idempotencyKey: string;
  to: string;
  fate: Fate;
}

/** A number in [0,1) from the seed and the key, so the same message always meets the same fate. */
function unit(seed: number, key: string): number {
  const h = createHash('sha256').update(`${seed}:${key}`).digest();
  return h.readUInt32BE(0) / 2 ** 32;
}

export function createMessagingVendor(options: VendorOptions) {
  let config: VendorConfig = { ...DEFAULTS[options.kind], ...options.config };
  const byKey = new Map<string, Message>();
  const counters = { accepted: 0, deduplicated: 0, rateLimited: 0, rejectedDown: 0, delivered: 0, dropped: 0, failed: 0, receiptsSent: 0 };
  let windowStart = Math.floor(Date.now() / 1000);
  let inWindow = 0;
  const timers = new Set<NodeJS.Timeout>();

  async function postReceipt(message: Message) {
    const status = message.fate === 'delivered' ? 'delivered' : 'failed';
    const body = JSON.stringify({ messageId: message.messageId, idempotencyKey: message.idempotencyKey, status, at: new Date().toISOString() });
    const times = config.duplicateReceipts ? 2 : 1;
    for (let i = 0; i < times; i += 1) {
      try {
        await fetch(options.receiptUrl(), { method: 'POST', headers: { 'content-type': 'application/json', 'x-vendor-signature': sign(body, options.secret) }, body });
        counters.receiptsSent += 1;
      } catch {
        // The receiver is down; a real vendor would retry for a while. The sweeper on the other side copes.
      }
    }
  }

  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.get('/health/ready', (_req, res) => void res.json({ status: 'ready', kind: options.kind }));

  app.post('/v1/messages', (req, res) => {
    const body = sendBody.parse(req.body);
    if (config.down) {
      counters.rejectedDown += 1;
      return void res.status(503).json({ error: 'Vendor unavailable' });
    }
    const existing = byKey.get(body.idempotencyKey);
    if (existing) {
      counters.deduplicated += 1;
      return void res.json({ messageId: existing.messageId, duplicate: true });
    }
    const second = Math.floor(Date.now() / 1000);
    if (second !== windowStart) {
      windowStart = second;
      inWindow = 0;
    }
    if (inWindow >= config.ratePerSecond) {
      counters.rateLimited += 1;
      res.setHeader('retry-after', '1');
      return void res.status(429).json({ error: 'Rate limit exceeded' });
    }
    inWindow += 1;
    const roll = unit(config.seed, body.idempotencyKey);
    const fate: Fate = roll < config.dropRate ? 'dropped' : roll < config.dropRate + config.failRate ? 'failed' : 'delivered';
    const message: Message = { messageId: `${options.kind}-${createHash('sha256').update(body.idempotencyKey).digest('hex').slice(0, 20)}`, idempotencyKey: body.idempotencyKey, to: body.to, fate };
    byKey.set(body.idempotencyKey, message);
    counters.accepted += 1;
    counters[fate] += 1;
    // A dropped message gets no receipt at all: the sender must notice the silence.
    if (fate !== 'dropped') {
      const timer = setTimeout(() => {
        timers.delete(timer);
        void postReceipt(message);
      }, config.receiptDelayMs);
      timers.add(timer);
    }
    res.status(202).json({ messageId: message.messageId });
  });

  const control = express.Router();
  control.use((req, res, next) => {
    if (options.operatorToken && req.header('x-operator-token') !== options.operatorToken) {
      return void res.status(401).json({ error: 'Operator token required' });
    }
    next();
  });
  control.post('/config', (req, res) => {
    config = { ...config, ...configBody.parse(req.body) };
    res.json(config);
  });
  control.get('/stats', (_req, res) => {
    res.json({ kind: options.kind, config, ...counters, distinctMessages: byKey.size, cost: Math.round(counters.accepted * config.unitCost * 10_000) / 10_000 });
  });
  control.post('/reset', (_req, res) => {
    api.reset();
    res.json({ ok: true });
  });
  app.use('/control', control);

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error instanceof ZodError ? 400 : 500).json({ error: String(error) });
  });

  const api = {
    app,
    stats: () => ({ ...counters, distinctMessages: byKey.size }),
    reset() {
      byKey.clear();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const key of Object.keys(counters) as (keyof typeof counters)[]) counters[key] = 0;
      config = { ...DEFAULTS[options.kind], ...options.config };
    },
  };
  return api;
}
