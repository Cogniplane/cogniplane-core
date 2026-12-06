import type { Artifact } from "@cogniplane/shared-types";

import {
  createArtifactDownload,
  fetchArtifactContent,
  fetchArtifactOfficePreview,
  fetchArtifactPdfPreviewInfo,
  fetchArtifactPdfPreviewPage,
  fetchArtifactPreviewText
} from "./artifact-api";
import {
  ArtifactPreviewTooLargeError,
  exceedsTextPreviewLimit,
  isImageArtifact,
  isOfficeArtifact,
  isPdfArtifact,
  TEXT_PREVIEW_MAX_BYTES
} from "./artifact-preview";
import type { OfficePreviewSource } from "./office-preview";
import type { PdfPageSource } from "./pdf-page-preview";

export function artifactApiBase(): string {
  return process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";
}

/**
 * The 3-way preview decision, extracted as a pure async function so it can be
 * unit-tested without a React renderer (the frontend test env is `node`, no
 * jsdom). Returns the resolved preview payload; the calling hook owns the
 * state writes and the request-race guard around this call.
 *
 * - image  → mint a signed download URL, render via <img>  → { kind: "image", imageUrl }
 * - pdf    → a source for the page viewer, no request yet    → { kind: "pdf", source }
 *            The viewer asks for the page count, one page image at a time,
 *            and the server-extracted text as the fallback.
 * - office → a source for the Office viewer, no request yet  → { kind: "office", source }
 *            The viewer asks for the text and tables that the server extracts.
 * - other  → mint a signed URL, fetch the raw text body     → { kind: "text", text }
 *            Over TEXT_PREVIEW_MAX_BYTES it throws ArtifactPreviewTooLargeError
 *            and does not show part of the file.
 *
 * Keeps the branch logic of the preview flow. The deps are injectable, so tests
 * do not hit the network.
 */
export type ArtifactPreviewResult =
  | { kind: "image"; imageUrl: string }
  | { kind: "pdf"; source: PdfPageSource }
  | { kind: "office"; source: OfficePreviewSource }
  | { kind: "text"; text: string };

export type ArtifactPreviewLoaderDeps = {
  createDownload: typeof createArtifactDownload;
  fetchPreviewText: typeof fetchArtifactPreviewText;
  fetchPdfInfo: typeof fetchArtifactPdfPreviewInfo;
  fetchPdfPage: typeof fetchArtifactPdfPreviewPage;
  fetchOffice: typeof fetchArtifactOfficePreview;
  fetchContent: typeof fetchArtifactContent;
  apiBase: () => string;
};

const defaultDeps: ArtifactPreviewLoaderDeps = {
  createDownload: createArtifactDownload,
  fetchPreviewText: fetchArtifactPreviewText,
  fetchPdfInfo: fetchArtifactPdfPreviewInfo,
  fetchPdfPage: fetchArtifactPdfPreviewPage,
  fetchOffice: fetchArtifactOfficePreview,
  fetchContent: fetchArtifactContent,
  apiBase: artifactApiBase
};

export async function loadArtifactPreview(
  artifact: Pick<Artifact, "artifactId" | "mimeType" | "fileSizeBytes">,
  deps: ArtifactPreviewLoaderDeps = defaultDeps
): Promise<ArtifactPreviewResult> {
  const { artifactId, mimeType } = artifact;

  if (isImageArtifact(mimeType)) {
    const handle = await deps.createDownload(artifactId);
    return { kind: "image", imageUrl: `${deps.apiBase()}${handle.url}` };
  }

  if (isPdfArtifact(mimeType)) {
    return {
      kind: "pdf",
      source: {
        key: `artifact:${artifactId}`,
        loadInfo: (signal) => deps.fetchPdfInfo(artifactId, signal),
        loadPage: (pageNumber, signal) => deps.fetchPdfPage(artifactId, pageNumber, signal),
        loadText: (signal) => deps.fetchPreviewText(artifactId, signal)
      }
    };
  }

  if (isOfficeArtifact(mimeType)) {
    return {
      kind: "office",
      source: { key: `artifact:${artifactId}`, load: (signal) => deps.fetchOffice(artifactId, signal) }
    };
  }

  // A preview download spends a single-use token and writes an
  // artifact_downloaded audit event, so check the recorded size first.
  // fetchContent counts the bytes too, because the recorded size can be wrong.
  if (exceedsTextPreviewLimit(artifact)) throw new ArtifactPreviewTooLargeError();
  const handle = await deps.createDownload(artifactId);
  const text = await deps.fetchContent(`${deps.apiBase()}${handle.url}`, TEXT_PREVIEW_MAX_BYTES);
  return { kind: "text", text };
}
