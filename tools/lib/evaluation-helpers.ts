/** Shared setup for the scenarios that exercise the Evaluation service: keys, a release, hub uploads, waiting for scores. */
import type { Platform, PlatformConfig } from './platform';
import { preparePopulation, randomKey, type Seat } from './population';

export interface Base {
  seats: Seat[];
  keys: Record<number, string[]>;
  keyIds: Record<number, number>;
  releaseId: number;
}

export interface Progress {
  releaseId: number;
  sheets: number;
  scoreable: number;
  scored: number;
  missing: number;
  blocking: { unreadable: number; corrupt: number; flagged: number };
  normalised: boolean;
  staleResults: number;
  complete: boolean;
}

/** Seats a small population and creates the first key release (provisional keys for the three papers). */
export async function evaluationBase(platform: Platform, config: PlatformConfig, seed: number, count: number): Promise<Base> {
  const { seats } = await preparePopulation(platform, config, seed, count);
  const keys: Record<number, string[]> = Object.fromEntries([1, 2, 3].map((s) => [s, randomKey(seed, s)]));
  const keyIds: Record<number, number> = {};
  for (const shift of [1, 2, 3]) {
    keyIds[shift] = (await platform.evaluation<{ id: number }>('expert', 'POST', '/api/admin/keys', { shift, answers: keys[shift], reason: 'initial key' })).id;
  }
  const { releaseId } = await platform.evaluation<{ releaseId: number }>('expert', 'POST', '/api/admin/releases', { label: 'initial', reason: 'initial key', keys: keyIds });
  return { seats, keys, keyIds, releaseId };
}

export interface HubUpload {
  sheetIds: string[];
  answers: Record<string, string | null>;
  completed: boolean;
}

/** Has the simulated hub scan and upload a group of candidates' sheets as one batch. */
export async function hubUpload(
  platform: Platform,
  seed: number,
  batchId: string,
  group: Seat[],
  keys: Record<number, string[]>,
  extra: { unreadable?: number; corrupt?: number; sheetPrefix?: string; sheetIds?: string[] } = {},
): Promise<HubUpload> {
  const prefix = extra.sheetPrefix ?? batchId;
  const generated = await platform.hub<{ sheetIds: string[] }>('POST', '/control/generate', {
    batchId,
    seed,
    keys,
    unreadable: extra.unreadable ?? 0,
    corrupt: extra.corrupt ?? 0,
    sheets: group.map((s, i) => ({ applicantId: s.applicantId, shift: s.shift, sheetId: extra.sheetIds?.[i] ?? `${prefix}-${s.applicantId}-${String(i).padStart(4, '0')}` })),
  });
  const uploaded = await platform.hub<{ completed: boolean }>('POST', '/control/upload', { batchId });
  const read = await platform.hub<{ answers: Record<string, string | null> }>('GET', `/control/batches/${batchId}/answers`);
  return { sheetIds: generated.sheetIds, answers: read.answers, completed: uploaded.completed };
}

export const progressOf = (platform: Platform, releaseId: number) =>
  platform.evaluation<{ progress: Progress }>('controller', 'GET', `/api/admin/releases/${releaseId}`).then((d) => d.progress);

export const waitBatchIngested = (platform: Platform, batchId: string) =>
  platform.until(`batch ${batchId} to be ingested`, async () => {
    const s = await platform.evaluation<{ status: string; outcomes: Record<string, number> }>('hub', 'GET', `/api/hub/batches/${batchId}`);
    return s.status === 'ingested' ? s : undefined;
  });

/** Waits until this many sheets are scored under the release. */
export const waitScored = (platform: Platform, releaseId: number, scored: number) =>
  platform.until(`${scored} sheets scored under release ${releaseId}`, async () => {
    const p = await progressOf(platform, releaseId);
    return p.scored >= scored ? p : undefined;
  });

export const failureStatus = (promise: Promise<unknown>) =>
  promise.then(
    () => 'accepted',
    (e: unknown) => String((e as { status?: number }).status ?? 'error'),
  );
