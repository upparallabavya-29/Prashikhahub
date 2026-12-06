/**
 * Load generator for the public lookups (result lookups and admit-card QR checks).
 * It sends real HTTP requests from a fixed number of concurrent virtual users for a fixed time
 * and reports throughput, latency percentiles and status codes. It measures the system it is
 * pointed at, on the machine it runs on; the numbers mean nothing for any other setup.
 */
import { qrToken } from '../../packages/shared/src/qr';
import { connectPlatform, type PlatformConfig } from './platform';

export interface LoadOptions {
  target: 'results' | 'card-verify';
  users: number;
  seconds: number;
  /** How many real candidates to pick requests from. */
  sample: number;
}

export interface LoadReport {
  target: string;
  users: number;
  seconds: number;
  requests: number;
  perSecond: number;
  latencyMs: { p50: number; p95: number; p99: number; max: number };
  statuses: Record<string, number>;
  errors: number;
  note: string;
}

const percentile = (sorted: number[], p: number) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!);

export async function loadTest(config: PlatformConfig, options: LoadOptions): Promise<LoadReport> {
  const platform = await connectPlatform(config);
  // Real candidates, so the lookups do real work instead of answering "not found" at once.
  const people: { applicantId: string; dob: string }[] = [];
  let after = '';
  while (people.length < options.sample) {
    const page = await platform.exam<{ seats: { applicantId: string }[]; next: string | null }>('GET', `/api/admin/seats?after=${encodeURIComponent(after)}&limit=${Math.min(500, options.sample)}`);
    for (const seat of page.seats) {
      if (people.length >= options.sample) break;
      const profile = await platform.registration<{ dateOfBirth: string }>('GET', `/api/admin/applicants/${seat.applicantId}`);
      people.push({ applicantId: seat.applicantId, dob: profile.dateOfBirth });
    }
    if (!page.next) break;
    after = page.next;
  }
  if (people.length === 0) throw new Error('No candidates to look up: load demo data first');

  const urls = people.map((p) =>
    options.target === 'results'
      ? `${config.publicUrl}/api/public/results?applicantId=${encodeURIComponent(p.applicantId)}&dob=${p.dob}`
      : `${config.publicUrl}/api/public/cards/verify?token=${encodeURIComponent(qrToken(p.applicantId, 1, config.qrSecret))}`,
  );
  const latencies: number[] = [];
  const statuses: Record<string, number> = {};
  let errors = 0;
  const stopAt = Date.now() + options.seconds * 1000;
  const started = Date.now();
  await Promise.all(
    Array.from({ length: options.users }, async (_, user) => {
      let i = user;
      while (Date.now() < stopAt) {
        const t = performance.now();
        try {
          const response = await fetch(urls[i % urls.length]!);
          await response.arrayBuffer();
          statuses[String(response.status)] = (statuses[String(response.status)] ?? 0) + 1;
        } catch {
          errors += 1;
        }
        latencies.push(performance.now() - t);
        i += options.users;
      }
    }),
  );
  const elapsed = (Date.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  return {
    target: options.target,
    users: options.users,
    seconds: Math.round(elapsed * 10) / 10,
    requests: latencies.length,
    perSecond: Math.round(latencies.length / elapsed),
    latencyMs: { p50: Math.round(percentile(latencies, 50)), p95: Math.round(percentile(latencies, 95)), p99: Math.round(percentile(latencies, 99)), max: Math.round(latencies[latencies.length - 1] ?? 0) },
    statuses,
    errors,
    note: `Measured from one client process against ${config.publicUrl}. Not a substitute for a test at the target volume (20 lakh lookups in the first hour is about 555 a second on average, several times that at the peak).`,
  };
}
