import { createInflateRaw, inflateRawSync } from "node:zlib";

import type JSZip from "jszip";

// Zip reading with bounds, for archives that a user or an outside host gives
// us: skill bundles and Office files (DOCX and XLSX are zip packages).

/** A zip entry that is over a limit or cannot be read. The message names the entry only. */
export class ZipEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipEntryError";
  }
}

// jszip does not expose an entry's raw compressed bytes or its compression
// method through its public API, but it keeps both on the internal `_data`
// object it builds while parsing the central directory. `inflateZipEntryBounded`
// and `inflateZipEntryPrefix` need them, so this type names what we reach for.
// Pinned by `bounded-zip.test.ts` and `skill-import-service.test.ts`, which
// build real archives — a jszip bump that reshapes these fails the suites
// rather than silently disabling the cap.
type ZipEntryWithMetadata = JSZip.JSZipObject & {
  _data?: {
    uncompressedSize?: number;
    compressedSize?: number;
    compressedContent?: Uint8Array;
    compression?: { magic?: string };
  };
};

/** The size that the archive declares for the entry. Whoever built the archive wrote it. */
export function getZipEntryDeclaredSize(entry: JSZip.JSZipObject): number | null {
  const value = (entry as ZipEntryWithMetadata)._data?.uncompressedSize;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function getCompressedSize(entry: JSZip.JSZipObject): number | null {
  const value = (entry as ZipEntryWithMetadata)._data?.compressedSize;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Zip compression method 0 (stored) — the bytes already are the content. */
const ZIP_METHOD_STORE_MAGIC = "\u0000\u0000";
/** Zip compression method 8 (deflate) — the only compressed method we accept. */
const ZIP_METHOD_DEFLATE_MAGIC = "\u0008\u0000";

/**
 * Largest expansion any single entry is allowed, as a multiple of the
 * compressed bytes actually present for it.
 *
 * Generous on purpose. This is not the memory bound — `maxOutputLength` below
 * is, and it is additionally floored by the caller's per-file byte cap. The
 * ratio only rejects the shape of a bomb with a message that explains itself.
 * Measured on real content: prose 2-3x, JSON about 10x, but a legitimately
 * repetitive generated file reaches ~175x, so a tight bound here would reject
 * honest bundles for no safety gain.
 */
const MAX_ZIP_COMPRESSION_RATIO = 1000;

/**
 * Inflate one zip entry with a hard cap on how many bytes may be ALLOCATED.
 *
 * This is the zip-bomb defense, and reaching it meant discarding two designs
 * that look like they work:
 *
 *  - **Trusting `uncompressedSize`.** It comes from the central directory,
 *    which whoever built the archive wrote. Checking a size — or a ratio —
 *    against it proves nothing: a bomb declares 64 bytes and passes every such
 *    check. jszip does compare the inflated length to it, but only on the
 *    stream's "end" event, i.e. after the entry is fully in memory. That
 *    comparison reports the OOM rather than preventing it.
 *
 *  - **Counting bytes off `entry.nodeStream()` and destroying at a cap.**
 *    Measured against jszip 3.10.1: with a 20 MB entry and a 1 KB cap the
 *    internal worker still produced all 20 MB after `destroy()`, and after
 *    `_helper.pause()` too. The Readable stops delivering; the decompression
 *    does not stop running. Streaming bounds what we retain, never what the
 *    process allocates — and allocation is what an OOM is about.
 *
 * So this bypasses jszip's inflater and drives zlib directly, where
 * `maxOutputLength` is enforced inside the decompressor: it throws
 * `ERR_BUFFER_TOO_LARGE` at the limit without allocating past it. Measured on
 * an archive declaring 64 bytes for 50 MB of content, this returns with an RSS
 * delta under 1 MB where `entry.async()` grew the process by the full amount.
 *
 * The budget is the smaller of the ratio allowance and the per-file byte cap,
 * so neither can be escaped by satisfying the other. Throws `ZipEntryError`.
 */
export function inflateZipEntryBounded(entry: JSZip.JSZipObject, maxFileBytes: number): Buffer {
  const data = (entry as ZipEntryWithMetadata)._data;
  const compressedContent = data?.compressedContent;
  const magic = data?.compression?.magic;
  const compressedSize = getCompressedSize(entry);

  if (!compressedContent || compressedSize === null || typeof magic !== "string") {
    // A jszip version that reshapes `_data` lands here. Refuse rather than
    // fall back to the unbounded path: a read failing loudly is a far better
    // outcome than the cap quietly ceasing to exist.
    throw new ZipEntryError(`Unable to read the compressed contents of zip entry: ${entry.name}`);
  }

  const raw = Buffer.from(
    compressedContent.buffer,
    compressedContent.byteOffset,
    compressedContent.byteLength
  );

  if (magic === ZIP_METHOD_STORE_MAGIC) {
    // Stored: no expansion is possible, the bytes are the content.
    if (raw.byteLength > maxFileBytes) {
      throw new ZipEntryError(`Zip entry ${entry.name} exceeds the maximum file size of ${maxFileBytes} bytes.`);
    }
    return Buffer.from(raw);
  }

  if (magic !== ZIP_METHOD_DEFLATE_MAGIC) {
    throw new ZipEntryError(`Zip entry ${entry.name} uses an unsupported compression method.`);
  }

  const maxOutputLength = Math.min(
    Math.max(compressedSize, 1) * MAX_ZIP_COMPRESSION_RATIO,
    maxFileBytes
  );

  try {
    return inflateRawSync(raw, { maxOutputLength });
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new ZipEntryError(
        `Zip entry ${entry.name} expands past the ${maxOutputLength}-byte limit allowed for its ${compressedSize} compressed bytes.`
      );
    }
    throw new ZipEntryError(`Zip entry ${entry.name} could not be decompressed.`);
  }
}

/**
 * Inflates the first `maxBytes` bytes of one zip entry. `complete` is false
 * when the entry has more bytes. Use it when the first part of an entry is
 * useful (a preview), and `inflateZipEntryBounded` when the whole entry is
 * needed.
 *
 * The decompression runs in the zlib thread pool, so it does not block the
 * event loop, and the stream is destroyed at the limit. Measured on Node 26:
 * for a 400 MB entry and a 1 MB limit, the inflation stops at the limit and
 * the RSS grows by about 1 MB. Throws `ZipEntryError`, or the reason of
 * `signal` when it aborts.
 */
export function inflateZipEntryPrefix(
  entry: JSZip.JSZipObject,
  maxBytes: number,
  signal: AbortSignal
): Promise<{ bytes: Buffer; complete: boolean }> {
  const data = (entry as ZipEntryWithMetadata)._data;
  const compressedContent = data?.compressedContent;
  const magic = data?.compression?.magic;
  if (!compressedContent || typeof magic !== "string") {
    return Promise.reject(new ZipEntryError(`Unable to read the compressed contents of zip entry: ${entry.name}`));
  }
  const raw = Buffer.from(compressedContent.buffer, compressedContent.byteOffset, compressedContent.byteLength);
  if (magic === ZIP_METHOD_STORE_MAGIC) {
    return Promise.resolve({ bytes: Buffer.from(raw.subarray(0, maxBytes)), complete: raw.byteLength <= maxBytes });
  }
  if (magic !== ZIP_METHOD_DEFLATE_MAGIC) {
    return Promise.reject(new ZipEntryError(`Zip entry ${entry.name} uses an unsupported compression method.`));
  }
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise((resolve, reject) => {
    const inflater = createInflateRaw({ chunkSize: 64 * 1024 });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: { bytes: Buffer; complete: boolean } | null, error?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      inflater.destroy();
      if (result) resolve(result);
      else reject(error);
    };
    const onAbort = () => finish(null, signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    inflater.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size));
        finish({ bytes: Buffer.concat(chunks), complete: false });
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    inflater.on("end", () => finish({ bytes: Buffer.concat(chunks), complete: true }));
    inflater.on("error", () => finish(null, new ZipEntryError(`Zip entry ${entry.name} could not be decompressed.`)));
    inflater.end(raw);
  });
}

/** Signature at the start of each central directory record ("PK\x01\x02"). */
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

/**
 * True when the archive can have more than `maxEntries` entries. Call it
 * before JSZip parses the archive.
 *
 * JSZip makes objects for every central directory record before we see any
 * entry. It reads records while their signature repeats and ignores the count
 * in the end record, so that count is no bound. Each record that JSZip reads
 * starts with the signature at a different offset, so the number of signature
 * matches in the buffer is an upper bound. File content that contains the same
 * 4 bytes can only make the count larger.
 */
export function zipEntryCountExceeds(archiveBuffer: Buffer, maxEntries: number): boolean {
  let count = 0;
  let offset = archiveBuffer.indexOf(ZIP_CENTRAL_DIRECTORY_SIGNATURE);
  while (offset !== -1) {
    count += 1;
    if (count > maxEntries) return true;
    offset = archiveBuffer.indexOf(ZIP_CENTRAL_DIRECTORY_SIGNATURE, offset + 1);
  }
  return false;
}
