import { qrToken } from '../../packages/shared/src/qr';
import { makePng } from '../../packages/shared/src/png';
import type { Platform, PlatformConfig } from './platform';

export interface Progress {
  total: number;
  ready: number;
  pending: number;
  stale: number;
}

export interface CardVerification extends Progress {
  checked: number;
  missingObjects: number;
  mismatchCount: number;
  versionsGeneratedTwice: number;
  candidatesWithReplacedCards: number;
}

export interface CardState {
  state: 'not-started' | 'pending' | 'regenerating' | 'ready';
  version: number | null;
  position: number | null;
  pendingTotal: number | null;
}

export interface Verify {
  status: string;
  valid: boolean;
}

export const progress = (platform: Platform) => platform.cards<Progress>('controller', 'GET', '/api/admin/cards/progress');
export const verifyAll = (platform: Platform) => platform.cards<CardVerification>('controller', 'GET', '/api/admin/cards/verify');

/** Asks the Cards service to create every card record and queue the bulk run, once it knows all `n` candidates. */
export async function startCards(platform: Platform, n: number) {
  return platform.until(`the Cards service to know all ${n} candidates`, async () => {
    try {
      return await platform.cards<{ cardRecords: number; chunksQueued: number }>('controller', 'POST', '/api/admin/cards/generate', { expectedCandidates: n });
    } catch (error) {
      if (String(error).includes('409')) return undefined;
      throw error;
    }
  });
}

export async function candidateToken(platform: Platform, config: PlatformConfig, applicantId: string) {
  const profile = await platform.registration<{ dateOfBirth: string }>('GET', `/api/admin/applicants/${applicantId}`);
  const response = await fetch(`${config.registrationUrl}/api/auth/candidate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ applicantId, dateOfBirth: profile.dateOfBirth }),
  });
  if (!response.ok) throw new Error(`candidate login failed: ${response.status}`);
  return ((await response.json()) as { token: string }).token;
}

export async function candidateJson<T>(config: PlatformConfig, url: string, token: string): Promise<{ status: number; body: T }> {
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as T };
}

export async function checkQr(platform: Platform, config: PlatformConfig, applicantId: string, version: number) {
  return platform.public<Verify>('GET', `/api/public/cards/verify?token=${encodeURIComponent(qrToken(applicantId, version, config.qrSecret))}`);
}

/** A new photo that differs from every earlier one. */
export const newPhoto = (n: number) => makePng(32, 40, (x, y) => [(x * 7 + n * 40) & 255, (y * 5 + n * 90) & 255, (x + y + n * 17) & 255]);

export async function uploadPhoto(config: PlatformConfig, token: string, bytes: Buffer) {
  const response = await fetch(`${config.registrationUrl}/api/photo`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: new Uint8Array(bytes),
  });
  if (!response.ok) throw new Error(`photo upload failed: ${response.status} ${await response.text()}`);
  return (await response.json()) as { photoVersion: number };
}
