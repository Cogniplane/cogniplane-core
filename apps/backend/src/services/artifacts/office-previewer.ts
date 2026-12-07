import type { OfficePreview } from "@cogniplane/shared-types";

import type { ArtifactStorage } from "./artifact-storage.js";
import { extractOfficePreview, OfficeExtractError } from "./office-preview-extract.js";
import { PdfPreviewSlots } from "./pdf-preview-slots.js";

// Limits of an Office preview call. The extraction limits are in
// `office-preview-extract.ts`.

/** A larger stored file gets no preview. */
export const OFFICE_PREVIEW_MAX_SOURCE_BYTES = 10 * 1024 * 1024;
/** Extractions at the same time in this process, for all tenants. */
export const OFFICE_PREVIEW_MAX_CONCURRENT = 2;
/** The longest wait for a slot. After it the call is `busy`. */
export const OFFICE_PREVIEW_QUEUE_TIMEOUT_MS = 10_000;
/** The longest read of the stored file. After it the call is `busy`. */
export const OFFICE_PREVIEW_READ_TIMEOUT_MS = 15_000;
/** The longest extraction. After it the call is `failed`. */
export const OFFICE_PREVIEW_TIMEOUT_MS = 10_000;

const MAX_QUEUED_PER_SLOT = 8;
const MAX_QUEUED_PER_TENANT_PER_SLOT = 2;

/**
 * Why a preview call gave no result.
 * - `too_large`: the stored file is over the size limit. Permanent.
 * - `busy`: no slot became free in time, or the read of the stored file was
 *   too slow. The client can try again.
 * - `failed`: the file is malformed, uses a part that the preview cannot
 *   read, or took longer than the time budget.
 */
export type OfficePreviewFailure = "too_large" | "busy" | "failed";

/** The message holds the step name only: parser diagnostics can quote the document. */
export class OfficePreviewError extends Error {
  constructor(readonly reason: OfficePreviewFailure, readonly step: string) {
    super(`Office preview stopped at ${step} (${reason})`);
    this.name = "OfficePreviewError";
  }
}

export type OfficePreviewSource = { storageKey: string; mimeType: string };

/** `tenantId` gives tenants turns for the slots. It is never logged. */
export type OfficePreviewContext = { tenantId: string; signal?: AbortSignal };

export interface OfficePreviewerOptions {
  storage: Pick<ArtifactStorage, "openReadStream">;
  logger?: { warn(payload: unknown, message: string): void };
  maxConcurrent?: number;
  queueTimeoutMs?: number;
  readTimeoutMs?: number;
  timeoutMs?: number;
  maxSourceBytes?: number;
  extract?: typeof extractOfficePreview;
}

/**
 * Extracts a read-only preview of a stored DOCX or XLSX file: its text,
 * headings, lists and tables, or the cell values of its worksheets. The
 * browser gets this structure as JSON, never the markup of the file. The
 * stored file is read and never changed, and nothing is cached.
 *
 * The extraction runs in this process. It reads at most
 * `OFFICE_PREVIEW_MAX_SOURCE_BYTES`, inflates each part with a byte bound,
 * yields to the event loop while it scans, and stops at its time budget. At
 * most `maxConcurrent` extractions run at the same time, and one tenant holds
 * at most half of them.
 *
 * The caller checks access before the call and again after it.
 */
export class OfficePreviewer {
  private readonly slots: PdfPreviewSlots;
  private readonly queueTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly timeoutMs: number;
  private readonly maxSourceBytes: number;
  private readonly extract: typeof extractOfficePreview;

  constructor(private readonly options: OfficePreviewerOptions) {
    const maxConcurrent = options.maxConcurrent ?? OFFICE_PREVIEW_MAX_CONCURRENT;
    this.slots = new PdfPreviewSlots({
      limit: maxConcurrent,
      maxActivePerTenant: Math.max(1, Math.ceil(maxConcurrent / 2)),
      maxWaiting: maxConcurrent * MAX_QUEUED_PER_SLOT,
      maxWaitingPerTenant: maxConcurrent * MAX_QUEUED_PER_TENANT_PER_SLOT
    });
    this.queueTimeoutMs = options.queueTimeoutMs ?? OFFICE_PREVIEW_QUEUE_TIMEOUT_MS;
    this.readTimeoutMs = options.readTimeoutMs ?? OFFICE_PREVIEW_READ_TIMEOUT_MS;
    this.timeoutMs = options.timeoutMs ?? OFFICE_PREVIEW_TIMEOUT_MS;
    this.maxSourceBytes = options.maxSourceBytes ?? OFFICE_PREVIEW_MAX_SOURCE_BYTES;
    this.extract = options.extract ?? extractOfficePreview;
  }

  /** Throws `OfficePreviewError`, or the reason of the caller's signal. */
  async preview(source: OfficePreviewSource, context: OfficePreviewContext): Promise<OfficePreview> {
    const startedAt = Date.now();
    const caller = context.signal;
    const budgetOf = (ms: number) => {
      const budget = AbortSignal.timeout(ms);
      return { budget, signal: caller ? AbortSignal.any([caller, budget]) : budget };
    };
    const report = (failure: OfficePreviewError, timedOut: boolean): OfficePreviewError => {
      this.options.logger?.warn(
        { reason: failure.reason, step: failure.step, timedOut, durationMs: Date.now() - startedAt },
        "Office preview did not complete"
      );
      return failure;
    };

    const queue = budgetOf(this.queueTimeoutMs);
    if (!(await this.slots.acquire(queue.signal, context.tenantId))) {
      caller?.throwIfAborted();
      throw report(new OfficePreviewError("busy", "slot"), queue.budget.aborted);
    }

    try {
      const read = budgetOf(this.readTimeoutMs);
      let file: Buffer;
      try {
        file = await this.readSource(source.storageKey, read.signal);
      } catch (error) {
        if (caller?.aborted) throw caller.reason ?? error;
        if (error instanceof OfficePreviewError) throw report(error, false);
        // A slow store says nothing about the document: the client can try again.
        if (read.budget.aborted) throw report(new OfficePreviewError("busy", "source"), true);
        // Another storage failure is not a property of the document. The
        // route answers it as an unexpected error.
        throw error;
      }

      const run = budgetOf(this.timeoutMs);
      try {
        return await this.extract(file, source.mimeType, run.signal);
      } catch (error) {
        if (caller?.aborted) throw caller.reason ?? error;
        if (run.budget.aborted) throw report(new OfficePreviewError("failed", "extract"), true);
        if (error instanceof OfficeExtractError) throw report(new OfficePreviewError("failed", "extract"), false);
        throw error;
      }
    } finally {
      this.slots.release(context.tenantId);
    }
  }

  /** Reads the stored object and stops at the size limit. */
  private async readSource(storageKey: string, signal: AbortSignal): Promise<Buffer> {
    const handle = await this.options.storage.openReadStream(storageKey, { signal });
    const stream = handle.stream as NodeJS.ReadableStream & { destroy?: () => void };
    if (handle.fileSizeBytes > this.maxSourceBytes) {
      stream.destroy?.();
      throw new OfficePreviewError("too_large", "source");
    }
    const onAbort = () => stream.destroy?.();
    signal.addEventListener("abort", onAbort, { once: true });
    // The reported size can be wrong, so the read counts the bytes too.
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of stream) {
        signal.throwIfAborted();
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > this.maxSourceBytes) {
          stream.destroy?.();
          throw new OfficePreviewError("too_large", "source");
        }
        chunks.push(bytes);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks);
  }
}
