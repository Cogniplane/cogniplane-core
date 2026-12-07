import { isArtifactPiiEligible, type AdminArtifactRow } from "@cogniplane/shared-types";

import type { AdminArtifactIndexRecord, ArtifactRecord } from "./artifact-store.js";

/**
 * The public response for an artifact.
 *
 * It names each field, so a field added to the stored record does not reach
 * clients until it is added here. The fields are those that the routes sent
 * when they returned the record itself, the row `id` included. Change a
 * public field here, not in the record.
 */
export type ArtifactResponse = Pick<
  ArtifactRecord,
  | "id"
  | "artifactId"
  | "sessionId"
  | "userId"
  | "artifactType"
  | "sourceArtifactId"
  | "artifactName"
  | "tags"
  | "description"
  | "mimeType"
  | "storageBackend"
  | "storageKey"
  | "fileSizeBytes"
  | "checksumSha256"
  | "status"
  | "createdByType"
  | "createdByRef"
  | "detail"
  | "createdAt"
  | "updatedAt"
>;

export function toArtifactResponse(artifact: ArtifactRecord): ArtifactResponse {
  return {
    id: artifact.id,
    artifactId: artifact.artifactId,
    sessionId: artifact.sessionId,
    userId: artifact.userId,
    artifactType: artifact.artifactType,
    sourceArtifactId: artifact.sourceArtifactId,
    artifactName: artifact.artifactName,
    tags: artifact.tags,
    description: artifact.description,
    mimeType: artifact.mimeType,
    storageBackend: artifact.storageBackend,
    storageKey: artifact.storageKey,
    fileSizeBytes: artifact.fileSizeBytes,
    checksumSha256: artifact.checksumSha256,
    status: artifact.status,
    createdByType: artifact.createdByType,
    createdByRef: artifact.createdByRef,
    detail: artifact.detail,
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt
  };
}

/**
 * The public row of the admin index. It names each field and has no storage
 * fields. The index lists no deleted file and no derived record, so `status`
 * and `artifactType` fit the row's contract; the route serializes with the
 * schema, which refuses any other value.
 */
export function toAdminArtifactRow(record: AdminArtifactIndexRecord): Omit<AdminArtifactRow, "artifactType" | "status"> &
  Pick<ArtifactRecord, "artifactType" | "status"> {
  const { artifact } = record;
  return {
    artifactId: artifact.artifactId,
    sessionId: artifact.sessionId,
    sessionName: record.sessionName,
    projectId: record.projectId,
    projectName: record.projectName,
    userId: artifact.userId,
    userEmail: record.userEmail,
    artifactType: artifact.artifactType,
    artifactName: artifact.artifactName,
    tags: artifact.tags,
    description: artifact.description,
    mimeType: artifact.mimeType,
    fileSizeBytes: artifact.fileSizeBytes,
    status: artifact.status,
    pii: artifact.detail.pii ?? null,
    canDownload: isArtifactPiiEligible(artifact),
    createdAt: artifact.createdAt,
    updatedAt: artifact.updatedAt
  };
}
