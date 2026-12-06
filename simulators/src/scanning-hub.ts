/**
 * Scanning hub simulator. It generates answer sheets (an image and the machine's reading
 * of the marks) from a seed and uploads them to the Evaluation service the way a real hub would:
 * a manifest first, then each file, then "complete". Switches make the upload break halfway,
 * send damaged bytes, or produce unreadable and corrupt sheets.
 */
import { createHash } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z, ZodError } from 'zod';
import { makePng } from '../../packages/shared/src/png';
import { seededRandom } from '../../packages/shared/src/random';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

interface GeneratedSheet {
  sheetId: string;
  image: Buffer;
  omr: Buffer;
}

interface GeneratedBatch {
  batchId: string;
  sheets: GeneratedSheet[];
}

export interface HubOptions {
  /** Where the Evaluation API listens. */
  evaluationUrl: () => string;
  /** A token for the hub role. */
  token: () => Promise<string>;
  operatorToken?: string;
}

const generateBody = z.object({
  batchId: z.string().min(1),
  seed: z.number().int().default(1),
  sheets: z.array(z.object({ applicantId: z.string().min(1), shift: z.number().int().min(1).max(3), sheetId: z.string().optional() })).min(1),
  /** The answer key per shift (150 entries each), so that generated marks look realistic. */
  keys: z.record(z.string(), z.array(z.string())).optional(),
  unreadable: z.number().int().min(0).default(0),
  corrupt: z.number().int().min(0).default(0),
});

const uploadBody = z.object({
  batchId: z.string().min(1),
  /** Stop after this many files, as if the connection dropped. */
  breakAfterParts: z.number().int().min(0).optional(),
  /** Damage this many files in transit; the server must reject them and the hub resend. */
  damageInTransit: z.number().int().min(0).default(0),
  complete: z.boolean().default(true),
  /** A second hub sending a batch again: ask for status first, then send only what is missing. */
  resume: z.boolean().default(true),
});

export function createScanningHub(options: HubOptions) {
  const batches = new Map<string, GeneratedBatch>();
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.get('/health/ready', (_req, res) => void res.json({ status: 'ready' }));

  const control = express.Router();
  control.use((req, res, next) => {
    if (options.operatorToken && req.header('x-operator-token') !== options.operatorToken) {
      return void res.status(401).json({ error: 'Operator token required' });
    }
    next();
  });

  control.post('/generate', (req, res) => {
    const body = generateBody.parse(req.body);
    const random = seededRandom(body.seed);
    const sheets: GeneratedSheet[] = body.sheets.map((s, index) => {
      const sheetId = s.sheetId ?? `${body.batchId}-S${String(index + 1).padStart(5, '0')}`;
      const ability = 0.3 + random.next() * 0.6;
      const key = body.keys?.[String(s.shift)];
      let answers = '';
      for (let q = 0; q < 150; q += 1) {
        const roll = random.next();
        const accepted = key?.[q];
        const right = accepted && accepted !== '!' ? accepted[0]! : 'ABCD'[random.int(0, 3)]!;
        if (roll < 0.05) answers += '-';
        else if (roll < 0.05 + ability * 0.95) answers += right;
        else answers += 'ABCD'[random.int(0, 3)]!;
      }
      const unreadable = index < body.unreadable;
      const corrupt = !unreadable && index >= body.sheets.length - body.corrupt;
      const omr = Buffer.from(JSON.stringify({ applicantId: s.applicantId, shift: s.shift, readable: !unreadable, answers: unreadable ? null : answers }));
      let image = makePng(16, 20, (x, y) => [(x * 16 + index) & 255, (y * 12 + body.seed) & 255, (x * y + index * 7) & 255]);
      if (corrupt) image = image.subarray(0, Math.floor(image.length / 2)); // a truncated scan
      return { sheetId, image, omr };
    });
    batches.set(body.batchId, { batchId: body.batchId, sheets });
    res.json({ batchId: body.batchId, sheets: sheets.length, sheetIds: sheets.map((s) => s.sheetId) });
  });

  // What the scanner read from each sheet, so a scenario can work out the expected marks on its own.
  control.get('/batches/:batchId/answers', (req, res) => {
    const batch = batches.get(String(req.params.batchId));
    if (!batch) return void res.status(404).json({ error: 'No such batch' });
    res.json({
      answers: Object.fromEntries(
        batch.sheets.map((s) => [s.sheetId, (JSON.parse(s.omr.toString()) as { answers: string | null }).answers]),
      ),
    });
  });

  control.post('/upload', async (req, res) => {
    const body = uploadBody.parse(req.body);
    const batch = batches.get(body.batchId);
    if (!batch) return void res.status(404).json({ error: 'Generate the batch first' });
    const token = await options.token();
    const headers = { authorization: `Bearer ${token}` };
    const base = `${options.evaluationUrl()}/api/hub/batches`;
    const call = async (method: string, url: string, payload?: Buffer | object, extra: Record<string, string> = {}) => {
      const isBytes = Buffer.isBuffer(payload);
      const response = await fetch(url, {
        method,
        headers: { ...headers, ...(payload && !isBytes ? { 'content-type': 'application/json' } : {}), ...extra },
        body: payload === undefined ? undefined : isBytes ? new Uint8Array(payload) : JSON.stringify(payload),
      });
      const text = await response.text();
      return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
    };

    const manifest = batch.sheets.map((s) => ({
      sheetId: s.sheetId,
      imageSha256: sha256(s.image),
      imageBytes: s.image.length,
      omrSha256: sha256(s.omr),
      omrBytes: s.omr.length,
    }));
    const opened = await call('POST', base, { batchId: batch.batchId, sheets: manifest });
    if (opened.status >= 300) return void res.status(502).json({ step: 'open', ...opened });

    type Part = { sheetId: string; part: 'image' | 'omr' };
    let missing: Part[] = batch.sheets.flatMap((s) => [
      { sheetId: s.sheetId, part: 'image' as const },
      { sheetId: s.sheetId, part: 'omr' as const },
    ]);
    // The server names at most 1,000 missing files per answer and gives the true total in `missingCount`.
    const askMissing = async () => {
      const status = await call('GET', `${base}/${batch.batchId}`);
      const listed = (status.body.missing as Part[] | undefined) ?? missing;
      return { listed, count: Number(status.body.missingCount ?? listed.length) };
    };
    let outstanding = Infinity;
    if (body.resume) {
      const status = await askMissing();
      missing = status.listed;
      outstanding = status.count;
    }

    let sent = 0;
    let rejected = 0;
    let damaged = 0;
    let interrupted = false;
    for (;;) {
      for (const item of missing) {
        if (body.breakAfterParts !== undefined && sent >= body.breakAfterParts) {
          interrupted = true;
          break;
        }
        const sheet = batch.sheets.find((s) => s.sheetId === item.sheetId)!;
        const bytes = item.part === 'image' ? sheet.image : sheet.omr;
        let outgoing = bytes;
        if (damaged < body.damageInTransit) {
          outgoing = Buffer.from(bytes);
          outgoing[outgoing.length - 1] = (outgoing[outgoing.length - 1]! + 1) & 255;
          damaged += 1;
        }
        let result = await call('PUT', `${base}/${batch.batchId}/sheets/${item.sheetId}/${item.part}`, outgoing, { 'content-type': 'application/octet-stream' });
        if (result.status === 422) {
          rejected += 1;
          result = await call('PUT', `${base}/${batch.batchId}/sheets/${item.sheetId}/${item.part}`, bytes, { 'content-type': 'application/octet-stream' });
        }
        if (result.status >= 300) return void res.status(502).json({ step: 'part', item, ...result });
        sent += 1;
      }
      if (interrupted || !body.resume) break;
      // Ask again: a long list comes in pieces. Stop when nothing is missing, or when a round made no progress.
      const next = await askMissing();
      if (next.count === 0 || next.listed.length === 0 || next.count >= outstanding) break;
      missing = next.listed;
      outstanding = next.count;
    }
    if (interrupted || !body.complete) return void res.json({ batchId: batch.batchId, sent, rejected, interrupted, completed: false });
    const completed = await call('POST', `${base}/${batch.batchId}/complete`);
    res.status(completed.status < 300 ? 200 : 502).json({ batchId: batch.batchId, sent, rejected, interrupted: false, completed: completed.status < 300, response: completed.body });
  });

  control.post('/reset', (_req, res) => {
    batches.clear();
    res.json({ ok: true });
  });
  app.use('/control', control);

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error instanceof ZodError ? 400 : 500).json({ error: String(error) });
  });
  return { app, reset: () => batches.clear() };
}
