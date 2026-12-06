import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startPlatform } from './harness';

/**
 * In Compose every request reaches the APIs through the web container's nginx, which puts the real client in
 * X-Forwarded-For. With TRUST_PROXY=1 the limits count that client; without it the header is ignored (so a caller
 * cannot dodge a limit by inventing one) and everything counts as the proxy.
 */
const attempt = (url: string, forwardedFor: string, n: number) =>
  fetch(`${url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': forwardedFor },
    body: JSON.stringify({ role: 'controller', password: `wrong-${n}` }),
  }).then((r) => r.status);

async function run(url: string, forwardedFor: string, times: number) {
  const seen: Record<number, number> = {};
  for (let i = 0; i < times; i += 1) {
    const status = await attempt(url, forwardedFor, i);
    seen[status] = (seen[status] ?? 0) + 1;
  }
  return seen;
}

describe('rate limits behind the web proxy', () => {
  describe('TRUST_PROXY=1', () => {
    let platform: Awaited<ReturnType<typeof startPlatform>>;
    beforeAll(async () => {
      process.env.TRUST_PROXY = '1';
      platform = await startPlatform();
    });
    afterAll(async () => {
      delete process.env.TRUST_PROXY;
      await platform.stop();
    });

    it('limits each real client separately: one client hitting the limit does not lock out another', async () => {
      const url = platform.config.registrationUrl;
      const noisy = await run(url, '203.0.113.7', 70);
      expect(noisy[401]).toBe(60);
      expect(noisy[429]).toBe(10);
      expect(await attempt(url, '203.0.113.8', 0)).toBe(401); // a different client is still answered, not throttled
    });
  });

  describe('TRUST_PROXY not set', () => {
    let platform: Awaited<ReturnType<typeof startPlatform>>;
    beforeAll(async () => {
      delete process.env.TRUST_PROXY;
      platform = await startPlatform();
    });
    afterAll(() => platform.stop());

    it('ignores a claimed client address, so inventing one does not reset the limit', async () => {
      const url = platform.config.registrationUrl;
      const first = await run(url, '198.51.100.1', 60);
      expect(first[401]).toBe(60);
      expect(await attempt(url, '198.51.100.2', 0)).toBe(429); // a "new" address changes nothing
    });
  });
});
