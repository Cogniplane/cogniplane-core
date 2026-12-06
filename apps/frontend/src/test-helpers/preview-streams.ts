/**
 * Bodies for the tests of the text preview limit.
 */

/** A CSV text of exactly `bytes` bytes: a header, rows of ASCII, then padding. */
export function csvOfBytes(bytes: number): string {
  const header = "id,value\n";
  const row = "1234,abcdefghij\n";
  const rows = Math.floor((bytes - header.length) / row.length);
  const text = header + row.repeat(rows);
  return text + "x".repeat(bytes - text.length);
}

/**
 * A body stream that gives `text` in chunks of `chunkBytes`. It records the
 * bytes that the reader pulled and whether the reader cancelled the download.
 */
export function countedStream(text: string, chunkBytes: number) {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + chunkBytes));
      offset += chunkBytes;
    },
    cancel() {
      cancelled = true;
    }
  });
  return {
    stream,
    bytesPulled: () => Math.min(offset, bytes.byteLength),
    cancelled: () => cancelled
  };
}
