import { crc32, deflateSync } from 'node:zlib';

export const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, check]);
}

/** A small valid RGB PNG. `pixel` returns the colour of each pixel. */
export function makePng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    raw[offset++] = 0; // no filter
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixel(x, y);
      raw[offset++] = r;
      raw[offset++] = g;
      raw[offset++] = b;
    }
  }
  return Buffer.concat([
    Buffer.from(PNG_SIGNATURE),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Checks the signature, that every chunk's checksum matches, and that the file ends with IEND.
 * Returns a reason when the image is damaged.
 */
export function pngProblem(bytes: Uint8Array): string | undefined {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 20 || !buffer.subarray(0, 8).equals(Buffer.from(PNG_SIGNATURE))) return 'not a PNG file';
  let offset = 8;
  let sawEnd = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > buffer.length) return 'truncated chunk';
    const body = buffer.subarray(offset + 4, offset + 8 + length);
    if (buffer.readUInt32BE(offset + 8 + length) !== crc32(body)) return 'checksum mismatch';
    if (buffer.toString('ascii', offset + 4, offset + 8) === 'IEND') sawEnd = true;
    offset = end;
  }
  return sawEnd && offset === buffer.length ? undefined : 'missing end of image';
}

/** A synthetic "photo": stable colours derived from a seed, so each version looks different. */
export function placeholderPhoto(seed: string): Buffer {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const base = [(h >>> 16) & 255, (h >>> 8) & 255, h & 255] as const;
  return makePng(24, 30, (x, y) => {
    const face = (x - 12) ** 2 + ((y - 13) * 1.1) ** 2 < 64;
    return face ? [235, 200, 170] : [base[0], base[1], (base[2] + y * 4) & 255];
  });
}
