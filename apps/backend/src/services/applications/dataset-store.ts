import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type {
  DatasetAccessGrantRecord,
  DatasetColumn,
  DatasetDetailResponse,
  DatasetPiiSummary,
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
import { type Pool, withTenantScope } from "../../lib/db.js";
import type { PoolClient } from "pg";
import { uuidv7 } from "../../lib/uuid.js";
import type { ArtifactStorage } from "../artifacts/artifact-storage.js";
import { AuditEventStore } from "../audit-event-store.js";
import { enqueueApplicationStorageGc } from "../storage/storage-gc.js";
import { recordDatasetRefreshEventsInTx } from "./application-events.js";
import {
  StoredFileCommitUnknownError,
  withStoredFileTransaction
} from "../storage/stored-file-transaction.js";

export class CsvValidationError extends Error {
  readonly code = "invalid_csv_dataset" as const;
}

export class DatasetNotFoundError extends Error {
  readonly code = "dataset_not_found" as const;
}

export class DatasetAccessDeniedError extends Error {
  readonly code = "restricted_dataset_access_denied" as const;
  readonly statusCode = 403 as const;
}

export class DatasetValidationError extends Error {
  readonly code = "invalid_dataset_configuration" as const;
  readonly statusCode = 400 as const;
}

/** Parses RFC-4180 CSV text into header + data rows without external deps. */
export function parseCsvRecords(
  csvText: string,
  options?: { allowEmpty?: boolean }
): { headers: string[]; rows: string[][] } {
  const input = csvText.replace(/^\uFEFF/, "");
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (input[i + 1] === "\n") i += 1;
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      records.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (inQuotes) {
    throw new CsvValidationError("Unterminated quoted field in CSV.");
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }
  const nonEmpty = records.filter((r) => !(r.length === 1 && r[0] === ""));
  if (nonEmpty.length === 0) {
    throw new CsvValidationError("CSV file is empty.");
  }
  const headers = nonEmpty[0]!.map((h) => h.trim());
  if (headers.length === 0 || headers.some((h) => !h)) {
    throw new CsvValidationError("CSV header row contains an empty column name.");
  }
  if (new Set(headers).size !== headers.length) {
    throw new CsvValidationError("CSV header row contains duplicate column names.");
  }
  const dataRows = nonEmpty.slice(1);
  if (dataRows.length === 0 && !options?.allowEmpty) {
    throw new CsvValidationError("CSV dataset must contain at least one data row.");
  }
  for (let i = 0; i < dataRows.length; i += 1) {
    if (dataRows[i]!.length !== headers.length) {
      throw new CsvValidationError(`CSV row ${i + 2} has ${dataRows[i]!.length} columns, expected ${headers.length}.`);
    }
  }
  return { headers, rows: dataRows };
}

function inferColumnType(values: string[]): DatasetColumn["type"] {
  const nonBlank = values.map((v) => v.trim()).filter((v) => v.length > 0);
  if (nonBlank.length === 0) return "text";
  if (nonBlank.every((v) => /^(true|false)$/i.test(v))) return "boolean";
  // Preserve leading-zero numeric identifiers like "001" as text rather than integers (M2).
  if (nonBlank.some((v) => /^-?0\d+$/.test(v))) return "text";
  if (nonBlank.every((v) => /^-?\d+$/.test(v))) return "integer";
  if (nonBlank.every((v) => /^-?\d+(\.\d+)?$/.test(v))) return "number";
  if (nonBlank.every((v) => /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v) && !Number.isNaN(Date.parse(v)))) {
    return "timestamp";
  }
  return "text";
}

export function validateInputCsvContent(
  csvBuffer: Buffer,
  contract: {
    requiredNonNullColumns?: string[];
    columnTypes?: Record<string, DatasetColumn["type"]>;
    allowEmpty?: boolean;
  }
): void {
  const { headers, rows } = parseCsvRecords(csvBuffer.toString("utf8"), { allowEmpty: contract.allowEmpty });
  const headerIdx = new Map(headers.map((h, i) => [h, i]));
  const nonNullCols = contract.requiredNonNullColumns ?? [];
  for (const col of nonNullCols) {
    const idx = headerIdx.get(col);
    if (idx === undefined) {
      throw new CsvValidationError(`Required non-null column "${col}" is missing.`);
    }
    for (let r = 0; r < rows.length; r += 1) {
      const val = (rows[r]![idx] ?? "").trim();
      if (val.length === 0) {
        throw new CsvValidationError(`Row ${r + 2} has blank required value for column "${col}".`);
      }
    }
  }
  const colTypes = contract.columnTypes ?? {};
  for (const [col, expectedType] of Object.entries(colTypes)) {
    const idx = headerIdx.get(col);
    if (idx === undefined) continue;
    for (let r = 0; r < rows.length; r += 1) {
      const val = (rows[r]![idx] ?? "").trim();
      if (!val) continue;
      if (expectedType === "integer" && !/^-?\d+$/.test(val)) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid integer.`);
      }
      if (expectedType === "number" && !/^-?\d+(\.\d+)?$/.test(val)) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid number.`);
      }
      if (expectedType === "boolean" && !/^(true|false)$/i.test(val)) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid boolean.`);
      }
      if (
        expectedType === "timestamp" &&
        (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(val) || Number.isNaN(Date.parse(val)))
      ) {
        throw new CsvValidationError(`Row ${r + 2} column "${col}" is not a valid timestamp.`);
      }
    }
  }
}

export function inspectCsvBuffer(
  buffer: Buffer,
  options?: { allowEmpty?: boolean }
): {
  schema: DatasetColumn[];
  rowCount: number;
} {
  const { headers, rows } = parseCsvRecords(buffer.toString("utf8"), options);
  const schema: DatasetColumn[] = headers.map((name, idx) => ({
    name,
    type: rows.length > 0 ? inferColumnType(rows.map((r) => r[idx] ?? "")) : "text"
  }));
  return { schema, rowCount: rows.length };
}

function mapQualityTier(value: unknown): DatasetQualityTier {
  if (value === "bronze" || value === "silver" || value === "gold") return value;
  return "unclassified";
}

function mapSourceKind(value: unknown): DatasetSourceKind {
  return value === "proxy_mcp" ? "proxy_mcp" : "csv_upload";
}

function mapSensitivity(value: unknown): DatasetSensitivity {
  return value === "restricted" ? "restricted" : "standard";
}

function mapSyncStatus(value: unknown): DatasetSyncStatus {
  if (value === "running" || value === "succeeded" || value === "failed" || value === "revoked") {
    return value;
  }
  return "idle";
}

function mapPiiSummary(value: unknown): DatasetPiiSummary | null {
  if (!value || typeof value !== "object") return null;
  return value as DatasetPiiSummary;
}

function mapSourceConfig(value: unknown): DatasetProxyMcpSourceConfig | null {
  if (!value || typeof value !== "object") return null;
  return value as DatasetProxyMcpSourceConfig;
}

function mapSnapshot(row: Record<string, unknown>): DatasetSnapshotRecord {
  return {
    snapshotId: String(row.snapshot_id),
    tenantId: String(row.tenant_id),
    datasetId: String(row.dataset_id),
    version: Number(row.version),
    storageBackend: row.storage_backend === "bucket" ? "bucket" : "local",
    storageKey: String(row.storage_key),
    sourceFormat: row.source_format === "parquet" ? "parquet" : "csv",
    qualityTier: mapQualityTier(row.quality_tier),
    piiSummary: mapPiiSummary(row.pii_summary_json),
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

function mapDataset(row: Record<string, unknown>): DatasetRecord {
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
          piiSummary: mapPiiSummary(row.s_pii_summary_json),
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

function mapGrant(row: Record<string, unknown>): DatasetAccessGrantRecord {
  return {
    tenantId: String(row.tenant_id),
    datasetId: String(row.dataset_id),
    userId: String(row.user_id),
    role: row.role === "data_owner" ? "data_owner" : "reader",
    grantedByUserId: row.granted_by_user_id ? String(row.granted_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at),
    updatedAt: isoTimestamp(row.updated_at)
  };
}

function mapSyncRun(row: Record<string, unknown>): DatasetSyncRunRecord {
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
    piiSummary: mapPiiSummary(row.pii_summary_json),
    errorCode: row.error_code ? String(row.error_code) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    startedAt: isoTimestamp(row.started_at),
    finishedAt: row.finished_at ? isoTimestamp(row.finished_at) : null
  };
}

export type DatasetViewer = {
  userId: string;
  role: string;
};

/** SQL: the member `m` can read every restricted dataset among `datasetIds` (a text[] parameter). */
export function readsAllDatasets(member: string, datasetIds: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM datasets d
    WHERE d.tenant_id = ${member}.tenant_id AND d.dataset_id = ANY(${datasetIds}::text[]) AND d.sensitivity = 'restricted'
      AND NOT EXISTS (
        SELECT 1 FROM dataset_access_grants g
        WHERE g.tenant_id = d.tenant_id AND g.dataset_id = d.dataset_id AND g.user_id = ${member}.user_id
      )
  )`;
}

/**
 * In-transaction check verifying that `viewer` can read/use every referenced
 * dataset (`dataset_access_grants` joined to live `tenant_memberships` for any
 * `restricted` dataset, even for tenant owners/admins) and writing an
 * `application.restricted_dataset_accessed` audit event.
 */
export async function assertReadableDatasetsInTx(
  client: PoolClient,
  tenantId: string,
  datasetIds: readonly string[],
  viewer: DatasetViewer | undefined,
  auditContext?: { action: string; applicationId?: string; releaseId?: string; runId?: string }
): Promise<void> {
  const uniqueIds = [...new Set(datasetIds.filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const dsRes = await client.query<{ dataset_id: string; sensitivity: string }>(
    `SELECT dataset_id, sensitivity
     FROM datasets
     WHERE tenant_id = $1 AND dataset_id = ANY($2::text[])`,
    [tenantId, uniqueIds]
  );
  const restrictedIds = dsRes.rows
    .filter((row) => row.sensitivity === "restricted")
    .map((row) => row.dataset_id);
  if (restrictedIds.length === 0) return;
  if (!viewer) {
    throw new DatasetAccessDeniedError("Restricted dataset access requires an authenticated dataset grant.");
  }

  const grantRes = await client.query<{ dataset_id: string }>(
    `SELECT g.dataset_id
     FROM dataset_access_grants g
     JOIN tenant_memberships tm
       ON tm.tenant_id = g.tenant_id AND tm.user_id = g.user_id
     WHERE g.tenant_id = $1
       AND g.user_id = $2
       AND g.dataset_id = ANY($3::text[])
     FOR SHARE OF g`,
    [tenantId, viewer.userId, restrictedIds]
  );
  if (grantRes.rowCount !== restrictedIds.length) {
    throw new DatasetAccessDeniedError("This needs access to a restricted dataset. A data owner of the dataset can give you access.");
  }

  await AuditEventStore.createInTransaction(client, {
    tenantId,
    sessionId: null,
    userId: viewer.userId,
    type: "application.restricted_dataset_accessed",
    payload: {
      datasetIds: restrictedIds,
      action: auditContext?.action ?? "read",
      ...(auditContext?.applicationId ? { applicationId: auditContext.applicationId } : {}),
      ...(auditContext?.releaseId ? { releaseId: auditContext.releaseId } : {}),
      ...(auditContext?.runId ? { runId: auditContext.runId } : {})
    }
  });
}

export class DatasetStore {
  constructor(
    private readonly db: Pool,
    private readonly storage: Pick<ArtifactStorage, "put" | "openReadStream" | "delete">
  ) {}

  async listDatasets(tenantId: string, viewer?: DatasetViewer): Promise<DatasetRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const dsRes = await client.query<Record<string, unknown>>(
        `SELECT d.*,
                s.snapshot_id, s.version AS s_version, s.source_format,
                s.quality_tier AS s_quality_tier, s.pii_summary_json AS s_pii_summary_json,
                s.row_count, s.file_size_bytes, s.checksum_sha256, s.schema_json,
                s.source_snapshot_at, s.created_at AS s_created_at
         FROM datasets d
         LEFT JOIN LATERAL (
           SELECT *
           FROM dataset_snapshots ds
           WHERE ds.tenant_id = d.tenant_id AND ds.dataset_id = d.dataset_id
           ORDER BY ds.version DESC
           LIMIT 1
         ) s ON true
         WHERE d.tenant_id = $1
           AND (
             d.sensitivity <> 'restricted'
             OR $2::text IS NULL
             OR EXISTS (
               SELECT 1
               FROM dataset_access_grants g
               JOIN tenant_memberships tm
                 ON tm.tenant_id = g.tenant_id AND tm.user_id = g.user_id
               WHERE g.tenant_id = d.tenant_id
                 AND g.dataset_id = d.dataset_id
                 AND g.user_id = $2
             )
           )
         ORDER BY d.created_at DESC`,
        [tenantId, viewer?.userId ?? null]
      );
      const records = dsRes.rows.map(mapDataset);
      if (viewer) {
        const restrictedIds = records.filter((d) => d.sensitivity === "restricted").map((d) => d.datasetId);
        if (restrictedIds.length > 0) {
          await AuditEventStore.createInTransaction(client, {
            tenantId,
            sessionId: null,
            userId: viewer.userId,
            type: "application.restricted_dataset_accessed",
            payload: {
              datasetIds: restrictedIds,
              action: "dataset_list"
            }
          });
        }
      }
      return records;
    });
  }

  async getDataset(tenantId: string, datasetId: string): Promise<DatasetRecord | null> {
    const all = await this.listDatasets(tenantId);
    return all.find((d) => d.datasetId === datasetId) ?? null;
  }

  /**
   * Verifies that `viewer` can access every dataset in `datasetIds`.
   * For `standard` datasets, tenant membership (`D-7` / `D17`) suffices; for
   * `restricted` datasets, an explicit `dataset_access_grants` row joined to
   * live `tenant_memberships` is required even for tenant owners/admins (fact 22),
   * and every authorized restricted read is recorded in `audit_events`.
   */
  async assertReadableDatasets(
    tenantId: string,
    datasetIds: readonly string[],
    viewer?: DatasetViewer,
    auditContext?: { action: string; applicationId?: string; releaseId?: string; runId?: string }
  ): Promise<void> {
    const uniqueIds = [...new Set(datasetIds.filter(Boolean))];
    if (uniqueIds.length === 0) return;

    await withTenantScope(this.db, tenantId, async (client) => {
      await assertReadableDatasetsInTx(client, tenantId, uniqueIds, viewer, auditContext);
    });
  }

  private async lockAndCheckSyncLease(
    client: PoolClient,
    tenantId: string,
    datasetId: string,
    syncRunId: string,
    fencingToken: number
  ): Promise<{ active: boolean; existingStatus: string | null }> {
    const locked = await client.query<{ status: string; fencing_token: string | number }>(
      `SELECT status, fencing_token
       FROM dataset_sync_runs
       WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3
       FOR UPDATE`,
      [tenantId, datasetId, syncRunId]
    );
    if (locked.rowCount !== 1) {
      return { active: false, existingStatus: null };
    }
    const row = locked.rows[0]!;
    const existingStatus = String(row.status);
    if (existingStatus !== "running" || Number(row.fencing_token) !== fencingToken) {
      return { active: false, existingStatus };
    }
    // Check lease expiry only AFTER holding the row lock so lock wait time is accounted for (H4/H6).
    const validity = await client.query<{ lease_valid: boolean }>(
      `SELECT (lease_expires_at IS NULL OR lease_expires_at > clock_timestamp()) AS lease_valid
       FROM dataset_sync_runs
       WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3`,
      [tenantId, datasetId, syncRunId]
    );
    return { active: Boolean(validity.rows[0]?.lease_valid), existingStatus };
  }

  async createDataset(
    tenantId: string,
    input: {
      name: string;
      description?: string;
      sourceKind?: DatasetSourceKind;
      sensitivity?: DatasetSensitivity;
      sourceConfig?: DatasetProxyMcpSourceConfig | null;
      syncEnabled?: boolean;
      maxFreshnessSeconds?: number | null;
    },
    actorUserId: string,
    options?: { alsoInTransaction?: (client: PoolClient, datasetId: string) => Promise<void> }
  ): Promise<DatasetRecord> {
    const datasetId = uuidv7();
    const sourceKind = input.sourceKind ?? "csv_upload";
    const sensitivity = input.sensitivity ?? "standard";
    const sourceConfig = sourceKind === "proxy_mcp" ? (input.sourceConfig ?? null) : null;
    if (sourceKind === "proxy_mcp" && !sourceConfig) {
      throw new DatasetValidationError("proxy_mcp datasets require sourceConfig.");
    }
    if (sourceKind === "csv_upload" && input.sourceConfig) {
      throw new DatasetValidationError("csv_upload datasets do not accept sourceConfig.");
    }
    const syncEnabled = sourceKind === "proxy_mcp" ? Boolean(input.syncEnabled) : false;
    const syncIntervalSeconds = sourceConfig ? sourceConfig.syncIntervalSeconds : null;

    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO datasets (
           tenant_id, dataset_id, name, description, source_kind, sensitivity,
           source_config_json, sync_enabled, sync_interval_seconds, next_sync_at,
           max_freshness_seconds, created_by_user_id
         )
         VALUES (
           $1, $2, $3, $4, $5, $6,
           $7::jsonb, $8, $9, CASE WHEN $8 THEN now() ELSE NULL END,
           $10, $11
         )
         RETURNING *`,
        [
          tenantId,
          datasetId,
          input.name,
          input.description ?? "",
          sourceKind,
          sensitivity,
          sourceConfig ? JSON.stringify(sourceConfig) : null,
          syncEnabled,
          syncIntervalSeconds,
          input.maxFreshnessSeconds ?? null,
          actorUserId
        ]
      );
      const row = res.rows[0]!;
      if (sensitivity === "restricted" && actorUserId) {
        const grantSeed = await client.query(
          `INSERT INTO dataset_access_grants (tenant_id, dataset_id, user_id, role, granted_by_user_id)
           SELECT $1, $2, $3, 'data_owner', $3
           FROM tenant_memberships
           WHERE tenant_id = $1 AND user_id = $3
           ON CONFLICT (tenant_id, dataset_id, user_id) DO NOTHING`,
          [tenantId, datasetId, actorUserId]
        );
        if ((grantSeed.rowCount ?? 0) === 0) {
          throw new DatasetValidationError(
            "Actor must have an active tenant membership to create a restricted dataset."
          );
        }
      }
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.dataset_created",
        payload: { datasetId, name: input.name, sourceKind, sensitivity }
      });
      await options?.alsoInTransaction?.(client, datasetId);
      return mapDataset(row);
    });
  }

  async uploadCsvSnapshot(
    tenantId: string,
    datasetId: string,
    csvBuffer: Buffer,
    options: {
      sourceSnapshotAt?: Date;
      uploadedByUserId: string | null;
      viewer?: DatasetViewer;
      qualityTier?: DatasetQualityTier;
      piiSummary?: DatasetPiiSummary | null;
      syncRunId?: string | null;
      fencingToken?: number;
      cursorAfter?: string | null;
      rowsUpserted?: number;
      rowsDeleted?: number;
      allowEmptyRows?: boolean;
      preserveSchema?: DatasetColumn[];
    }
  ): Promise<DatasetSnapshotRecord> {
    if (options.allowEmptyRows && !options.syncRunId) {
      throw new DatasetValidationError("Empty row snapshots are only allowed for proxy_mcp tombstone reconciliation.");
    }
    const { schema, rowCount } = inspectCsvBuffer(csvBuffer, { allowEmpty: Boolean(options.allowEmptyRows && options.syncRunId) });
    const snapshotId = uuidv7();
    const storageKey = `tenants/${tenantId}/datasets/${datasetId}/${snapshotId}.csv`;
    const sourceSnapshotAt = options.sourceSnapshotAt ?? new Date();
    const qualityTier = options.qualityTier ?? "unclassified";
    const piiSummary = options.piiSummary ?? null;

    // Verify dataset existence, source_kind eligibility (H4), and leased GC intent before writing to object storage (M5).
    await withTenantScope(this.db, tenantId, async (client) => {
      const dsCheck = await client.query<{ dataset_id: string; source_kind: string }>(
        `SELECT dataset_id, source_kind FROM datasets WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, datasetId]
      );
      if (dsCheck.rowCount === 0) {
        throw new DatasetNotFoundError("Dataset not found.");
      }
      const sourceKind = String(dsCheck.rows[0]!.source_kind);
      if (options.syncRunId && sourceKind !== "proxy_mcp") {
        throw new DatasetValidationError("Only proxy_mcp datasets accept syncRunId snapshots.");
      }
      if (!options.syncRunId && sourceKind === "proxy_mcp") {
        throw new DatasetValidationError("Manual CSV uploads are not allowed on proxy_mcp datasets.");
      }
      await enqueueApplicationStorageGc(client, {
        tenantId,
        applicationId: datasetId,
        storageKey,
        leased: true
      });
    });

    const stored = await this.storage.put({ storageKey, stream: Readable.from(csvBuffer) });

    try {
      return await withStoredFileTransaction(this.db, tenantId, async (client) => {
        const dsCheck = await client.query<Record<string, unknown>>(
          `SELECT * FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
          [tenantId, datasetId]
        );
        if (dsCheck.rowCount === 0) {
          throw new DatasetNotFoundError("Dataset not found.");
        }
        const dsRow = dsCheck.rows[0]!;
        const sourceKind = String(dsRow.source_kind ?? "csv_upload");
        if (options.syncRunId && sourceKind !== "proxy_mcp") {
          throw new DatasetValidationError("Only proxy_mcp datasets accept syncRunId snapshots.");
        }
        if (!options.syncRunId && sourceKind === "proxy_mcp") {
          throw new DatasetValidationError("Manual CSV uploads are not allowed on proxy_mcp datasets.");
        }
        if (!options.syncRunId && String(dsRow.sensitivity ?? "standard") === "restricted") {
          const uploadViewer =
            options.viewer ??
            (options.uploadedByUserId ? { userId: options.uploadedByUserId, role: "member" } : undefined);
          await assertReadableDatasetsInTx(client, tenantId, [datasetId], uploadViewer, {
            action: "dataset_upload"
          });
        }
        if (options.syncRunId) {
          const fencingToken = options.fencingToken ?? 1;
          const lease = await this.lockAndCheckSyncLease(client, tenantId, datasetId, options.syncRunId, fencingToken);
          if (!lease.active) {
            throw new DatasetValidationError("Active sync lease is no longer valid for snapshot publication.");
          }
        }
        let finalSchema = schema;
        if (rowCount === 0) {
          let fallbackCols = options.preserveSchema;
          if (!fallbackCols) {
            const priorRes = await client.query<{ schema_json: DatasetColumn[] | null }>(
              `SELECT schema_json FROM dataset_snapshots
               WHERE tenant_id = $1 AND dataset_id = $2
               ORDER BY version DESC LIMIT 1`,
              [tenantId, datasetId]
            );
            if (priorRes.rowCount && Array.isArray(priorRes.rows[0]?.schema_json)) {
              fallbackCols = priorRes.rows[0]!.schema_json;
            }
          }
          if (fallbackCols && fallbackCols.length > 0) {
            const typeByCol = new Map(fallbackCols.map((c) => [c.name, c.type]));
            finalSchema = schema.map((c) => ({ name: c.name, type: typeByCol.get(c.name) ?? c.type }));
          }
        }
        const verRes = await client.query<{ next_version: number }>(
          `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
           FROM dataset_snapshots
           WHERE tenant_id = $1 AND dataset_id = $2`,
          [tenantId, datasetId]
        );
        const version = Number(verRes.rows[0]?.next_version ?? 1);
        const ins = await client.query<Record<string, unknown>>(
          `INSERT INTO dataset_snapshots (
             tenant_id, dataset_id, snapshot_id, version, storage_backend, storage_key,
             source_format, quality_tier, pii_summary_json, sync_run_id,
             checksum_sha256, row_count, file_size_bytes, schema_json,
             source_snapshot_at, uploaded_by_user_id
           )
           VALUES (
             $1, $2, $3, $4, $5, $6,
             'csv', $7, $8::jsonb, $9,
             $10, $11, $12, $13::jsonb,
             $14, $15
           )
           RETURNING *`,
          [
            tenantId,
            datasetId,
            snapshotId,
            version,
            stored.storageBackend,
            stored.storageKey,
            qualityTier,
            piiSummary ? JSON.stringify(piiSummary) : null,
            options.syncRunId ?? null,
            stored.checksumSha256,
            rowCount,
            stored.fileSizeBytes,
            JSON.stringify(finalSchema),
            sourceSnapshotAt,
            options.uploadedByUserId
          ]
        );

        if (options.syncRunId) {
          const syncInterval =
            dsRow.sync_interval_seconds === null || dsRow.sync_interval_seconds === undefined
              ? 300
              : Number(dsRow.sync_interval_seconds);
          const nextCursor = options.cursorAfter === undefined ? dsRow.last_cursor : options.cursorAfter;
          await client.query(
            `UPDATE datasets
             SET last_cursor = $3,
                 last_synced_at = now(),
                 last_sync_status = 'succeeded',
                 last_sync_error = NULL,
                 sync_consecutive_failures = 0,
                 next_sync_at = CASE WHEN sync_enabled THEN now() + make_interval(secs => $4) ELSE NULL END,
                 updated_at = now()
             WHERE tenant_id = $1 AND dataset_id = $2`,
            [tenantId, datasetId, nextCursor ?? null, syncInterval]
          );
          const syncUpd = await client.query(
            `UPDATE dataset_sync_runs
             SET status = 'succeeded',
                 cursor_after = $4,
                 rows_upserted = $5,
                 rows_deleted = $6,
                 snapshot_id = $7,
                 pii_summary_json = $8::jsonb,
                 lease_expires_at = NULL,
                 finished_at = now()
             WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3
               AND status = 'running' AND fencing_token = $9
               AND (lease_expires_at IS NULL OR lease_expires_at > clock_timestamp())`,
            [
              tenantId,
              datasetId,
              options.syncRunId,
              nextCursor ?? null,
              options.rowsUpserted ?? rowCount,
              options.rowsDeleted ?? 0,
              snapshotId,
              piiSummary ? JSON.stringify(piiSummary) : null,
              options.fencingToken ?? 1
            ]
          );
          if (syncUpd.rowCount !== 1) {
            throw new DatasetValidationError("Sync run state changed concurrently during snapshot commit.");
          }
        } else {
          await client.query(
            `UPDATE datasets SET updated_at = now() WHERE tenant_id = $1 AND dataset_id = $2`,
            [tenantId, datasetId]
          );
        }

        await recordDatasetRefreshEventsInTx(client, { tenantId, datasetId, snapshotId });
        await AuditEventStore.createInTransaction(client, {
          tenantId,
          sessionId: null,
          userId: options.uploadedByUserId,
          type: options.syncRunId ? "application.dataset_synced" : "application.dataset_uploaded",
          payload: {
            datasetId,
            snapshotId,
            version,
            rowCount,
            qualityTier,
            piiDetected: piiSummary?.piiDetected ?? false,
            checksumSha256: stored.checksumSha256
          }
        });
        return mapSnapshot(ins.rows[0]!);
      });
    } catch (error) {
      if (error instanceof StoredFileCommitUnknownError) throw error;
      await this.storage.delete(stored.storageKey).catch(() => undefined);
      throw error;
    }
  }

  async getDatasetDetail(
    tenantId: string,
    datasetId: string,
    viewer?: DatasetViewer
  ): Promise<DatasetDetailResponse | null> {
    const dataset = await this.getDataset(tenantId, datasetId);
    if (!dataset) return null;
    if (dataset.sensitivity === "restricted") {
      await this.assertReadableDatasets(tenantId, [datasetId], viewer, { action: "dataset_detail" });
    }
    return withTenantScope(this.db, tenantId, async (client) => {
      // One client runs one query at a time.
      const snapsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM dataset_snapshots
         WHERE tenant_id = $1 AND dataset_id = $2
         ORDER BY version DESC LIMIT 50`,
        [tenantId, datasetId]
      );
      const grantsRes = await client.query<Record<string, unknown>>(
        `SELECT g.*
         FROM dataset_access_grants g
         JOIN tenant_memberships tm
           ON tm.tenant_id = g.tenant_id AND tm.user_id = g.user_id
         WHERE g.tenant_id = $1 AND g.dataset_id = $2
         ORDER BY g.created_at ASC`,
        [tenantId, datasetId]
      );
      const syncsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM dataset_sync_runs
         WHERE tenant_id = $1 AND dataset_id = $2
         ORDER BY started_at DESC LIMIT 30`,
        [tenantId, datasetId]
      );
      return {
        dataset,
        snapshots: snapsRes.rows.map(mapSnapshot),
        grants: grantsRes.rows.map(mapGrant),
        syncRuns: syncsRes.rows.map(mapSyncRun)
      };
    });
  }

  async listDatasetGrants(tenantId: string, datasetId: string): Promise<DatasetAccessGrantRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const dsCheck = await client.query<{ dataset_id: string }>(
        `SELECT dataset_id FROM datasets WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, datasetId]
      );
      if (dsCheck.rowCount === 0) throw new DatasetNotFoundError("Dataset not found.");
      const res = await client.query<Record<string, unknown>>(
        `SELECT g.*
         FROM dataset_access_grants g
         JOIN tenant_memberships tm
           ON tm.tenant_id = g.tenant_id AND tm.user_id = g.user_id
         WHERE g.tenant_id = $1 AND g.dataset_id = $2
         ORDER BY g.created_at ASC`,
        [tenantId, datasetId]
      );
      return res.rows.map(mapGrant);
    });
  }

  async isDatasetOwner(tenantId: string, datasetId: string, userId: string): Promise<boolean> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<{ role: string }>(
        `SELECT g.role
         FROM dataset_access_grants g
         JOIN tenant_memberships tm
           ON tm.tenant_id = g.tenant_id AND tm.user_id = g.user_id
         WHERE g.tenant_id = $1 AND g.dataset_id = $2 AND g.user_id = $3 AND g.role = 'data_owner'`,
        [tenantId, datasetId, userId]
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async upsertDatasetGrant(
    tenantId: string,
    datasetId: string,
    input: { userId: string; role: "data_owner" | "reader" },
    actor: string | DatasetViewer
  ): Promise<DatasetAccessGrantRecord> {
    const actorUserId = typeof actor === "string" ? actor : actor.userId;
    const actorRole = typeof actor === "string" ? "owner" : actor.role;
    return withTenantScope(this.db, tenantId, async (client) => {
      const dsCheck = await client.query<{ dataset_id: string; sensitivity: string }>(
        `SELECT dataset_id, sensitivity FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
        [tenantId, datasetId]
      );
      if (dsCheck.rowCount === 0) throw new DatasetNotFoundError("Dataset not found.");
      const sensitivity = String(dsCheck.rows[0]!.sensitivity ?? "standard");

      const ownersRes = await client.query<{ user_id: string }>(
        `SELECT g.user_id
         FROM dataset_access_grants g
         JOIN tenant_memberships tm
           ON tm.tenant_id = g.tenant_id AND tm.user_id = g.user_id
         WHERE g.tenant_id = $1 AND g.dataset_id = $2 AND g.role = 'data_owner'
         FOR UPDATE OF g`,
        [tenantId, datasetId]
      );
      const ownerIds = ownersRes.rows.map((r) => r.user_id);
      const isDataOwner = ownerIds.includes(actorUserId);
      const isTenantManager = actorRole === "owner" || actorRole === "admin";
      const isOrphanedRestrictedOwnerRecovery =
        sensitivity === "restricted" &&
        ownerIds.length === 0 &&
        actorRole === "owner" &&
        input.role === "data_owner";
      if (sensitivity === "restricted" ? !isDataOwner && !isOrphanedRestrictedOwnerRecovery : !isDataOwner && !isTenantManager) {
        throw new DatasetAccessDeniedError(
          sensitivity === "restricted"
            ? "Restricted dataset grants can only be managed by a designated dataset owner."
            : "Insufficient permissions to manage dataset grants."
        );
      }

      if (
        sensitivity === "restricted" &&
        input.role !== "data_owner" &&
        ownerIds.includes(input.userId) &&
        ownerIds.length <= 1
      ) {
        throw new DatasetValidationError("Cannot demote the last data_owner of a restricted dataset.");
      }

      const memberCheck = await client.query<{ user_id: string }>(
        `SELECT user_id FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, input.userId]
      );
      if (memberCheck.rowCount === 0) {
        throw new DatasetValidationError("Target user must be an active member of the tenant.");
      }

      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO dataset_access_grants (tenant_id, dataset_id, user_id, role, granted_by_user_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, dataset_id, user_id)
         DO UPDATE SET role = EXCLUDED.role,
                       granted_by_user_id = EXCLUDED.granted_by_user_id,
                       updated_at = now()
         RETURNING *`,
        [tenantId, datasetId, input.userId, input.role, actorUserId]
      );
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: isOrphanedRestrictedOwnerRecovery
          ? "application.restricted_dataset_owner_recovered"
          : "application.dataset_grant_updated",
        payload: { datasetId, targetUserId: input.userId, role: input.role, ownerRecovery: isOrphanedRestrictedOwnerRecovery }
      });
      return mapGrant(res.rows[0]!);
    });
  }

  async deleteDatasetGrant(
    tenantId: string,
    datasetId: string,
    targetUserId: string,
    actor: string | DatasetViewer
  ): Promise<boolean> {
    const actorUserId = typeof actor === "string" ? actor : actor.userId;
    const actorRole = typeof actor === "string" ? "owner" : actor.role;
    return withTenantScope(this.db, tenantId, async (client) => {
      const dsCheck = await client.query<{ dataset_id: string; sensitivity: string }>(
        `SELECT dataset_id, sensitivity FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
        [tenantId, datasetId]
      );
      if (dsCheck.rowCount === 0) throw new DatasetNotFoundError("Dataset not found.");
      const sensitivity = String(dsCheck.rows[0]!.sensitivity ?? "standard");

      const ownersRes = await client.query<{ user_id: string }>(
        `SELECT g.user_id
         FROM dataset_access_grants g
         JOIN tenant_memberships tm
           ON tm.tenant_id = g.tenant_id AND tm.user_id = g.user_id
         WHERE g.tenant_id = $1 AND g.dataset_id = $2 AND g.role = 'data_owner'
         FOR UPDATE OF g`,
        [tenantId, datasetId]
      );
      const ownerIds = ownersRes.rows.map((r) => r.user_id);
      const isDataOwner = ownerIds.includes(actorUserId);
      const isTenantManager = actorRole === "owner" || actorRole === "admin";
      if (sensitivity === "restricted" ? !isDataOwner : !isDataOwner && !isTenantManager) {
        throw new DatasetAccessDeniedError(
          sensitivity === "restricted"
            ? "Restricted dataset grants can only be managed by a designated dataset owner."
            : "Insufficient permissions to manage dataset grants."
        );
      }

      if (sensitivity === "restricted" && ownerIds.includes(targetUserId) && ownerIds.length <= 1) {
        throw new DatasetValidationError("Cannot remove the last data_owner of a restricted dataset.");
      }

      const del = await client.query(
        `DELETE FROM dataset_access_grants
         WHERE tenant_id = $1 AND dataset_id = $2 AND user_id = $3`,
        [tenantId, datasetId, targetUserId]
      );
      if ((del.rowCount ?? 0) > 0) {
        await AuditEventStore.createInTransaction(client, {
          tenantId,
          sessionId: null,
          userId: actorUserId,
          type: "application.dataset_grant_removed",
          payload: { datasetId, targetUserId }
        });
        return true;
      }
      return false;
    });
  }

  /**
   * Turns scheduled sync on or off. A revoked source turns it off, so this is
   * how a manager resumes the schedule. `alsoInTransaction` runs only when the
   * value changes.
   */
  async setSyncEnabled(
    tenantId: string,
    datasetId: string,
    syncEnabled: boolean,
    viewer: DatasetViewer,
    options?: { alsoInTransaction?: (client: PoolClient, dataset: DatasetRecord) => Promise<void> }
  ): Promise<DatasetRecord> {
    await withTenantScope(this.db, tenantId, async (client) => {
      const current = await client.query<Record<string, unknown>>(
        `SELECT * FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
        [tenantId, datasetId]
      );
      if (current.rowCount === 0) throw new DatasetNotFoundError("Dataset not found.");
      const before = mapDataset(current.rows[0]!);
      await assertReadableDatasetsInTx(client, tenantId, [datasetId], viewer, { action: "dataset_sync_schedule" });
      if (before.sourceKind !== "proxy_mcp") {
        throw new DatasetValidationError("Only proxy_mcp datasets have a sync schedule.");
      }
      if (before.syncEnabled === syncEnabled) return;
      await client.query(
        `UPDATE datasets
         SET sync_enabled = $3,
             next_sync_at = CASE WHEN $3 THEN now() ELSE NULL END,
             sync_consecutive_failures = CASE WHEN $3 THEN 0 ELSE sync_consecutive_failures END,
             last_sync_error = CASE WHEN $3 AND last_sync_status = 'revoked' THEN NULL ELSE last_sync_error END,
             last_sync_status = CASE WHEN $3 AND last_sync_status = 'revoked' THEN 'idle' ELSE last_sync_status END,
             updated_at = now()
         WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, datasetId, syncEnabled]
      );
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: viewer.userId,
        type: syncEnabled ? "application.dataset_sync_enabled" : "application.dataset_sync_disabled",
        payload: { datasetId, previousSyncStatus: before.lastSyncStatus }
      });
      await options?.alsoInTransaction?.(client, before);
    });
    const updated = await this.getDataset(tenantId, datasetId);
    if (!updated) throw new DatasetNotFoundError("Dataset not found.");
    return updated;
  }

  async startSyncRun(
    tenantId: string,
    datasetId: string,
    options?: { onlyIfDue?: boolean; leaseOwner?: string; leaseDurationMs?: number }
  ): Promise<{ dataset: DatasetRecord; syncRun: DatasetSyncRunRecord; skipped?: false } | { skipped: true } | null> {
    const syncRunId = uuidv7();
    const leaseSecs = Math.max(30, Math.ceil((options?.leaseDurationMs ?? 300_000) / 1000));
    return withTenantScope(this.db, tenantId, async (client) => {
      const dsRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM datasets
         WHERE tenant_id = $1 AND dataset_id = $2 AND source_kind = 'proxy_mcp'
         FOR UPDATE`,
        [tenantId, datasetId]
      );
      if (dsRes.rowCount === 0) return null;
      const ds = dsRes.rows[0]!;

      const activeRunRes = await client.query<{ sync_run_id: string }>(
        `SELECT sync_run_id
         FROM dataset_sync_runs
         WHERE tenant_id = $1 AND dataset_id = $2 AND status = 'running'
         FOR UPDATE`,
        [tenantId, datasetId]
      );
      if ((activeRunRes.rowCount ?? 0) > 0) {
        const active = activeRunRes.rows[0]!;
        const expiredRes = await client.query<{ is_expired: boolean }>(
          `SELECT (lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()) AS is_expired
           FROM dataset_sync_runs
           WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3`,
          [tenantId, datasetId, active.sync_run_id]
        );
        if (!expiredRes.rows[0]?.is_expired) {
          if (options?.onlyIfDue) return { skipped: true as const };
          throw new DatasetValidationError("Dataset sync is already in progress.");
        }
        // Reclaim abandoned/expired running lease cleanly before issuing a higher fencing token (H6).
        await client.query(
          `UPDATE dataset_sync_runs
           SET status = 'failed',
               error_code = 'sync_lease_expired',
               error_message = 'Dataset sync lease expired before completion.',
               finished_at = now()
           WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3 AND status = 'running'`,
          [tenantId, datasetId, active.sync_run_id]
        );
        // A lost lease is a failure. The first one retries at once (a worker
        // restart); a sync that keeps losing its lease backs off.
        await client.query(
          `UPDATE datasets
           SET last_sync_status = 'failed',
               last_sync_error = 'Dataset sync lease expired before completion.',
               next_sync_at = CASE
                 WHEN sync_enabled THEN now() + make_interval(secs => LEAST(3600, sync_consecutive_failures * 60))
                 ELSE NULL
               END,
               sync_consecutive_failures = sync_consecutive_failures + 1,
               updated_at = now()
           WHERE tenant_id = $1 AND dataset_id = $2`,
          [tenantId, datasetId]
        );
      }

      if (options?.onlyIfDue) {
        const dueRes = await client.query<{ is_due: boolean }>(
          `SELECT (sync_enabled AND (next_sync_at IS NULL OR next_sync_at <= clock_timestamp())) AS is_due
           FROM datasets
           WHERE tenant_id = $1 AND dataset_id = $2`,
          [tenantId, datasetId]
        );
        if (!dueRes.rows[0]?.is_due) {
          return { skipped: true as const };
        }
      }

      const tokenRes = await client.query<{ next_token: string }>(
        `SELECT (COALESCE(MAX(fencing_token), 0) + 1)::text AS next_token
         FROM dataset_sync_runs
         WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, datasetId]
      );
      const fencingToken = Number(tokenRes.rows[0]?.next_token ?? 1);
      const cursorBefore = ds.last_cursor ? String(ds.last_cursor) : null;
      await client.query(
        `UPDATE datasets
         SET last_sync_status = 'running',
             updated_at = now()
         WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, datasetId]
      );
      const runRes = await client.query<Record<string, unknown>>(
        `INSERT INTO dataset_sync_runs (
           tenant_id, sync_run_id, dataset_id, source_kind, status,
           fencing_token, lease_owner, lease_expires_at, cursor_before
         )
         VALUES ($1, $2, $3, 'proxy_mcp', 'running', $4, $5, clock_timestamp() + make_interval(secs => $6), $7)
         RETURNING *`,
        [tenantId, syncRunId, datasetId, fencingToken, options?.leaseOwner ?? "worker", leaseSecs, cursorBefore]
      );
      return {
        dataset: mapDataset(ds),
        syncRun: mapSyncRun(runRes.rows[0]!)
      };
    });
  }

  async renewSyncLease(
    tenantId: string,
    datasetId: string,
    syncRunId: string,
    fencingToken: number,
    leaseDurationMs = 300_000
  ): Promise<boolean> {
    const leaseSecs = Math.max(30, Math.ceil(leaseDurationMs / 1000));
    return withTenantScope(this.db, tenantId, async (client) => {
      // Lock datasets row before dataset_sync_runs to preserve canonical lock ordering (M2/H6).
      await client.query(
        `SELECT dataset_id FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
        [tenantId, datasetId]
      );
      const lease = await this.lockAndCheckSyncLease(client, tenantId, datasetId, syncRunId, fencingToken);
      if (!lease.active) return false;
      const res = await client.query(
        `UPDATE dataset_sync_runs
         SET lease_expires_at = clock_timestamp() + make_interval(secs => $5)
         WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3
           AND status = 'running' AND fencing_token = $4`,
        [tenantId, datasetId, syncRunId, fencingToken, leaseSecs]
      );
      return (res.rowCount ?? 0) === 1;
    });
  }

  async finishSyncNoChanges(
    tenantId: string,
    datasetId: string,
    syncRunId: string,
    cursorAfter: string | null,
    syncIntervalSeconds: number,
    actorUserId: string | null,
    fencingToken: number,
    /** The snapshot that the sync found unchanged, and the source time of the check. */
    verified: {
      snapshotId: string;
      sourceVerifiedAt: Date;
      rowsUpserted?: number;
      rowsDeleted?: number;
      piiSummary?: DatasetPiiSummary | null;
    }
  ): Promise<DatasetSyncRunRecord> {
    return withTenantScope(this.db, tenantId, async (client) => {
      // Lock datasets row before dataset_sync_runs to preserve canonical lock ordering (M2/H6).
      await client.query(
        `SELECT dataset_id FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
        [tenantId, datasetId]
      );
      const lease = await this.lockAndCheckSyncLease(client, tenantId, datasetId, syncRunId, fencingToken);
      if (!lease.active) {
        throw new DatasetValidationError("Sync lease lost before no-change completion.");
      }
      const res = await client.query<Record<string, unknown>>(
        `UPDATE dataset_sync_runs
         SET status = 'succeeded',
             cursor_after = $4,
             rows_upserted = $6,
             rows_deleted = $7,
             pii_summary_json = $8::jsonb,
             lease_expires_at = NULL,
             finished_at = now()
         WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3
           AND status = 'running' AND fencing_token = $5
         RETURNING *`,
        [
          tenantId,
          datasetId,
          syncRunId,
          cursorAfter,
          fencingToken,
          verified.rowsUpserted ?? 0,
          verified.rowsDeleted ?? 0,
          verified.piiSummary ? JSON.stringify(verified.piiSummary) : null
        ]
      );
      if (res.rowCount !== 1) {
        throw new DatasetValidationError("Sync lease lost before no-change completion.");
      }
      await client.query(
        `UPDATE datasets
         SET last_cursor = $3,
             last_synced_at = now(),
             last_sync_status = 'succeeded',
             last_sync_error = NULL,
             sync_consecutive_failures = 0,
             next_sync_at = CASE WHEN sync_enabled THEN now() + make_interval(secs => $4) ELSE NULL END,
             source_verified_at = CASE
               WHEN verified_snapshot_id = $5 THEN GREATEST(source_verified_at, $6::timestamptz)
               ELSE $6::timestamptz
             END,
             verified_snapshot_id = $5,
             updated_at = now()
         WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, datasetId, cursorAfter, syncIntervalSeconds, verified.snapshotId, verified.sourceVerifiedAt]
      );
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.dataset_synced",
        payload: { datasetId, syncRunId, noChanges: true, cursorAfter, verifiedSnapshotId: verified.snapshotId }
      });
      return mapSyncRun(res.rows[0]!);
    });
  }

  async failSyncRun(
    tenantId: string,
    datasetId: string,
    syncRunId: string,
    input: {
      status: "failed" | "revoked";
      fencingToken?: number;
      errorCode: string;
      errorMessage: string;
      piiSummary?: DatasetPiiSummary | null;
      syncIntervalSeconds?: number;
      actorUserId?: string | null;
    }
  ): Promise<DatasetSyncRunRecord> {
    const interval = input.syncIntervalSeconds ?? 300;
    const fencingToken = input.fencingToken ?? 1;
    return withTenantScope(this.db, tenantId, async (client) => {
      // Lock datasets row before dataset_sync_runs to preserve canonical lock ordering (M2/H6).
      await client.query(
        `SELECT dataset_id FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
        [tenantId, datasetId]
      );
      const lease = await this.lockAndCheckSyncLease(client, tenantId, datasetId, syncRunId, fencingToken);
      if (!lease.active) {
        if (lease.existingStatus && lease.existingStatus !== "running") {
          const existing = await client.query<Record<string, unknown>>(
            `SELECT * FROM dataset_sync_runs WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3`,
            [tenantId, datasetId, syncRunId]
          );
          if (existing.rowCount === 1) return mapSyncRun(existing.rows[0]!);
        }
        throw new DatasetValidationError("Sync run not found or lease already expired/preempted.");
      }
      const res = await client.query<Record<string, unknown>>(
        `UPDATE dataset_sync_runs
         SET status = $4,
             error_code = $5,
             error_message = $6,
             pii_summary_json = $7::jsonb,
             lease_expires_at = NULL,
             finished_at = now()
         WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3
           AND status = 'running' AND fencing_token = $8
         RETURNING *`,
        [
          tenantId,
          datasetId,
          syncRunId,
          input.status,
          input.errorCode,
          input.errorMessage,
          input.piiSummary ? JSON.stringify(input.piiSummary) : null,
          fencingToken
        ]
      );
      if (res.rowCount !== 1) {
        throw new DatasetValidationError("Sync run not found or lease already expired/preempted.");
      }
      await client.query(
        `UPDATE datasets
         SET last_sync_status = $3,
             last_sync_error = $4,
             sync_consecutive_failures = sync_consecutive_failures + CASE WHEN $6 THEN 0 ELSE 1 END,
             sync_enabled = CASE WHEN $3 = 'revoked' THEN false ELSE sync_enabled END,
             next_sync_at = CASE
               WHEN $3 = 'revoked' OR NOT sync_enabled THEN NULL
               WHEN $6 THEN now()
               ELSE now() + make_interval(secs => LEAST(3600, GREATEST($5, (sync_consecutive_failures + 1) * 60)))
             END,
             updated_at = now()
         WHERE tenant_id = $1 AND dataset_id = $2`,
        // A worker shutdown is not a source failure: the next worker resumes at once.
        [tenantId, datasetId, input.status, input.errorMessage, interval, input.errorCode === "sync_aborted"]
      );
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: input.actorUserId ?? null,
        type:
          input.status === "revoked"
            ? "application.dataset_sync_revoked"
            : "application.dataset_sync_failed",
        payload: { datasetId, syncRunId, errorCode: input.errorCode }
      });
      return mapSyncRun(res.rows[0]!);
    });
  }

  async getSyncRun(
    tenantId: string,
    datasetId: string,
    syncRunId: string
  ): Promise<DatasetSyncRunRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM dataset_sync_runs
         WHERE tenant_id = $1 AND dataset_id = $2 AND sync_run_id = $3`,
        [tenantId, datasetId, syncRunId]
      );
      return res.rowCount ? mapSyncRun(res.rows[0]!) : null;
    });
  }

  async getSnapshotById(tenantId: string, snapshotId: string): Promise<DatasetSnapshotRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM dataset_snapshots
         WHERE tenant_id = $1 AND snapshot_id = $2`,
        [tenantId, snapshotId]
      );
      return res.rowCount ? mapSnapshot(res.rows[0]!) : null;
    });
  }

  async getLatestSnapshot(tenantId: string, datasetId: string): Promise<DatasetSnapshotRecord | null> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM dataset_snapshots
         WHERE tenant_id = $1 AND dataset_id = $2
         ORDER BY version DESC
         LIMIT 1`,
        [tenantId, datasetId]
      );
      return res.rowCount ? mapSnapshot(res.rows[0]!) : null;
    });
  }

  async readSnapshotBytes(snapshot: DatasetSnapshotRecord): Promise<Buffer> {
    const handle = await this.storage.openReadStream(snapshot.storageKey);
    const chunks: Buffer[] = [];
    for await (const chunk of handle.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    const digest = createHash("sha256").update(buffer).digest("hex");
    if (digest !== snapshot.checksumSha256) {
      throw new Error(`Snapshot ${snapshot.snapshotId} checksum verification failed.`);
    }
    return buffer;
  }

  /**
   * Stores the full serialized Gold run output object in ArtifactStorage under a
   * leased GC guard so crashes before publication commit never leak objects (D20).
   */
  async putOutputArtifact(
    tenantId: string,
    applicationId: string,
    runId: string,
    attemptId: string,
    payloadBuffer: Buffer
  ): Promise<{ storageKey: string; checksumSha256: string }> {
    const storageKey = `tenants/${tenantId}/applications/${applicationId}/outputs/${runId}-${attemptId}.json`;
    await withTenantScope(this.db, tenantId, async (client) => {
      await enqueueApplicationStorageGc(client, {
        tenantId,
        applicationId,
        storageKey,
        leased: true
      });
    });
    const stored = await this.storage.put({ storageKey, stream: Readable.from(payloadBuffer) });
    return { storageKey: stored.storageKey, checksumSha256: stored.checksumSha256 };
  }
}
