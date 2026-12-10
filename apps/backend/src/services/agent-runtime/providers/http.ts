import type { ModelProvider } from "@cogniplane/shared-types";

import { redactSecrets } from "../../../lib/redact-secrets.js";
import { ProviderHttpError } from "./types.js";

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
const RETRY_DELAYS_MS = [300, 800];
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const HEADER_TIMEOUT_MS = 60_000;
const ERROR_BODY_TIMEOUT_MS = 2_000;

export function sanitizeProviderStreamError(provider: ModelProvider, rawMessage: unknown): string {
  const fallback = `${provider} provider stream failed.`;
  if (typeof rawMessage !== "string" || !rawMessage.trim()) return fallback;
  return redactSecrets(rawMessage.trim()).slice(0, 400);
}

export type ProviderFetchOptions = {
  provider: ModelProvider;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal: AbortSignal;
  maxRetries: number;
  beforeRetry?: () => Promise<void>;
  fetchFn?: typeof fetch;
};

/**
 * Executes a streaming POST to a model provider with bounded retries before any
 * response bytes are accepted.
 * - Never embeds request bodies, image data, or API keys in thrown errors.
 * - Runs `beforeRetry` (liveness + execution check) before each retry attempt.
 * - Disables redirects to keep provider URLs pinned.
 */
export async function fetchProviderStream(options: ProviderFetchOptions): Promise<Response> {
  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  const maxRetries = Math.max(0, Math.min(options.maxRetries, RETRY_DELAYS_MS.length));
  const serializedBody = JSON.stringify(options.body);

  for (let attempt = 0; ; attempt++) {
    options.signal.throwIfAborted();
    if (attempt > 0) {
      // Backoff first, then run authorization/liveness guards immediately before
      // sending the retry so revocation during backoff always blocks the prompt.
      await sleepAbortable(RETRY_DELAYS_MS[attempt - 1] ?? 500, options.signal);
      options.signal.throwIfAborted();
      await options.beforeRetry?.();
      options.signal.throwIfAborted();
    }

    const headerAbort = new AbortController();
    const onParentAbort = () => headerAbort.abort(options.signal.reason);
    options.signal.addEventListener("abort", onParentAbort, { once: true });
    let timedOut = false;
    const headerTimer = setTimeout(() => {
      timedOut = true;
      headerAbort.abort(new Error(`Provider request timed out waiting for headers (${HEADER_TIMEOUT_MS}ms).`));
    }, HEADER_TIMEOUT_MS);
    headerTimer.unref?.();

    let response: Response;
    try {
      response = await fetchImpl(options.url, {
        method: "POST",
        headers: options.headers,
        body: serializedBody,
        redirect: "error",
        signal: headerAbort.signal
      });
    } catch (err) {
      clearTimeout(headerTimer);
      options.signal.removeEventListener("abort", onParentAbort);
      if (options.signal.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : err;
      const cleanErr = timedOut
        ? new ProviderHttpError(504, `${options.provider} provider timed out before responding.`, options.provider)
        : new ProviderHttpError(503, sanitizeNetworkError(err, options.provider), options.provider);
      if (attempt < maxRetries) continue;
      throw cleanErr;
    }
    clearTimeout(headerTimer);
    options.signal.removeEventListener("abort", onParentAbort);

    if (response.ok) {
      if (!response.body) {
        throw new ProviderHttpError(502, `${options.provider} provider returned an empty response body.`, options.provider);
      }
      return response;
    }

    const requestId = response.headers.get("request-id") ?? response.headers.get("x-request-id") ?? undefined;
    const errorMessage = await readSafeErrorMessage(response, options.provider, options.signal);
    const httpError = new ProviderHttpError(response.status, errorMessage, options.provider, requestId);

    if (RETRYABLE_STATUSES.has(response.status) && attempt < maxRetries) {
      continue;
    }
    throw httpError;
  }
}

async function readSafeErrorMessage(
  response: Response,
  provider: ModelProvider,
  signal: AbortSignal
): Promise<string> {
  // Drain/cancel body to keep HTTP keep-alive healthy without reflecting raw
  // provider error bodies for auth or rate-limit failures.
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    return `The ${provider} API credentials were rejected (HTTP ${response.status}).`;
  }
  if (response.status === 429) {
    await response.body?.cancel().catch(() => {});
    return `The ${provider} model provider rate-limited this request (HTTP 429). Try again shortly.`;
  }
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    throw signal.reason instanceof Error ? signal.reason : new Error("Provider request aborted.");
  }
  let rawText: string;
  try {
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      const deadline = Date.now() + ERROR_BODY_TIMEOUT_MS;
      const onAbort = () => {
        void reader.cancel(signal.reason).catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        for (;;) {
          if (signal.aborted) break;
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) break;
          const readResult = await raceChunkWithDeadline(reader, remainingMs, signal);
          if (!readResult || readResult.done) break;
          const value = readResult.value;
          if (!value) break;
          const remaining = MAX_ERROR_BODY_BYTES - total;
          if (remaining <= 0) break;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (total >= MAX_ERROR_BODY_BYTES) break;
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Provider request aborted.");
      }
      const merged = new Uint8Array(total);
      let off = 0;
      for (const chunk of chunks) {
        merged.set(chunk, off);
        off += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(merged);
    } else {
      rawText = (await response.text()).slice(0, MAX_ERROR_BODY_BYTES);
    }
  } catch (err) {
    if (signal.aborted) throw err;
    return `${provider} provider request failed with HTTP ${response.status}.`;
  }

  let extracted = "";
  try {
    const parsed = JSON.parse(rawText) as {
      error?: { message?: unknown; type?: unknown } | string;
      message?: unknown;
    };
    if (typeof parsed.error === "string") extracted = parsed.error;
    else if (typeof parsed.error?.message === "string") extracted = parsed.error.message;
    else if (typeof parsed.message === "string") extracted = parsed.message;
  } catch {
    extracted = "";
  }

  const safe = redactSecrets(extracted || `${provider} provider request failed with HTTP ${response.status}.`);
  return safe.slice(0, 800);
}

function raceChunkWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
  signal: AbortSignal
): Promise<{ done: boolean; value?: Uint8Array } | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val: { done: boolean; value?: Uint8Array } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(val);
    };
    const onAbort = () => done(null);
    const timer = setTimeout(() => done(null), ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (res) => done(res),
      () => done(null)
    );
  });
}

function sanitizeNetworkError(err: unknown, provider: ModelProvider): string {
  const msg = err instanceof Error ? err.message : String(err);
  return redactSecrets(`${provider} provider request failed: ${msg}`).slice(0, 400);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Strips provider-incompatible JSON Schema keywords while preserving structure.
 */
export function cleanJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$schema") continue;
    copy[k] = v;
  }
  if (!copy.type) copy.type = "object";
  if (copy.type === "object" && !copy.properties) copy.properties = {};
  return copy;
}
