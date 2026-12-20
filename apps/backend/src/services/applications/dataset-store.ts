import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type {
  DatasetColumn,
  DatasetRecord,
  DatasetSnapshotRecord
} from "@cogniplane/shared-types";

import { isoTimestamp } from "../../lib/db-mappers.js";
import { type Pool, withTenantScope } from "../../lib/db.js";
import { uuidv7 } from "../../lib/uuid.js";
import type { ArtifactStorage } from "../artifacts/artifact-storage.js";
import { AuditEventStore } from "../audit-event-store.js";
import { enqueueApplicationStorageGc } from "../storage/storage-gc.js";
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

/** Parses RFC-4180 CSV text into header + data rows without external deps. */
export function parseCsvRecords(csvText: string): { headers: string[]; rows: string[][] } {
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
  if (dataRows.length === 0) {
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
  }
): void {
  const { headers, rows } = parseCsvRecords(csvBuffer.toString("utf8"));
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

export function inspectCsvBuffer(buffer: Buffer): {
  schema: DatasetColumn[];
  rowCount: number;
} {
  const { headers, rows } = parseCsvRecords(buffer.toString("utf8"));
  const schema: DatasetColumn[] = headers.map((name, idx) => ({
    name,
    type: inferColumnType(rows.map((r) => r[idx] ?? ""))
  }));
  return { schema, rowCount: rows.length };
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
    checksumSha256: String(row.checksum_sha256),
    rowCount: Number(row.row_count),
    fileSizeBytes: Number(row.file_size_bytes),
    schema: Array.isArray(row.schema_json) ? (row.schema_json as DatasetColumn[]) : [],
    sourceSnapshotAt: isoTimestamp(row.source_snapshot_at),
    uploadedByUserId: row.uploaded_by_user_id ? String(row.uploaded_by_user_id) : null,
    createdAt: isoTimestamp(row.created_at)
  };
}

export class DatasetStore {
  constructor(
    private readonly db: Pool,
    private readonly storage: Pick<ArtifactStorage, "put" | "openReadStream" | "delete">
  ) {}

  async listDatasets(tenantId: string): Promise<DatasetRecord[]> {
    return withTenantScope(this.db, tenantId, async (client) => {
      const dsRes = await client.query<Record<string, unknown>>(
        `SELECT d.*,
                s.snapshot_id, s.version AS s_version, s.source_format, s.row_count,
                s.file_size_bytes, s.checksum_sha256, s.schema_json, s.source_snapshot_at,
                s.created_at AS s_created_at
         FROM datasets d
         LEFT JOIN LATERAL (
           SELECT *
           FROM dataset_snapshots ds
           WHERE ds.tenant_id = d.tenant_id AND ds.dataset_id = d.dataset_id
           ORDER BY ds.version DESC
           LIMIT 1
         ) s ON true
         WHERE d.tenant_id = $1
         ORDER BY d.created_at DESC`,
        [tenantId]
      );
      return dsRes.rows.map((row) => ({
        datasetId: String(row.dataset_id),
        tenantId: String(row.tenant_id),
        name: String(row.name),
        description: String(row.description ?? ""),
        sourceKind: "csv_upload" as const,
        maxFreshnessSeconds: row.max_freshness_seconds === null ? null : Number(row.max_freshness_seconds),
        createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
        createdAt: isoTimestamp(row.created_at),
        updatedAt: isoTimestamp(row.updated_at),
        latestSnapshot: row.snapshot_id
          ? {
              snapshotId: String(row.snapshot_id),
              version: Number(row.s_version),
              sourceFormat: row.source_format === "parquet" ? "parquet" : "csv",
              rowCount: Number(row.row_count),
              fileSizeBytes: Number(row.file_size_bytes),
              checksumSha256: String(row.checksum_sha256),
              schema: Array.isArray(row.schema_json) ? (row.schema_json as DatasetColumn[]) : [],
              sourceSnapshotAt: isoTimestamp(row.source_snapshot_at),
              createdAt: isoTimestamp(row.s_created_at)
            }
          : null
      }));
    });
  }

  async getDataset(tenantId: string, datasetId: string): Promise<DatasetRecord | null> {
    const all = await this.listDatasets(tenantId);
    return all.find((d) => d.datasetId === datasetId) ?? null;
  }

  async createDataset(
    tenantId: string,
    input: { name: string; description?: string; maxFreshnessSeconds?: number | null },
    actorUserId: string
  ): Promise<DatasetRecord> {
    const datasetId = uuidv7();
    return withTenantScope(this.db, tenantId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO datasets (tenant_id, dataset_id, name, description, source_kind, max_freshness_seconds, created_by_user_id)
         VALUES ($1, $2, $3, $4, 'csv_upload', $5, $6)
         RETURNING *`,
        [tenantId, datasetId, input.name, input.description ?? "", input.maxFreshnessSeconds ?? null, actorUserId]
      );
      const row = res.rows[0]!;
      await AuditEventStore.createInTransaction(client, {
        tenantId,
        sessionId: null,
        userId: actorUserId,
        type: "application.dataset_created",
        payload: { datasetId, name: input.name }
      });
      return {
        datasetId: String(row.dataset_id),
        tenantId: String(row.tenant_id),
        name: String(row.name),
        description: String(row.description ?? ""),
        sourceKind: "csv_upload",
        maxFreshnessSeconds: row.max_freshness_seconds === null ? null : Number(row.max_freshness_seconds),
        createdByUserId: row.created_by_user_id ? String(row.created_by_user_id) : null,
        createdAt: isoTimestamp(row.created_at),
        updatedAt: isoTimestamp(row.updated_at),
        latestSnapshot: null
      };
    });
  }

  async uploadCsvSnapshot(
    tenantId: string,
    datasetId: string,
    csvBuffer: Buffer,
    options: { sourceSnapshotAt?: Date; uploadedByUserId: string }
  ): Promise<DatasetSnapshotRecord> {
    const { schema, rowCount } = inspectCsvBuffer(csvBuffer);
    const snapshotId = uuidv7();
    const storageKey = `tenants/${tenantId}/datasets/${datasetId}/${snapshotId}.csv`;
    const sourceSnapshotAt = options.sourceSnapshotAt ?? new Date();

    // Verify dataset existence and register leased GC intent before writing to object storage (M5).
    await withTenantScope(this.db, tenantId, async (client) => {
      const dsCheck = await client.query<{ dataset_id: string }>(
        `SELECT dataset_id FROM datasets WHERE tenant_id = $1 AND dataset_id = $2`,
        [tenantId, datasetId]
      );
      if (dsCheck.rowCount === 0) {
        throw new DatasetNotFoundError("Dataset not found.");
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
        const dsCheck = await client.query<{ dataset_id: string }>(
          `SELECT dataset_id FROM datasets WHERE tenant_id = $1 AND dataset_id = $2 FOR UPDATE`,
          [tenantId, datasetId]
        );
        if (dsCheck.rowCount === 0) {
          throw new DatasetNotFoundError("Dataset not found.");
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
             source_format, checksum_sha256, row_count, file_size_bytes, schema_json,
             source_snapshot_at, uploaded_by_user_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, 'csv', $7, $8, $9, $10::jsonb, $11, $12)
           RETURNING *`,
          [
            tenantId,
            datasetId,
            snapshotId,
            version,
            stored.storageBackend,
            stored.storageKey,
            stored.checksumSha256,
            rowCount,
            stored.fileSizeBytes,
            JSON.stringify(schema),
            sourceSnapshotAt,
            options.uploadedByUserId
          ]
        );
        await client.query(
          `UPDATE datasets SET updated_at = now() WHERE tenant_id = $1 AND dataset_id = $2`,
          [tenantId, datasetId]
        );
        await AuditEventStore.createInTransaction(client, {
          tenantId,
          sessionId: null,
          userId: options.uploadedByUserId,
          type: "application.dataset_uploaded",
          payload: { datasetId, snapshotId, version, rowCount, checksumSha256: stored.checksumSha256 }
        });
        return mapSnapshot(ins.rows[0]!);
      });
    } catch (error) {
      if (error instanceof StoredFileCommitUnknownError) throw error;
      await this.storage.delete(stored.storageKey).catch(() => undefined);
      throw error;
    }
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
