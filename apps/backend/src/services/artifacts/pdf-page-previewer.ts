import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { AppConfig } from "../../config.js";
import { runBoundedBinary, type RunBinary } from "../../lib/bounded-binary.js";
import type { ArtifactStorage } from "./artifact-storage.js";
import { PdfPreviewSlots } from "./pdf-preview-slots.js";

// Limits of a PDF page preview. They bound the work that one stored PDF can
// cause, also when the file is large or malformed.

/** A larger stored PDF gets no page preview. */
export const PDF_PREVIEW_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
/** Pages after this one are not rendered. */
export const PDF_PREVIEW_MAX_PAGES = 200;
/** The longest side of a page image, in pixels. It bounds the raster. */
export const PDF_PREVIEW_RENDER_SIDE_PX = 2000;
/** A larger page image is refused. */
export const PDF_PREVIEW_MAX_IMAGE_BYTES = 16 * 1024 * 1024;
// One call has three steps, each with its own time budget. A slow queue or a
// slow store then cannot use the time of the tool, and the answer tells a
// busy server apart from a document that cannot be rendered.
/** The longest wait for a slot. After it the call is `busy`. */
export const PDF_PREVIEW_QUEUE_TIMEOUT_MS = 10_000;
/** The longest copy of the stored PDF. After it the call is `busy`. */
export const PDF_PREVIEW_COPY_TIMEOUT_MS = 15_000;
/** The longest tool run. After it the tool is killed and the call is `failed`. */
export const PDF_PREVIEW_TIMEOUT_MS = 20_000;

const MAX_TOOL_OUTPUT_BYTES = 1024 * 1024;
const MAX_QUEUED_PER_SLOT = 16;
// One tenant can wait for at most this many calls per slot; over it the
// tenant gets `busy`, so it cannot fill the whole wait queue.
const MAX_QUEUED_PER_TENANT_PER_SLOT = 4;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Why a preview call gave no result.
 * - `too_large`: the stored PDF is over the size limit. Permanent.
 * - `busy`: no slot became free in time, or the copy of the stored PDF was
 *   too slow. The client can try again.
 * - `failed`: a tool failed, timed out, or gave no usable result.
 */
export type PdfPreviewFailure = "too_large" | "busy" | "failed";

/** The message holds the step name only: tool diagnostics can quote the document. */
export class PdfPreviewError extends Error {
  constructor(
    readonly reason: PdfPreviewFailure,
    readonly step: string,
    /** The tool binary is not on the host: a deployment fault, not a document fault. */
    readonly toolMissing = false
  ) {
    super(`PDF page preview stopped at ${step} (${reason})`);
    this.name = "PdfPreviewError";
  }
}

export type PdfPreviewInfo = {
  /** Pages in the document. */
  pageCount: number;
  /** Pages that the preview renders: the first `PDF_PREVIEW_MAX_PAGES`. */
  previewPageCount: number;
};

export type PdfPreviewSource = { storageKey: string };

/** `tenantId` gives tenants turns for the slots. It is never logged. */
export type PdfPreviewContext = { tenantId: string; signal?: AbortSignal };

export interface PdfPagePreviewerOptions {
  storage: Pick<ArtifactStorage, "openReadStream">;
  pdfinfoPath: string;
  pdftoppmPath: string;
  /** Runs each tool under `prlimit` with this address space limit. Absent: no limit. */
  memoryLimit?: { prlimitPath: string; bytes: number };
  /** Tool runs at the same time in this process, for all tenants. */
  maxConcurrent: number;
  logger?: { warn(payload: unknown, message: string): void };
  runBinary?: RunBinary;
  queueTimeoutMs?: number;
  copyTimeoutMs?: number;
  /** The budget of one tool run. */
  timeoutMs?: number;
  maxSourceBytes?: number;
  maxImageBytes?: number;
}

type Step = (name: string) => void;

/**
 * Renders the pages of a stored PDF as PNG images for the preview, with
 * Poppler on the backend host: `pdfinfo` reads the page count and `pdftoppm`
 * renders one page for each call. The browser gets only images, so no PDF
 * content runs in it. The stored PDF is read and never changed. The copy and
 * the page image are in a private temporary directory that is removed before
 * the call returns. Nothing is cached.
 *
 * The caller checks access before the call and again after it.
 */
export class PdfPagePreviewer {
  private readonly run: RunBinary;
  private readonly slots: PdfPreviewSlots;
  private readonly queueTimeoutMs: number;
  private readonly copyTimeoutMs: number;
  private readonly timeoutMs: number;
  private readonly maxSourceBytes: number;
  private readonly maxImageBytes: number;

  constructor(private readonly options: PdfPagePreviewerOptions) {
    this.run = options.runBinary ?? runBoundedBinary;
    this.slots = new PdfPreviewSlots({
      limit: options.maxConcurrent,
      // One tenant holds at most half of the slots (one, when there is only one).
      maxActivePerTenant: Math.max(1, Math.ceil(options.maxConcurrent / 2)),
      maxWaiting: options.maxConcurrent * MAX_QUEUED_PER_SLOT,
      maxWaitingPerTenant: options.maxConcurrent * MAX_QUEUED_PER_TENANT_PER_SLOT
    });
    this.queueTimeoutMs = options.queueTimeoutMs ?? PDF_PREVIEW_QUEUE_TIMEOUT_MS;
    this.copyTimeoutMs = options.copyTimeoutMs ?? PDF_PREVIEW_COPY_TIMEOUT_MS;
    this.timeoutMs = options.timeoutMs ?? PDF_PREVIEW_TIMEOUT_MS;
    this.maxSourceBytes = options.maxSourceBytes ?? PDF_PREVIEW_MAX_SOURCE_BYTES;
    this.maxImageBytes = options.maxImageBytes ?? PDF_PREVIEW_MAX_IMAGE_BYTES;
  }

  static fromAppConfig(input: {
    config: Pick<
      AppConfig,
      | "PDFINFO_BINARY_PATH"
      | "PDFTOPPM_BINARY_PATH"
      | "PRLIMIT_BINARY_PATH"
      | "PDF_PREVIEW_MAX_CONCURRENT"
      | "PDF_PREVIEW_MEMORY_LIMIT_MB"
    >;
    storage: Pick<ArtifactStorage, "openReadStream">;
    logger: { warn(payload: unknown, message: string): void };
    platform?: NodeJS.Platform;
  }): PdfPagePreviewer {
    const { config, logger } = input;
    // prlimit is a Linux tool (util-linux). Another platform runs the tools
    // without the address space limit; the other limits stay.
    const limited = config.PDF_PREVIEW_MEMORY_LIMIT_MB > 0;
    const supported = (input.platform ?? process.platform) === "linux";
    if (limited && !supported) {
      logger.warn(
        { platform: input.platform ?? process.platform },
        "PDF page previews run without a memory limit: PDF_PREVIEW_MEMORY_LIMIT_MB applies on Linux only."
      );
    }
    return new PdfPagePreviewer({
      storage: input.storage,
      pdfinfoPath: config.PDFINFO_BINARY_PATH,
      pdftoppmPath: config.PDFTOPPM_BINARY_PATH,
      memoryLimit: limited && supported
        ? { prlimitPath: config.PRLIMIT_BINARY_PATH, bytes: config.PDF_PREVIEW_MEMORY_LIMIT_MB * 1024 * 1024 }
        : undefined,
      maxConcurrent: config.PDF_PREVIEW_MAX_CONCURRENT,
      logger
    });
  }

  /** Reads the page count. Throws `PdfPreviewError`. */
  getInfo(source: PdfPreviewSource, context: PdfPreviewContext): Promise<PdfPreviewInfo> {
    return this.withSource(source, context, async (inputPath, _dir, signal, at) => {
      at("pdfinfo");
      const info = await this.tool(this.options.pdfinfoPath, [inputPath], signal);
      // The last match: the lines before the page count hold text of the
      // document (title, author), and the lines after it do not.
      const pageCount = Number([...info.matchAll(/^Pages:\s+(\d+)\s*$/gm)].at(-1)?.[1] ?? Number.NaN);
      if (!Number.isInteger(pageCount) || pageCount < 1) throw new PdfPreviewError("failed", "pdfinfo");
      return { pageCount, previewPageCount: Math.min(pageCount, PDF_PREVIEW_MAX_PAGES) };
    });
  }

  /**
   * Renders one page (1 is the first) as a PNG image. Throws `PdfPreviewError`,
   * also for a page that the document does not have.
   */
  renderPage(source: PdfPreviewSource, pageNumber: number, context: PdfPreviewContext): Promise<Buffer> {
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > PDF_PREVIEW_MAX_PAGES) {
      return Promise.reject(new PdfPreviewError("failed", "page"));
    }
    return this.withSource(source, context, async (inputPath, dir, signal, at) => {
      at("pdftoppm");
      const imageRoot = path.join(dir, "page");
      const page = String(pageNumber);
      await this.tool(
        this.options.pdftoppmPath,
        ["-f", page, "-l", page, "-scale-to", String(PDF_PREVIEW_RENDER_SIDE_PX), "-png", "-singlefile",
          inputPath, imageRoot],
        signal
      );
      at("image");
      const imagePath = `${imageRoot}.png`;
      if ((await stat(imagePath)).size > this.maxImageBytes) throw new PdfPreviewError("failed", "image");
      const image = await readFile(imagePath, { signal });
      if (image.length > this.maxImageBytes || !image.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        throw new PdfPreviewError("failed", "image");
      }
      return image;
    });
  }

  private async tool(file: string, args: string[], signal: AbortSignal): Promise<string> {
    const limit = this.options.memoryLimit;
    try {
      // prlimit sets the limit and then becomes the tool (exec), so an abort
      // kills the tool itself.
      return limit
        ? await this.run(limit.prlimitPath, [`--as=${limit.bytes}`, "--", file, ...args], {
          signal,
          maxOutputBytes: MAX_TOOL_OUTPUT_BYTES
        })
        : await this.run(file, args, { signal, maxOutputBytes: MAX_TOOL_OUTPUT_BYTES });
    } catch (error) {
      // No binary at the configured path. The operator needs this in the log:
      // every document fails until the host has the tool.
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        throw new PdfPreviewError("failed", path.basename(limit ? limit.prlimitPath : file), true);
      }
      throw error;
    }
  }

  /**
   * Takes a slot, copies the stored PDF to a private directory and runs
   * `action` on the copy. The wait, the copy and the tool each have a budget.
   */
  private async withSource<T>(
    source: PdfPreviewSource,
    context: PdfPreviewContext,
    action: (inputPath: string, dir: string, signal: AbortSignal, at: Step) => Promise<T>
  ): Promise<T> {
    const startedAt = Date.now();
    const caller = context.signal;
    const budgetOf = (ms: number) => {
      const budget = AbortSignal.timeout(ms);
      return { budget, signal: caller ? AbortSignal.any([caller, budget]) : budget };
    };
    const report = (failure: PdfPreviewError, timedOut: boolean): PdfPreviewError => {
      this.options.logger?.warn(
        {
          reason: failure.reason,
          step: failure.step,
          timedOut,
          toolMissing: failure.toolMissing,
          durationMs: Date.now() - startedAt
        },
        "PDF page preview did not complete"
      );
      return failure;
    };

    const queue = budgetOf(this.queueTimeoutMs);
    if (!(await this.slots.acquire(queue.signal, context.tenantId))) {
      caller?.throwIfAborted();
      // A full wait queue, or no free slot within the budget.
      throw report(new PdfPreviewError("busy", "slot"), queue.budget.aborted);
    }

    let step = "source";
    let dir: string | undefined;
    let copyTimedOut = false;
    let toolBudget: AbortSignal | undefined;
    try {
      dir = await mkdtemp(path.join(os.tmpdir(), "cogniplane-pdf-preview-"));
      const inputPath = path.join(dir, "input.pdf");
      const copy = budgetOf(this.copyTimeoutMs);
      try {
        await this.copySource(source.storageKey, inputPath, copy.signal);
      } catch (error) {
        // A slow store says nothing about the document: the client can try again.
        if (copy.budget.aborted && !(error instanceof PdfPreviewError)) {
          copyTimedOut = true;
          throw new PdfPreviewError("busy", "source");
        }
        throw error;
      }
      const tool = budgetOf(this.timeoutMs);
      toolBudget = tool.budget;
      return await action(inputPath, dir, tool.signal, (name) => {
        step = name;
      });
    } catch (error) {
      // The caller went away: no result is needed and nothing is logged.
      if (caller?.aborted) throw caller.reason ?? error;
      // A storage failure is not a property of the document. The route
      // answers it as an unexpected error.
      if (!(error instanceof PdfPreviewError) && step === "source") throw error;
      const failure = error instanceof PdfPreviewError ? error : new PdfPreviewError("failed", step);
      throw report(failure, copyTimedOut || (toolBudget?.aborted ?? false));
    } finally {
      try {
        // The runner settles only after the tool exits, so nothing still
        // writes in the directory.
        if (dir) await rm(dir, { recursive: true, force: true });
      } catch {
        this.options.logger?.warn({ step: "cleanup" }, "PDF page preview could not remove its temporary directory");
      } finally {
        this.slots.release(context.tenantId);
      }
    }
  }

  /** Streams the stored object to `target` and stops at the size limit. */
  private async copySource(storageKey: string, target: string, signal: AbortSignal): Promise<void> {
    const maxBytes = this.maxSourceBytes;
    const handle = await this.options.storage.openReadStream(storageKey, { signal });
    if (handle.fileSizeBytes > maxBytes) {
      const closable = handle.stream as { destroy?: () => void };
      closable.destroy?.();
      throw new PdfPreviewError("too_large", "source");
    }
    // The reported size can be wrong, so the copy counts the bytes too.
    let size = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > maxBytes) callback(new PdfPreviewError("too_large", "source"));
        else callback(null, chunk);
      }
    });
    await pipeline(handle.stream, limiter, createWriteStream(target, { mode: 0o600 }), { signal });
  }
}
