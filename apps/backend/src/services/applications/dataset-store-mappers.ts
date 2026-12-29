import type {
  DatasetAccessGrantRecord,
  DatasetColumn,
  DatasetProxyMcpSourceConfig,
  DatasetQualityTier,
  DatasetRecord,
  DatasetSensitivity,
  DatasetSnapshotRecord,
  DatasetSourceKind,
  DatasetSyncRunRecord,
  DatasetSyncStatus
} from "@cogniplane/shared-types";

import { isoTimestamp } from "../../lib/db-mappers.js";

export function mapQualityTier(value: unknown): DatasetQualityTier {
  if (value === "bronze" || value === "silver" || value === "gold") return value;
  return "unclassified";
}

export function mapSourceKind(value: unknown): DatasetSourceKind {
  return value === "proxy_mcp" ? "proxy_mcp" : "csv_upload";
}

export function mapSensitivity(value: unknown): DatasetSensitivity {
  return value === "restricted" ? "restricted" : "standard";
}

export function mapSyncStatus(value: unknown): DatasetSyncStatus {
  if (value === "running" || value === "succeeded" || value === "failed" || value === "revoked") {
    return value;
  }
  return "idle";
}

export function mapSourceConfig(value: unknown): DatasetProxyMcpSourceConfig | null {
  if (!value || typeof value !== "object") return null;
  return value as DatasetProxyMcpSourceConfig;
}

export function mapSnapshot(row: Record<string, unknown>): DatasetSnapshotRecord {
  return {
    snapshotId: String(row.snapshot_id),
    tenantId: String(row.tenant_id),
    datasetId: String(row.dataset_id),
    version: Number(row.version),
    storageBackend: row.storage_backend === "bucket" ? "bucket" : "local",
    storageKey: String(row.storage_key),
    sourceFormat: row.source_format === "parquet" ? "parquet" : "csv",
    qualityTier: mapQualityTier(row.quality_tier),
    syncRunId: row.sync_run_id ? String(row.sync_run_id) : null,
    checksumSha256: String(row.checksum_sha256),
    rowCount: Number(row.row_count),
    fileSizeBytes: Number(row.file_size_bytes),
    schema: Array.isArray(row.schema_json) ? (row.schema_json as DatasetColumn[]) : [],
    sourceSnapshotAt: isoTimestamp(row.source_snapshot_at),
    uploadedByUserId: row.uploaded_by_user_id ? String(row.uploaded_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at),
    storageReleasedAt: row.storage_released_at ? isoTimestamp(row.storage_released_at) : null
  };
}

export function mapDataset(row: Record<string, unknown>): DatasetRecord {
  return {
    datasetId: String(row.dataset_id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    sourceKind: mapSourceKind(row.source_kind),
    sensitivity: mapSensitivity(row.sensitivity),
    sourceConfig: mapSourceConfig(row.source_config_json),
    syncEnabled: Boolean(row.sync_enabled),
    syncIntervalSeconds:
      row.sync_interval_seconds === null || row.sync_interval_seconds === undefined
        ? null
        : Number(row.sync_interval_seconds),
    nextSyncAt: row.next_sync_at ? isoTimestamp(row.next_sync_at) : null,
    lastCursor: row.last_cursor ? String(row.last_cursor) : null,
    lastSyncedAt: row.last_synced_at ? isoTimestamp(row.last_synced_at) : null,
    lastSyncStatus: mapSyncStatus(row.last_sync_status),
    lastSyncError: row.last_sync_error ? String(row.last_sync_error) : null,
    syncConsecutiveFailures: Number(row.sync_consecutive_failures ?? 0),
    verifiedSnapshotId: row.verified_snapshot_id ? String(row.verified_snapshot_id) : null,
    sourceVerifiedAt: row.source_verified_at ? isoTimestamp(row.source_verified_at) : null,
    maxFreshnessSeconds: row.max_freshness_seconds === null ? null : Number(row.max_freshness_seconds),
    createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at),
    latestSnapshot: row.snapshot_id
      ? {
          snapshotId: String(row.snapshot_id),
          version: Number(row.s_version),
          sourceFormat: row.source_format === "parquet" ? "parquet" : "csv",
          qualityTier: mapQualityTier(row.s_quality_tier),
          rowCount: Number(row.row_count),
          fileSizeBytes: Number(row.file_size_bytes),
          checksumSha256: String(row.checksum_sha256),
          schema: Array.isArray(row.schema_json) ? (row.schema_json as DatasetColumn[]) : [],
          sourceSnapshotAt: isoTimestamp(row.source_snapshot_at),
          createdAt: isoTimestamp(row.s_created_at)
        }
      : null
  };
}

export function mapGrant(row: Record<string, unknown>): DatasetAccessGrantRecord {
  return {
    tenantId: String(row.tenant_id),
    datasetId: String(row.dataset_id),
    userId: String(row.user_id),
    role: row.role === "data_owner" ? "data_owner" : "reader",
    allowPresets: row.allow_presets === true,
    canUpload: row.can_upload === true,
    canBuild: row.can_build === true,
    canSubmit: row.can_submit === true,
    canReview: row.can_review === true,
    grantedByUserId: row.granted_by_user_id ? String(row.granted_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

export function mapSyncRun(row: Record<string, unknown>): DatasetSyncRunRecord {
  return {
    syncRunId: String(row.sync_run_id),
    tenantId: String(row.tenant_id),
    datasetId: String(row.dataset_id),
    sourceKind: "proxy_mcp",
    status:
      row.status === "succeeded" || row.status === "failed" || row.status === "revoked"
        ? row.status
        : "running",
    fencingToken: row.fencing_token === undefined || row.fencing_token === null ? undefined : Number(row.fencing_token),
    leaseExpiresAt: row.lease_expires_at ? isoTimestamp(row.lease_expires_at) : null,
    cursorBefore: row.cursor_before ? String(row.cursor_before) : null,
    cursorAfter: row.cursor_after ? String(row.cursor_after) : null,
    rowsUpserted: Number(row.rows_upserted ?? 0),
    rowsDeleted: Number(row.rows_deleted ?? 0),
    snapshotId: row.snapshot_id ? String(row.snapshot_id) : null,
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: isoTimestamp(row.started_at),
    finishedAt: row.finished_at ? isoTimestamp(row.finished_at) : null
  };
}
