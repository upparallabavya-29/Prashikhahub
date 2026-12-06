import { z } from 'zod';

export const gatewayReply = z.object({
  orderId: z.string(),
  status: z.enum(['success', 'failed', 'pending', 'not_found']),
  txnId: z.string().nullable(),
  amountPaise: z.number().int().nullable(),
});
export type GatewayReply = z.infer<typeof gatewayReply>;

/**
 * Our assumption about the gateway: the order ID is an idempotency key, so it
 * charges successfully at most once per order however often we ask.
 * `undefined` means we do not know what happened (timeout or network error).
 */
export interface Gateway {
  charge(orderId: string, amountPaise: number): Promise<GatewayReply | undefined>;
  status(orderId: string): Promise<GatewayReply | undefined>;
  /** The refund ID is an idempotency key too: asking again returns the same refund and pays nothing more. */
  refund(refundId: string, orderId: string, amountPaise: number): Promise<RefundReply | undefined>;
}

export const refundReply = z.object({
  refundId: z.string(),
  status: z.enum(['refunded', 'failed']),
  amountPaise: z.number().int().nullable(),
});
export type RefundReply = z.infer<typeof refundReply>;

export function httpGateway(baseUrl: string, timeoutMs: number): Gateway {
  async function call(path: string, init: RequestInit) {
    try {
      const response = await fetch(baseUrl + path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) return undefined;
      return gatewayReply.parse(await response.json());
    } catch {
      return undefined;
    }
  }
  async function callRefund(refundId: string, orderId: string, amountPaise: number) {
    try {
      const response = await fetch(`${baseUrl}/refunds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refundId, orderId, amountPaise }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      // A refusal (no such charge, more than was paid) is an answer, not a silence.
      if (response.status === 422 || response.status === 409) return { refundId, status: 'failed' as const, amountPaise: null };
      if (!response.ok) return undefined;
      return refundReply.parse(await response.json());
    } catch {
      return undefined;
    }
  }
  return {
    charge: (orderId, amountPaise) =>
      call('/charges', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orderId, amountPaise }),
      }),
    status: (orderId) => call(`/charges/${encodeURIComponent(orderId)}`, { method: 'GET' }),
    refund: callRefund,
  };
}
