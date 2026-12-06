import type { FastifyReply } from "fastify";
import { z } from "zod";

import { apiError, type ApiError } from "../lib/http-errors.js";
import { PDF_PREVIEW_MAX_PAGES, PdfPreviewError } from "../services/artifacts/pdf-page-previewer.js";

// Shared by the two PDF page preview route groups: artifacts and project file
// versions.

/** A page number in a route parameter. Pages over the limit are not rendered. */
export const pdfPageNumberSchema = z.coerce.number().int().min(1).max(PDF_PREVIEW_MAX_PAGES);

export const PDF_PREVIEW_NOT_A_PDF_MESSAGE = "Page preview is only available for PDF files.";

/**
 * Sets the status for a failed preview call and returns the public payload,
 * with a fixed code and text. An error that is not a preview failure is thrown
 * again, so the caller's error handler answers it.
 */
export function pdfPreviewFailure(reply: FastifyReply, error: unknown, callerClosed: AbortSignal): ApiError {
  // The caller is gone, so nobody reads this answer. 499 ("client closed
  // request") keeps a cancelled page out of the server error counts.
  if (callerClosed.aborted) {
    reply.code(499);
    return apiError("pdf_preview_cancelled");
  }
  if (!(error instanceof PdfPreviewError)) throw error;
  if (error.reason === "busy") {
    reply.code(503);
    reply.header("retry-after", 2);
    return apiError("pdf_preview_busy", "The page preview is busy. Try again in a moment.");
  }
  reply.code(422);
  return error.reason === "too_large"
    ? apiError(
      "pdf_preview_too_large",
      "This PDF is too large for a page preview. Use the text preview or download the file."
    )
    : apiError(
      "pdf_preview_failed",
      "The pages of this PDF could not be shown. Use the text preview or download the file."
    );
}

/** Sends one rendered page. The image is content of the file: it is never cached. */
export function sendPdfPageImage(reply: FastifyReply, image: Buffer): FastifyReply {
  reply.header("cache-control", "private, no-store");
  reply.header("x-content-type-options", "nosniff");
  return reply.type("image/png").send(image);
}
