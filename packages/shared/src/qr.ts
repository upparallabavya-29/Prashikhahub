import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The text inside an admit card's QR code. It names the card and its version and carries a
 * keyed checksum, so a forged or edited code is refused without any lookup. Whether a
 * genuine code is still valid is a separate question, answered from the read model.
 */
export function qrToken(applicantId: string, version: number, secret: string): string {
  const mac = createHmac('sha256', secret).update(`${applicantId}.${version}`).digest('hex').slice(0, 20);
  return `${applicantId}.${version}.${mac}`;
}

export function parseQrToken(token: string, secret: string): { applicantId: string; version: number } | undefined {
  const last = token.lastIndexOf('.');
  const middle = token.lastIndexOf('.', last - 1);
  if (last < 0 || middle < 0) return undefined;
  const applicantId = token.slice(0, middle);
  const version = Number(token.slice(middle + 1, last));
  if (!applicantId || !Number.isInteger(version) || version < 1) return undefined;
  const expected = Buffer.from(qrToken(applicantId, version, secret));
  const actual = Buffer.from(token);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
  return { applicantId, version };
}

/** "Asha Kumar Rao" becomes "A*** K*** R***". */
export function maskName(fullName: string): string {
  return (
    fullName
      .trim()
      .split(/\s+/)
      .map((part) => `${part[0] ?? ''}***`)
      .join(' ') || '***'
  );
}
