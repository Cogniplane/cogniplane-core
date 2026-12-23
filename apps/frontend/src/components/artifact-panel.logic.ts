import type { Artifact } from "@cogniplane/shared-types";
import { findArtifactOrigin, type ArtifactOriginTone } from "../lib/artifact-origins";

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatArtifactStatus(status: Artifact["status"]): string {
  switch (status) {
    case "ready": return "Ready";
    case "failed": return "Failed";
    case "deleted": return "Deleted";
  }
}

export function getArtifactOrigin(artifact: Artifact): { label: string; tone: ArtifactOriginTone } {
  // An origin that an overlay registered keeps its tone for every artifact
  // from it. The tool label still wins, so the user sees who added the file.
  const origin = findArtifactOrigin(artifact.detail?.source);
  const tone = origin?.tone ?? "neutral";
  if (artifact.createdByType === "tool") return { label: "Added by assistant", tone };
  if (origin) return { label: origin.label, tone };
  if (artifact.artifactType === "generated") return { label: "Generated", tone };
  if (artifact.artifactType === "derived") return { label: "Derived", tone };
  return { label: "Uploaded", tone };
}
