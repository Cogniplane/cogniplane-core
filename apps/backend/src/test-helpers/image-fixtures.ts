// Image headers for tests. Each buffer has a valid header for its format and
// no pixel data, which is all that lib/image-info.ts reads. `padTo` adds zero
// bytes after the header to reach a file size.

function padded(header: Buffer, padTo?: number): Buffer {
  return padTo && padTo > header.length ? Buffer.concat([header, Buffer.alloc(padTo - header.length)]) : header;
}

export function pngBytes(width: number, height: number, padTo?: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[24] = 8;
  header[25] = 6;
  return padded(header, padTo);
}

export function jpegBytes(width: number, height: number, padTo?: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const frame = Buffer.alloc(19);
  frame[0] = 0xff;
  frame[1] = 0xc0;
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  frame[9] = 3;
  return padded(Buffer.concat([Buffer.from([0xff, 0xd8]), app0, frame]), padTo);
}

function riff(chunk: Buffer): Buffer {
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(4 + chunk.length, 4);
  header.write("WEBP", 8, "ascii");
  return Buffer.concat([header, chunk]);
}

/** Extended format (VP8X). `animated` sets the animation flag. */
export function webpBytes(width: number, height: number, options: { animated?: boolean; padTo?: number } = {}): Buffer {
  const chunk = Buffer.alloc(18);
  chunk.write("VP8X", 0, "ascii");
  chunk.writeUInt32LE(10, 4);
  chunk[8] = options.animated ? 0x02 : 0x00;
  chunk.writeUIntLE(width - 1, 12, 3);
  chunk.writeUIntLE(height - 1, 15, 3);
  return padded(riff(chunk), options.padTo);
}

export function webpLosslessBytes(width: number, height: number): Buffer {
  const chunk = Buffer.alloc(13);
  chunk.write("VP8L", 0, "ascii");
  chunk.writeUInt32LE(5, 4);
  chunk[8] = 0x2f;
  chunk.writeUInt32LE(((height - 1) << 14) | (width - 1), 9);
  return riff(chunk);
}

export function webpLossyBytes(width: number, height: number): Buffer {
  const chunk = Buffer.alloc(18);
  chunk.write("VP8 ", 0, "ascii");
  chunk.writeUInt32LE(10, 4);
  Buffer.from([0x9d, 0x01, 0x2a]).copy(chunk, 11);
  chunk.writeUInt16LE(width, 14);
  chunk.writeUInt16LE(height, 16);
  return riff(chunk);
}

export function gifBytes(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.write("GIF89a", 0, "ascii");
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  return header;
}
