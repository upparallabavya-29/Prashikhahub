import type { NextFunction, Request, Response } from 'express';

/**
 * A fixed-window limiter per client address, kept in memory for each process. It slows
 * guessing of applicant IDs and dates of birth; it is not a substitute for limits at the edge.
 */
export function rateLimit(options: { max: number; windowMs: number; now?: () => number; key?: (req: Request, res: Response) => string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  const now = options.now ?? Date.now;
  return (req: Request, res: Response, next: NextFunction) => {
    const t = now();
    const key = options.key?.(req, res) ?? req.ip ?? 'unknown';
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + options.windowMs };
      hits.set(key, entry);
      if (hits.size > 50_000) for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
    }
    entry.count += 1;
    if (entry.count > options.max) {
      res.setHeader('retry-after', String(Math.ceil((entry.resetAt - t) / 1000)));
      return void res.status(429).json({ error: 'Too many requests; try again shortly' });
    }
    next();
  };
}
