import { isOfficePreviewMimeType, type Artifact } from "@cogniplane/shared-types";

const PREVIEWABLE_MIME_TYPES = new Set([
  "text/plain",
  "text/csv",
  "text/html",
  "text/javascript",
  "text/markdown",
  "text/x-python",
  "text/x-typescript",
  "application/json",
  "application/x-sh",
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export function isPreviewableMimeType(mimeType: string): boolean {
  return PREVIEWABLE_MIME_TYPES.has(mimeType) || isOfficePreviewMimeType(mimeType);
}

export function canPreviewArtifact(artifact: Pick<Artifact, "mimeType" | "status">): boolean {
  if (artifact.status !== "ready") return false;
  return isPreviewableMimeType(artifact.mimeType);
}

/** The largest text file that the preview downloads, in bytes. Images, PDF
 *  and Office files do not use this limit. */
export const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

export const TEXT_PREVIEW_TOO_LARGE_MESSAGE =
  `This file is too large to preview. The preview limit is ${TEXT_PREVIEW_MAX_BYTES / (1024 * 1024)} MB. Download the file to see all of it.`;

/** The text preview refuses a file over the limit. It does not show the first
 *  part, because a cut JSON, HTML or CSV file can look complete. */
export class ArtifactPreviewTooLargeError extends Error {
  constructor() {
    super("Artifact content is larger than the text preview limit.");
    this.name = "ArtifactPreviewTooLargeError";
  }
}

/** True when the recorded size of a text artifact is over the preview limit.
 *  The download read also counts the bytes, because this size can be wrong. */
export function exceedsTextPreviewLimit(artifact: Pick<Artifact, "mimeType" | "fileSizeBytes">): boolean {
  if (isImageArtifact(artifact.mimeType) || isPdfArtifact(artifact.mimeType) || isOfficeArtifact(artifact.mimeType)) {
    return false;
  }
  return artifact.fileSizeBytes > TEXT_PREVIEW_MAX_BYTES;
}

/**
 * Reads the body of a response as UTF-8 text, up to `maxBytes`. When
 * Content-Length or the bytes read go over that limit, it cancels the download
 * and throws ArtifactPreviewTooLargeError. The chat preview and the project
 * file preview both read through it, so a file with a wrong recorded size is
 * not buffered past the limit.
 */
export async function readTextWithinLimit(response: Response, maxBytes: number): Promise<string> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw new ArtifactPreviewTooLargeError();
  }
  if (!response.body) return "";

  // Content-Length can be missing, wrong, or the compressed size, so the loop
  // counts the bytes that it reads.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytesRead += chunk.value.byteLength;
    if (bytesRead > maxBytes) {
      await reader.cancel();
      throw new ArtifactPreviewTooLargeError();
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
}

// Maps previewable MIME types to their Monaco/highlight.js language identifiers.
// text/plain is intentionally omitted — callers fall back to the "plaintext" default via the ?? operator.
const MIME_TO_LANGUAGE: Record<string, string> = {
  "text/x-python": "python",
  "text/x-typescript": "typescript",
  "text/javascript": "javascript",
  "text/html": "html",
  "text/csv": "csv",
  "text/markdown": "markdown",
  "application/json": "json",
  "application/x-sh": "bash",
};

export function getPreviewLanguage(mimeType: string): string {
  return MIME_TO_LANGUAGE[mimeType] ?? "plaintext";
}

export function isImageArtifact(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

export function isPdfArtifact(mimeType: string): boolean {
  return mimeType === "application/pdf";
}

/** True for a DOCX or XLSX file: the backend extracts its preview. */
export function isOfficeArtifact(mimeType: string): boolean {
  return isOfficePreviewMimeType(mimeType);
}

/** True for a file that the preview shows as a table. */
export function isCsvArtifact(mimeType: string): boolean {
  return mimeType === "text/csv";
}
