import { createParser, type EventSourceMessage } from "eventsource-parser";

const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const MAX_SSE_EVENT_BYTES = 4 * 1024 * 1024;

export type SseEvent = {
  event: string;
  data: string;
};

/**
 * Streams parsed SSE events from a fetch Response body.
 * - Cancels the underlying reader cleanly on abort, error, or early consumer exit.
 * - Enforces a per-chunk read-idle timeout so half-open provider sockets cannot hang forever.
 * - Bounds both unfinished-event parser buffering and queued event bytes so malformed
 *   or malicious streams cannot exhaust replica memory.
 */
export async function* readSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS
): AsyncIterable<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const queued: SseEvent[] = [];
  let pendingBytes = 0;
  let unfinishedBytes = 0;

  const parser = createParser({
    onEvent(msg: EventSourceMessage) {
      unfinishedBytes = 0;
      pendingBytes += msg.data.length;
      if (pendingBytes > MAX_SSE_EVENT_BYTES) {
        throw new Error("Provider SSE event exceeded maximum size.");
      }
      queued.push({ event: msg.event ?? "message", data: msg.data });
    }
  });

  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) {
    void reader.cancel(signal.reason).catch(() => {});
    throw abortError(signal.reason);
  }
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await readWithIdleTimeout(reader, idleTimeoutMs, signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        unfinishedBytes += value.byteLength;
        if (unfinishedBytes > MAX_SSE_EVENT_BYTES) {
          throw new Error("Provider SSE unfinished event exceeded maximum size.");
        }
        parser.feed(decoder.decode(value, { stream: true }));
      }
      while (queued.length > 0) {
        const next = queued.shift()!;
        pendingBytes = Math.max(0, pendingBytes - next.data.length);
        yield next;
      }
    }
    const trailing = decoder.decode();
    if (trailing) {
      unfinishedBytes += trailing.length;
      if (unfinishedBytes > MAX_SSE_EVENT_BYTES) {
        throw new Error("Provider SSE unfinished event exceeded maximum size.");
      }
      parser.feed(trailing);
    }
    parser.reset({ consume: true });
    while (queued.length > 0) {
      const next = queued.shift()!;
      pendingBytes = Math.max(0, pendingBytes - next.data.length);
      yield next;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      await reader.cancel();
    } catch {
      // ignore cancel errors on already closed/aborted stream
    }
    reader.releaseLock();
  }
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  signal: AbortSignal
): Promise<{ done: boolean; value?: Uint8Array }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const guards: Promise<never>[] = [];

  if (timeoutMs > 0) {
    guards.push(
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Provider stream idle timeout after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
      })
    );
  }
  guards.push(
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(abortError(signal.reason));
        return;
      }
      onAbort = () => reject(abortError(signal.reason));
      signal.addEventListener("abort", onAbort, { once: true });
    })
  );

  try {
    return await Promise.race([reader.read(), ...guards]);
  } catch (err) {
    if (signal.aborted) throw abortError(signal.reason);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
