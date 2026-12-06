// Reads the format and the pixel size of an image from its header bytes. It
// decodes no pixel data, so the cost does not depend on the image content.
// Formats: PNG, JPEG and WebP, the formats that a turn can send to a model
// (services/turn-images.ts).

export type ImageInfo = {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
  /** True for a WebP file that declares animation frames. */
  animated: boolean;
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, index) => bytes[offset + index] === value);
}

function ascii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index++) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function sized(mimeType: ImageInfo["mimeType"], width: number, height: number, animated = false): ImageInfo | null {
  return width > 0 && height > 0 ? { mimeType, width, height, animated } : null;
}

function readPng(bytes: Uint8Array): ImageInfo | null {
  // Signature (8), chunk length (4), "IHDR" (4), width (4), height (4).
  if (bytes.length < 24 || !ascii(bytes, 12, "IHDR")) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return sized("image/png", view.getUint32(16), view.getUint32(20));
}

function readJpeg(bytes: Uint8Array): ImageInfo | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    // Fill bytes before a marker.
    if (marker === 0xff) { offset += 1; continue; }
    // Markers with no length: TEM and the restart markers.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    // The scan starts, or the image ends, before a frame header.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = view.getUint16(offset + 2);
    if (length < 2) return null;
    // A frame header (SOF0-SOF15). DHT, JPG and DAC share the range.
    const isFrameHeader = marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      // Length (2), sample precision (1), height (2), width (2).
      if (length < 7 || offset + 9 > bytes.length) return null;
      return sized("image/jpeg", view.getUint16(offset + 7), view.getUint16(offset + 5));
    }
    offset += 2 + length;
  }
  return null;
}

function readWebp(bytes: Uint8Array): ImageInfo | null {
  // The shortest header that this function reads is the VP8L one.
  if (bytes.length < 25) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ascii(bytes, 12, "VP8X")) {
    if (bytes.length < 30) return null;
    // Flags (1), reserved (3), canvas width - 1 (3), canvas height - 1 (3).
    const animated = (bytes[20]! & 0x02) !== 0;
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return sized("image/webp", width, height, animated);
  }
  if (ascii(bytes, 12, "VP8L")) {
    // Signature byte, then width - 1 and height - 1 in 14 bits each.
    if (bytes[20] !== 0x2f) return null;
    const bits = view.getUint32(21, true);
    return sized("image/webp", 1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
  }
  if (ascii(bytes, 12, "VP8 ")) {
    // Frame tag (3), start code (3), then width and height in 14 bits each.
    if (bytes.length < 30 || !startsWith(bytes, [0x9d, 0x01, 0x2a], 23)) return null;
    return sized("image/webp", view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
  }
  return null;
}

/** Returns null when the bytes are not a PNG, JPEG or WebP image with a readable header. */
export function readImageInfo(bytes: Uint8Array): ImageInfo | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return readPng(bytes);
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return readJpeg(bytes);
  if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP")) return readWebp(bytes);
  return null;
}
