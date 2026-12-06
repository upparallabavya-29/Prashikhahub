/**
 * Department simulator: about forty government departments, each with its own address and signing
 * secret. A department checks the signature on every notice, recognises one it has already seen,
 * and can be switched into a bad state (down, slow, refusing) to test retries.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { sign, verifySignature } from '../../packages/shared/src/signature';

export type DepartmentMode = 'ok' | 'down' | 'slow' | 'refuse';

/** Both sides derive a department's secret from the same master value, so no per-department secret is stored. */
export const departmentSecret = (master: string, departmentId: string) => sign(`department:${departmentId}`, master);

export interface DepartmentsOptions {
  master: string;
  operatorToken?: string;
  /** How long a `slow` department takes to answer. */
  slowMs?: number;
}

interface Seen {
  distinctNotices: Set<string>;
  receivedTotal: number;
  duplicates: number;
  badSignatures: number;
  unavailable: number;
  /** What each distinct notice said, in the order it first arrived. */
  notices: { noticeId: string; revision?: number; reason?: string; correction?: boolean; candidatesChanged?: number }[];
}

const modeBody = z.object({ mode: z.enum(['ok', 'down', 'slow', 'refuse']) });

export function createDepartments(options: DepartmentsOptions) {
  const modes = new Map<string, DepartmentMode>();
  const seen = new Map<string, Seen>();
  const of = (id: string) => {
    let s = seen.get(id);
    if (!s) seen.set(id, (s = { distinctNotices: new Set(), receivedTotal: 0, duplicates: 0, badSignatures: 0, unavailable: 0, notices: [] }));
    return s;
  };

  const app = express();
  app.get('/health/ready', (_req, res) => void res.json({ status: 'ready' }));

  app.post('/dept/:id/notify', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    const id = String(req.params.id);
    const s = of(id);
    const mode = modes.get(id) ?? 'ok';
    if (mode === 'down') {
      s.unavailable += 1;
      return void res.status(503).json({ error: 'Department unavailable' });
    }
    if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, options.slowMs ?? 1500));
    if (mode === 'refuse') return void res.status(500).json({ error: 'Department refuses notices' });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifySignature(body, req.header('x-signature'), departmentSecret(options.master, id))) {
      s.badSignatures += 1;
      return void res.status(401).json({ error: 'Bad signature' });
    }
    const noticeId = req.header('x-notice-id') ?? '';
    s.receivedTotal += 1;
    if (s.distinctNotices.has(noticeId)) {
      s.duplicates += 1;
      return void res.json({ status: 'already-received' });
    }
    s.distinctNotices.add(noticeId);
    try {
      const said = JSON.parse(body.toString('utf8')) as { revision?: number; reason?: string; correction?: boolean; candidatesChanged?: number };
      s.notices.push({ noticeId, revision: said.revision, reason: said.reason, correction: said.correction, candidatesChanged: said.candidatesChanged });
    } catch {
      s.notices.push({ noticeId });
    }
    res.json({ status: 'received' });
  });

  const control = express.Router();
  control.use(express.json());
  control.use((req, res, next) => {
    if (options.operatorToken && req.header('x-operator-token') !== options.operatorToken) {
      return void res.status(401).json({ error: 'Operator token required' });
    }
    next();
  });
  control.post('/departments/:id', (req, res) => {
    modes.set(String(req.params.id), modeBody.parse(req.body).mode);
    res.json({ id: req.params.id, mode: modes.get(String(req.params.id)) });
  });
  control.get('/departments', (_req, res) => {
    res.json({
      departments: [...seen.entries()].map(([id, s]) => ({
        id,
        mode: modes.get(id) ?? 'ok',
        distinctNotices: s.distinctNotices.size,
        receivedTotal: s.receivedTotal,
        duplicates: s.duplicates,
        badSignatures: s.badSignatures,
        unavailable: s.unavailable,
        notices: s.notices,
      })),
    });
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
    reset() {
      modes.clear();
      seen.clear();
    },
  };
  return api;
}
