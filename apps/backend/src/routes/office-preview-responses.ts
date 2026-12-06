import type { FastifyReply } from "fastify";

import { apiError, type ApiError } from "../lib/http-errors.js";
import { OfficePreviewError } from "../services/artifacts/office-previewer.js";

// Shared by the two Office preview routes: artifacts and project file versions.

export const OFFICE_PREVIEW_UNSUPPORTED_MESSAGE =
  "Preview is available for DOCX and XLSX files only. Download the file to open it.";

/**
 * Sets the status for a failed preview call and returns the public payload,
 * with a fixed code and text. An error that is not a preview failure is thrown
 * again, so the caller's error handler answers it.
 */
export function officePreviewFailure(reply: FastifyReply, error: unknown, callerClosed: AbortSignal): ApiError {
  // The caller is gone, so nobody reads this answer.
  if (callerClosed.aborted) {
    reply.code(499);
    return apiError("office_preview_cancelled");
  }
  if (!(error instanceof OfficePreviewError)) throw error;
  if (error.reason === "busy") {
    reply.code(503);
    reply.header("retry-after", 2);
    return apiError("office_preview_busy", "The preview is busy. Try again in a moment.");
  }
  reply.code(422);
  return error.reason === "too_large"
    ? apiError("office_preview_too_large", "This file is too large to preview. Download it to open it.")
    : apiError("office_preview_failed", "This file could not be previewed. Download it to open it.");
}
