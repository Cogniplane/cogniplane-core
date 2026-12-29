"use client";

import { useEffect, useMemo, useState } from "react";
import type { ProjectFile, ProjectFileVersion } from "@cogniplane/shared-types";

import {
  ArtifactPreviewTooLargeError,
  exceedsTextPreviewLimit,
  isImageArtifact,
  isOfficeArtifact,
  isPdfArtifact,
  TEXT_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_TOO_LARGE_MESSAGE
} from "@/lib/artifact-preview";
import * as api from "@/lib/project-file-api";
import { ArtifactPreviewModal } from "./artifact-preview-modal";

/** The preview of one version of a project file, in the shared preview modal. */
export function VersionPreview({
  projectId,
  file,
  version,
  onClose,
  onDownload,
  downloadError,
}: {
  projectId: string;
  file: ProjectFile;
  version: ProjectFileVersion;
  onClose: () => void;
  onDownload: () => void;
  downloadError?: string | null;
}) {
  const [result, setResult] = useState<{
    content: string | null;
    imageUrl: string | null;
    error: string | null;
  }>({ content: null, imageUrl: null, error: null });
  const isPdf = isPdfArtifact(version.mimeType);
  const isOffice = isOfficeArtifact(version.mimeType);
  const pdf = useMemo(
    () => (isPdf ? api.projectVersionPdfPageSource(projectId, file.fileId, version.versionId) : null),
    [isPdf, projectId, file.fileId, version.versionId],
  );
  const office = useMemo(
    () => (isOffice ? api.projectVersionOfficePreviewSource(projectId, file.fileId, version.versionId) : null),
    [isOffice, projectId, file.fileId, version.versionId],
  );
  const tooLarge = exceedsTextPreviewLimit(version);
  useEffect(() => {
    if (isPdf || isOffice || tooLarge) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    const load = (): Promise<Blob | string> =>
      isImageArtifact(version.mimeType)
        ? api.getProjectVersionBlob(projectId, file.fileId, version.versionId)
        : api.getProjectVersionText(
            projectId,
            file.fileId,
            version.versionId,
            TEXT_PREVIEW_MAX_BYTES,
            controller.signal,
          );
    void load()
      .then((content) => {
        if (controller.signal.aborted) return;
        if (typeof content === "string")
          setResult({ content, imageUrl: null, error: null });
        else {
          objectUrl = URL.createObjectURL(content);
          setResult({ content: null, imageUrl: objectUrl, error: null });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setResult({
          content: null,
          imageUrl: null,
          error:
            error instanceof ArtifactPreviewTooLargeError
              ? TEXT_PREVIEW_TOO_LARGE_MESSAGE
              : error instanceof Error
                ? error.message
                : "Preview failed.",
        });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [isPdf, isOffice, tooLarge, projectId, file.fileId, version.versionId, version.mimeType]);
  return (
    <ArtifactPreviewModal
      artifactName={`${file.name} · Version ${version.versionNumber}`}
      mimeType={version.mimeType}
      {...result}
      error={tooLarge ? TEXT_PREVIEW_TOO_LARGE_MESSAGE : result.error}
      pdf={pdf}
      office={office}
      onDownload={onDownload}
      downloadError={downloadError}
      onClose={onClose}
    />
  );
}
