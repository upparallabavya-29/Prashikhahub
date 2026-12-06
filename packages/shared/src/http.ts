import express, { type NextFunction, type Request, type Response, type Express } from 'express';
import { ZodError } from 'zod';
import type { Logger } from './logger';
import { currentTraceId, withTrace } from './trace';

export type RawRequest = import('node:http').IncomingMessage & { rawBody?: Buffer };

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createApp(log: Logger, routes: (app: Express) => void, ready: () => Promise<void>) {
  const app = express();
  app.disable('x-powered-by');
  // Behind the web container's nginx every request arrives from the proxy; trust its X-Forwarded-For so per-address limits see the real client.
  const proxyHops = Number(process.env.TRUST_PROXY ?? 0);
  if (Number.isInteger(proxyHops) && proxyHops > 0) app.set('trust proxy', proxyHops);
  app.use((req, res, next) => {
    withTrace(req.header('x-trace-id'), () => {
      res.setHeader('x-trace-id', currentTraceId());
      res.on('finish', () => log.debug({ method: req.method, path: req.path, status: res.statusCode }, 'request'));
      next();
    });
  });
  // The raw bytes are kept for signature verification.
  app.use(express.json({ limit: '1mb', verify: (req, _res, buffer) => void ((req as RawRequest).rawBody = buffer) }));
  app.get('/health/live', (_req, res) => void res.json({ status: 'ok' }));
  app.get('/health/ready', async (_req, res) => {
    try {
      await ready();
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not ready' });
    }
  });
  routes(app);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof ZodError) return void res.status(400).json({ error: 'Invalid request', issues: error.issues });
    if (error instanceof HttpError) return void res.status(error.status).json({ error: error.message });
    log.error({ error }, 'unhandled error');
    res.status(500).json({ error: 'Internal error' });
  });
  return app;
}
