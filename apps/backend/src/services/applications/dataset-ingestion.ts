import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import type {
  DatasetPiiSummary,
  DatasetProxyMcpSourceConfig,
  DatasetSnapshotRecord,
  DatasetSyncRunRecord
} from "@cogniplane/shared-types";
import { z } from "zod";

import type { ForwardRpcLimits, McpRpcResponse } from "../../lib/mcp-upstream-client.js";
import { redactSecrets } from "../../lib/redact-secrets.js";
import type { RuntimeMcpServerRecord } from "../admin-config-records.js";
import { forwardSignedApplicationProxyRpc } from "../mcp/proxy-forward.js";
import type { ProxyToolMetadata, ProxyToolMetadataCache } from "../mcp/proxy-tool-metadata-cache.js";
import { PiiProtectionServiceError } from "../pii/pii-protection-service.js";
import { classifyAndNormalizeDatasetCsv, DatasetPiiBlockedError, type DatasetPiiProtectionDep } from "./dataset-pii.js";
import {
  DatasetNotFoundError,
  DatasetValidationError,
  type DatasetStore,
  parseCsvRecords
} from "./dataset-store.js";

const DEFAULT_MAX_ROWS_PER_SYNC = 50_000;
// Lets a sync read the maximum number of rows at the default page size (200).
const DEFAULT_MAX_PAGES_PER_SYNC = 250;
const DEFAULT_MAX_COLUMNS_PER_SYNC = 250;
const DEFAULT_LEASE_DURATION_MS = 5 * 60_000;
const DEFAULT_METADATA_TTL_MS = 5 * 60_000;
const MAX_SOURCE_CLOCK_SKEW_MS = 60_000;

const PUBLIC_SYNC_ERROR_MESSAGES: Record<string, string> = {
  invalid_source_config: "Dataset proxy MCP source configuration is invalid.",
  source_revoked: "Proxy MCP data source or Policy Center approval is revoked or unavailable.",
  invalid_source_server: "Configured MCP server is not a valid published organization proxy.",
  tool_not_read_only: "Configured proxy MCP ingestion tool is not annotated read-only.",
  sync_lease_lost: "Dataset sync lease expired or was preempted before completion.",
  upstream_rpc_error: "Proxy MCP upstream returned an RPC error during dataset sync.",
  upstream_tool_error: "Proxy MCP ingestion tool returned an error result.",
  invalid_sync_payload: "Proxy MCP tool response failed ingestion schema validation.",
  invalid_sync_cursor: "Proxy MCP pagination cursor failed monotonicity checks.",
  sync_page_limit_exceeded: "Proxy MCP sync exceeded the maximum page budget cleanly before finishing.",
  empty_sync_result: "Proxy MCP sync produced zero active records.",
  artifact_too_large: "Synced CSV snapshot exceeded maximum byte or dimension limits.",
  pii_upload_blocked: "Dataset sync was blocked by tenant PII protection policy.",
  file_too_large: "Synced CSV snapshot exceeds the PII scan size limit.",
  pii_transform_incomplete: "Synced data contains PII that cannot be completely redacted.",
  pii_service_unavailable: "PII protection service was unavailable during dataset sync.",
  sync_aborted: "Dataset sync was aborted cleanly.",
  sync_failed: "Proxy MCP dataset sync failed."
};

function publicSyncErrorMessage(code: string): string {
  return PUBLIC_SYNC_ERROR_MESSAGES[code] ?? PUBLIC_SYNC_ERROR_MESSAGES.sync_failed!;
}

const SyncToolPageSchema = z
  .object({
    records: z.array(z.record(z.string(), z.unknown())).optional(),
    rows: z.array(z.record(z.string(), z.unknown())).optional(),
    items: z.array(z.record(z.string(), z.unknown())).optional(),
    nextCursor: z.string().nullable().optional(),
    next_cursor: z.string().nullable().optional(),
    cursor: z.string().nullable().optional(),
    hasMore: z.boolean().optional(),
    has_more: z.boolean().optional(),
    sourceSnapshotAt: z.iso.datetime().optional(),
    source_snapshot_at: z.iso.datetime().optional()
  })
  .refine(
    (v) => v.records !== undefined || v.rows !== undefined || v.items !== undefined,
    { message: "Sync tool response must include records, rows, or items." }
  );

/** The public code of a failed PII check: the two that the source data causes, or an outage. */
function piiSyncErrorCode(error: PiiProtectionServiceError): string {
  return error.code === "file_too_large" || error.code === "pii_transform_incomplete"
    ? error.code
    : "pii_service_unavailable";
}

/** True when a new snapshot would repeat the content and the PII verdict of `snapshot`. */
function isSameSilverContent(
  snapshot: DatasetSnapshotRecord,
  silverCsv: Buffer,
  piiSummary: DatasetPiiSummary
): boolean {
  return (
    snapshot.qualityTier === "silver" &&
    snapshot.piiSummary?.piiDetected === piiSummary.piiDetected &&
    snapshot.piiSummary.action === piiSummary.action &&
    snapshot.checksumSha256 === createHash("sha256").update(silverCsv).digest("hex")
  );
}

/** A row by column name. No prototype: a column can have a name such as "constructor". */
function emptyRow(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

function serializeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/**
 * Serializes rows incrementally while enforcing the hard UTF-8 byte budget so
 * dense/sparse expansion never builds an unbounded string past `maxUploadBytes` (M5).
 */
function serializeBoundedCsvRows(
  headers: string[],
  rows: Map<string, Record<string, string>>,
  maxBytes: number
): string {
  const keys = [...rows.keys()].sort();
  const lines: string[] = [];
  const headerLine = headers.map(escapeCsvField).join(",");
  let totalBytes = Buffer.byteLength(headerLine, "utf8") + 1;
  if (totalBytes > maxBytes) {
    throw new DatasetIngestionError("artifact_too_large", "Synced CSV header exceeds maximum byte limit.");
  }
  lines.push(headerLine);

  for (const key of keys) {
    const row = rows.get(key)!;
    const line = headers.map((h) => escapeCsvField(row[h] ?? "")).join(",");
    totalBytes += Buffer.byteLength(line, "utf8") + 1;
    if (totalBytes > maxBytes) {
      throw new DatasetIngestionError("artifact_too_large", "Synced CSV snapshot exceeds maximum byte limit.");
    }
    lines.push(line);
  }
  return lines.join("\n") + "\n";
}

function isDeletedRecord(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    return trimmed.length > 0 && trimmed !== "false" && trimmed !== "0" && trimmed !== "null";
  }
  return false;
}

function parseMcpToolResult(rpcResponse: McpRpcResponse): z.infer<typeof SyncToolPageSchema> {
  if (rpcResponse.error) {
    throw new DatasetIngestionError("upstream_rpc_error", redactSecrets(rpcResponse.error.message));
  }
  const result = rpcResponse.result;
  if (!result || typeof result !== "object") {
    throw new DatasetIngestionError("invalid_sync_payload", "Proxy MCP sync tool returned an empty result.");
  }
  const recordResult = result as Record<string, unknown>;
  if (recordResult.isError === true) {
    throw new DatasetIngestionError("upstream_tool_error", "Proxy MCP sync tool returned an error result.");
  }
  let candidate: unknown = recordResult.structuredContent;
  if (!candidate && Array.isArray(recordResult.content)) {
    const textPart = recordResult.content.find(
      (part): part is { type: string; text: string } =>
        Boolean(
          part &&
            typeof part === "object" &&
            "type" in part &&
            (part as { type: unknown }).type === "text" &&
            "text" in part &&
            typeof (part as { text: unknown }).text === "string"
        )
    );
    if (textPart) {
      try {
        candidate = JSON.parse(textPart.text);
      } catch {
        throw new DatasetIngestionError("invalid_sync_payload", "Proxy MCP tool text output is not valid JSON.");
      }
    }
  }
  if (!candidate) {
    candidate = recordResult;
  }
  const parsed = SyncToolPageSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new DatasetIngestionError("invalid_sync_payload", "Proxy MCP sync payload failed schema validation.");
  }
  return parsed.data;
}

export class DatasetIngestionError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "DatasetIngestionError";
  }
}

export type DatasetIngestionDeps = {
  datasets: DatasetStore;
  mcpServers: {
    getMcpServer(tenantId: string, serverId: string): Promise<RuntimeMcpServerRecord | null>;
  };
  proxyToolMetadataCache: ProxyToolMetadataCache;
  piiProtection?: DatasetPiiProtectionDep;
  signingSecret: string;
  rpcLimits: ForwardRpcLimits;
  maxUploadBytes: number;
  maxPagesPerSync?: number;
  maxRowsPerSync?: number;
  maxColumnsPerSync?: number;
  leaseDurationMs?: number;
  metadataTtlMs?: number;
  dispatchRpc?: typeof forwardSignedApplicationProxyRpc;
  checkSyncAllowed: (input: {
    tenantId: string;
    datasetId: string;
    serverId: string;
    toolName: string;
    arguments: Record<string, unknown>;
  }) => Promise<{ allowed: boolean; reason?: string }>;
  logger?: { warn(meta: object, message: string): void };
};

export type SyncDatasetResult = {
  syncRun: DatasetSyncRunRecord;
  snapshot: DatasetSnapshotRecord | null;
};

/**
 * Trusted organization-owned ingestion service (Principle 13, Phase 2).
 * Verifies live proxy MCP server eligibility, read-only tool annotations, and
 * Policy Center admission before every RPC, tracks fenced leases and monotonic
 * cursors, reconciles upserts and deletes by `idColumn`, and applies bounded
 * Bronze -> Silver PII protection.
 */
export class DatasetIngestionService {
  constructor(private readonly deps: DatasetIngestionDeps) {}

  private async verifyLiveToolReadOnly(
    server: RuntimeMcpServerRecord,
    tenantId: string,
    datasetId: string,
    syncRunId: string,
    toolName: string,
    dispatch: typeof forwardSignedApplicationProxyRpc,
    signal?: AbortSignal
  ): Promise<void> {
    const cache = this.deps.proxyToolMetadataCache;
    if (!cache) {
      throw new DatasetIngestionError("source_revoked", "Proxy tool metadata verifier is not configured.");
    }
    const ttlMs = Math.max(1_000, this.deps.metadataTtlMs ?? DEFAULT_METADATA_TTL_MS);
    const scope = `org:${server.version}:${server.configHash}:${Math.floor(Date.now() / ttlMs)}`;
    if (cache.isReadOnly(tenantId, server.serverId, toolName, scope) === undefined) {
      let loadedListing = false;
      await cache.refreshMissing(
        tenantId,
        server.serverId,
        toolName,
        async () => {
          loadedListing = true;
          let cursor: string | null = null;
          let pageCount = 0;
          const maxListingPages = 20;
          const listingId = `sync-meta:${syncRunId}`;
          const seenMetaCursors = new Set<string>();
          const validatedPages: Array<{
            requestCursor: string | null;
            nextCursor: string | null;
            tools: ProxyToolMetadata[];
          }> = [];
          do {
            const rpcResp = await dispatch({
              server: {
                id: server.serverId,
                upstreamUrl: server.upstreamUrl,
                upstreamAuth: server.upstreamAuth
              },
              rpc: {
                jsonrpc: "2.0",
                id: `${syncRunId}:tools:${pageCount + 1}`,
                method: "tools/list",
                params: cursor ? { cursor } : {}
              },
              tenantId,
              applicationId: `dataset:${datasetId}`,
              runId: syncRunId,
              signingSecret: this.deps.signingSecret,
              limits: { ...this.deps.rpcLimits, signal: signal ?? this.deps.rpcLimits.signal }
            });
            if (rpcResp.error) {
              throw new DatasetIngestionError(
                "upstream_rpc_error",
                "Failed to refresh proxy MCP tool metadata via tools/list."
              );
            }
            if (!rpcResp.result || typeof rpcResp.result !== "object" || Array.isArray(rpcResp.result)) {
              throw new DatasetIngestionError(
                "upstream_rpc_error",
                "Proxy MCP tools/list returned an invalid result object."
              );
            }
            const resObj = rpcResp.result as { tools?: unknown; nextCursor?: unknown; _meta?: unknown };
            if (
              resObj._meta !== undefined &&
              (!resObj._meta || typeof resObj._meta !== "object" || Array.isArray(resObj._meta))
            ) {
              throw new DatasetIngestionError(
                "upstream_rpc_error",
                "Proxy MCP tools/list returned malformed result metadata."
              );
            }
            if (!Array.isArray(resObj.tools)) {
              throw new DatasetIngestionError(
                "upstream_rpc_error",
                "Proxy MCP tools/list response missing tools array."
              );
            }
            for (const entry of resObj.tools) {
              if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                throw new DatasetIngestionError(
                  "upstream_rpc_error",
                  "Proxy MCP tools/list returned a malformed tool entry."
                );
              }
              const candidate = entry as {
                name?: unknown;
                title?: unknown;
                description?: unknown;
                inputSchema?: unknown;
                annotations?: unknown;
                _meta?: unknown;
              };
              if (typeof candidate.name !== "string" || candidate.name.trim().length === 0) {
                throw new DatasetIngestionError(
                  "upstream_rpc_error",
                  "Proxy MCP tools/list returned a malformed tool name."
                );
              }
              if (candidate.title !== undefined && typeof candidate.title !== "string") {
                throw new DatasetIngestionError(
                  "upstream_rpc_error",
                  "Proxy MCP tools/list returned a malformed tool title."
                );
              }
              if (candidate.description !== undefined && typeof candidate.description !== "string") {
                throw new DatasetIngestionError(
                  "upstream_rpc_error",
                  "Proxy MCP tools/list returned a malformed tool description."
                );
              }
              if (
                candidate.inputSchema !== undefined &&
                (!candidate.inputSchema ||
                  typeof candidate.inputSchema !== "object" ||
                  Array.isArray(candidate.inputSchema))
              ) {
                throw new DatasetIngestionError(
                  "upstream_rpc_error",
                  "Proxy MCP tools/list returned a malformed tool inputSchema."
                );
              }
              if (candidate.annotations !== undefined) {
                if (
                  !candidate.annotations ||
                  typeof candidate.annotations !== "object" ||
                  Array.isArray(candidate.annotations)
                ) {
                  throw new DatasetIngestionError(
                    "upstream_rpc_error",
                    "Proxy MCP tools/list returned malformed tool annotations."
                  );
                }
                const ann = candidate.annotations as Record<string, unknown>;
                if (ann.title !== undefined && typeof ann.title !== "string") {
                  throw new DatasetIngestionError(
                    "upstream_rpc_error",
                    "Proxy MCP tools/list returned malformed annotation title."
                  );
                }
                for (const boolKey of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
                  if (ann[boolKey] !== undefined && typeof ann[boolKey] !== "boolean") {
                    throw new DatasetIngestionError(
                      "upstream_rpc_error",
                      `Proxy MCP tools/list returned malformed ${boolKey} annotation.`
                    );
                  }
                }
              }
              if (
                candidate._meta !== undefined &&
                (!candidate._meta || typeof candidate._meta !== "object" || Array.isArray(candidate._meta))
              ) {
                throw new DatasetIngestionError(
                  "upstream_rpc_error",
                  "Proxy MCP tools/list returned malformed tool metadata."
                );
              }
            }
            if (
              resObj.nextCursor !== undefined &&
              (typeof resObj.nextCursor !== "string" || resObj.nextCursor.trim().length === 0)
            ) {
              throw new DatasetIngestionError(
                "upstream_rpc_error",
                "Proxy MCP tools/list returned an invalid nextCursor value."
              );
            }
            const nextCursor = typeof resObj.nextCursor === "string" ? resObj.nextCursor : null;
            if (nextCursor !== null) {
              if (seenMetaCursors.has(nextCursor) || nextCursor === cursor) {
                throw new DatasetIngestionError(
                  "upstream_rpc_error",
                  "Proxy MCP tools/list pagination returned a non-advancing cursor."
                );
              }
              seenMetaCursors.add(nextCursor);
            }
            validatedPages.push({
              requestCursor: cursor,
              nextCursor,
              tools: resObj.tools as ProxyToolMetadata[]
            });
            cursor = nextCursor;
            pageCount += 1;
          } while (cursor !== null && pageCount < maxListingPages);
          if (cursor !== null) {
            throw new DatasetIngestionError(
              "upstream_rpc_error",
              "Proxy MCP tools/list exceeded maximum metadata page limit before completion."
            );
          }
          for (const page of validatedPages) {
            cache.recordToolsPage(tenantId, server.serverId, listingId, page, scope);
          }
        },
        scope
      );
      if (!loadedListing && cache.isReadOnly(tenantId, server.serverId, toolName, scope) === undefined) {
        throw new DatasetIngestionError(
          "upstream_rpc_error",
          "Proxy MCP tool metadata refresh is in cooldown after an upstream failure."
        );
      }
    }

    const readOnly = cache.isReadOnly(tenantId, server.serverId, toolName, scope);
    if (readOnly !== true) {
      throw new DatasetIngestionError(
        "tool_not_read_only",
        `Proxy MCP tool "${toolName}" is not marked readOnlyHint=true.`
      );
    }
  }

  private async verifyLiveOrganizationProxy(
    tenantId: string,
    datasetId: string,
    syncRunId: string,
    config: DatasetProxyMcpSourceConfig,
    toolArgs: Record<string, unknown>,
    dispatch: typeof forwardSignedApplicationProxyRpc,
    signal?: AbortSignal
  ): Promise<RuntimeMcpServerRecord> {
    const server = await this.deps.mcpServers.getMcpServer(tenantId, config.serverId);
    if (!server) {
      throw new DatasetIngestionError("source_revoked", "Configured proxy MCP server no longer exists.");
    }
    if (server.mode !== "proxy" || !server.upstreamUrl) {
      throw new DatasetIngestionError("invalid_source_server", "Configured MCP server is not a proxy server.");
    }
    if (server.credentialScope !== "organization") {
      throw new DatasetIngestionError("source_revoked", "Governed dataset sources must use organization-scoped credentials.");
    }
    if (!server.enabled || !server.isPublished) {
      throw new DatasetIngestionError("source_revoked", "Configured proxy MCP server is disabled or unpublished.");
    }

    await this.verifyLiveToolReadOnly(server, tenantId, datasetId, syncRunId, config.toolName, dispatch, signal);

    if (typeof this.deps.checkSyncAllowed !== "function") {
      throw new DatasetIngestionError("source_revoked", "Dataset sync policy guard is not configured.");
    }
    const policy = await this.deps.checkSyncAllowed({
      tenantId,
      datasetId,
      serverId: config.serverId,
      toolName: config.toolName,
      arguments: toolArgs
    });
    if (!policy.allowed) {
      throw new DatasetIngestionError("source_revoked", policy.reason ?? "Dataset sync blocked by policy.");
    }
    return server;
  }

  async syncProxyMcpDataset(
    tenantId: string,
    datasetId: string,
    options: { actorUserId?: string | null; signal?: AbortSignal; onlyIfDue?: boolean; leaseOwner?: string } = {}
  ): Promise<SyncDatasetResult | null> {
    const leaseDurationMs = this.deps.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    const started = await this.deps.datasets.startSyncRun(tenantId, datasetId, {
      onlyIfDue: options.onlyIfDue,
      leaseOwner: options.leaseOwner,
      leaseDurationMs
    });
    if (!started) {
      const existing = await this.deps.datasets.getDataset(tenantId, datasetId);
      if (!existing) throw new DatasetNotFoundError("Dataset not found.");
      throw new DatasetValidationError("Only proxy_mcp datasets can be synced.");
    }
    if ("skipped" in started && started.skipped) {
      return null;
    }

    const { dataset, syncRun } = started;
    const fencingToken = syncRun.fencingToken ?? 1;
    const config = dataset.sourceConfig;
    if (!config) {
      const failed = await this.deps.datasets.failSyncRun(tenantId, datasetId, syncRun.syncRunId, {
        status: "failed",
        fencingToken,
        errorCode: "invalid_source_config",
        errorMessage: publicSyncErrorMessage("invalid_source_config"),
        actorUserId: options.actorUserId ?? null
      });
      return { syncRun: failed, snapshot: null };
    }

    const dispatch = this.deps.dispatchRpc ?? forwardSignedApplicationProxyRpc;
    const maxPages = this.deps.maxPagesPerSync ?? DEFAULT_MAX_PAGES_PER_SYNC;
    const maxRows = this.deps.maxRowsPerSync ?? DEFAULT_MAX_ROWS_PER_SYNC;
    const maxCols = this.deps.maxColumnsPerSync ?? DEFAULT_MAX_COLUMNS_PER_SYNC;
    const headersOrder: string[] = [];
    const seenHeaders = new Set<string>();
    const rowsById = new Map<string, Record<string, string>>();
    const rowByteSizes = new Map<string, number>();
    let estimatedCsvBytes = 0;

    const renewLease = async (): Promise<void> => {
      if (!this.deps.datasets.renewSyncLease) return;
      const renewed = await this.deps.datasets.renewSyncLease(
        tenantId,
        datasetId,
        syncRun.syncRunId,
        fencingToken,
        leaseDurationMs
      );
      if (!renewed) {
        throw new DatasetIngestionError("sync_lease_lost", "Dataset sync lease expired or was preempted.");
      }
    };

    try {
      const existingSnapshot = await this.deps.datasets.getLatestSnapshot(tenantId, datasetId);
      if (existingSnapshot) {
        const existingBytes = await this.deps.datasets.readSnapshotBytes(existingSnapshot);
        const parsed = parseCsvRecords(existingBytes.toString("utf8"), { allowEmpty: true });
        for (const h of parsed.headers) {
          if (!seenHeaders.has(h)) {
            if (seenHeaders.size >= maxCols) {
              throw new DatasetIngestionError("artifact_too_large", "Synced CSV exceeds maximum column limit.");
            }
            seenHeaders.add(h);
            headersOrder.push(h);
          }
        }
        const idIdx = parsed.headers.indexOf(config.idColumn);
        if (idIdx >= 0) {
          for (const row of parsed.rows) {
            const key = (row[idIdx] ?? "").trim();
            if (!key) continue;
            const obj = emptyRow();
            let rowBytes = 1;
            for (let i = 0; i < parsed.headers.length; i += 1) {
              const cell = row[i] ?? "";
              obj[parsed.headers[i]!] = cell;
              rowBytes += Buffer.byteLength(cell, "utf8") + 1;
            }
            rowsById.set(key, obj);
            const prev = rowByteSizes.get(key) ?? 0;
            rowByteSizes.set(key, rowBytes);
            estimatedCsvBytes += rowBytes - prev;
          }
        }
      }

      if (!seenHeaders.has(config.idColumn)) {
        seenHeaders.add(config.idColumn);
        headersOrder.push(config.idColumn);
      }

      let cursor: string | null = syncRun.cursorBefore;
      const seenCursors = new Set<string>(cursor !== null && cursor.length > 0 ? [cursor] : []);
      let rowsUpserted = 0;
      let rowsDeleted = 0;
      let sourceSnapshotAt = new Date();
      let page = 0;
      let hasMore = true;

      while (hasMore && page < maxPages) {
        if (options.signal?.aborted) {
          throw new DatasetIngestionError("sync_aborted", "Dataset sync was aborted.");
        }
        if (page > 0) await renewLease();

        const toolArgs: Record<string, unknown> = {
          ...config.staticArguments,
          [config.limitParam]: config.pageSize
        };
        if (cursor !== null) {
          toolArgs[config.cursorParam] = cursor;
        }

        const server = await this.verifyLiveOrganizationProxy(
          tenantId,
          datasetId,
          syncRun.syncRunId,
          config,
          toolArgs,
          dispatch,
          options.signal
        );

        const rpcResponse = await dispatch({
          server: {
            id: server.serverId,
            upstreamUrl: server.upstreamUrl,
            upstreamAuth: server.upstreamAuth
          },
          rpc: {
            jsonrpc: "2.0",
            id: `${syncRun.syncRunId}:${page + 1}`,
            method: "tools/call",
            params: {
              name: config.toolName,
              arguments: toolArgs
            }
          },
          tenantId,
          applicationId: `dataset:${datasetId}`,
          runId: syncRun.syncRunId,
          signingSecret: this.deps.signingSecret,
          limits: {
            ...this.deps.rpcLimits,
            signal: options.signal ?? this.deps.rpcLimits.signal
          }
        });

        const parsedPage = parseMcpToolResult(rpcResponse);
        const records = parsedPage.records ?? parsedPage.rows ?? parsedPage.items ?? [];
        const rawSnapshotAt = parsedPage.sourceSnapshotAt ?? parsedPage.source_snapshot_at;
        if (rawSnapshotAt) {
          const dt = new Date(rawSnapshotAt);
          const now = Date.now();
          if (dt.getTime() > now + MAX_SOURCE_CLOCK_SKEW_MS) {
            throw new DatasetIngestionError("invalid_sync_payload", "Source snapshot timestamp is in the future.");
          }
          // Inside the clock skew: use the current time, so a run that starts now can read the snapshot.
          sourceSnapshotAt = new Date(Math.min(dt.getTime(), now));
        }

        for (const rec of records) {
          const rawId = Object.hasOwn(rec, config.idColumn) ? rec[config.idColumn] : undefined;
          const key = serializeCsvCell(rawId).trim();
          if (!key) {
            throw new DatasetIngestionError(
              "invalid_sync_payload",
              `Synced record is missing required idColumn "${config.idColumn}".`
            );
          }
          if (
            config.deletedColumn &&
            Object.hasOwn(rec, config.deletedColumn) &&
            isDeletedRecord(rec[config.deletedColumn])
          ) {
            if (rowsById.delete(key)) {
              estimatedCsvBytes -= rowByteSizes.get(key) ?? 0;
              rowByteSizes.delete(key);
              rowsDeleted += 1;
            }
            continue;
          }
          if (!rowsById.has(key) && rowsById.size >= maxRows) {
            throw new DatasetIngestionError("artifact_too_large", "Synced dataset exceeds maximum active row cap.");
          }
          const flat = emptyRow();
          let rowBytes = 1;
          for (const [col, val] of Object.entries(rec)) {
            if (config.deletedColumn && col === config.deletedColumn) continue;
            if (!seenHeaders.has(col)) {
              if (seenHeaders.size >= maxCols) {
                throw new DatasetIngestionError("artifact_too_large", "Synced CSV exceeds maximum column limit.");
              }
              seenHeaders.add(col);
              headersOrder.push(col);
            }
            const serialized = serializeCsvCell(val);
            flat[col] = serialized;
            rowBytes += Buffer.byteLength(serialized, "utf8") + 1;
          }
          const prevBytes = rowByteSizes.get(key) ?? 0;
          const nextEstimatedBytes = estimatedCsvBytes - prevBytes + rowBytes;
          if (nextEstimatedBytes > this.deps.maxUploadBytes) {
            throw new DatasetIngestionError("artifact_too_large", "Synced CSV snapshot exceeds maximum byte limit.");
          }
          estimatedCsvBytes = nextEstimatedBytes;
          rowByteSizes.set(key, rowBytes);
          rowsById.set(key, flat);
          rowsUpserted += 1;
        }

        const nextCursor =
          parsedPage.nextCursor !== undefined
            ? parsedPage.nextCursor
            : parsedPage.next_cursor !== undefined
              ? parsedPage.next_cursor
              : parsedPage.cursor !== undefined
                ? parsedPage.cursor
                : null;
        const explicitHasMore = parsedPage.hasMore ?? parsedPage.has_more;
        // Without hasMore, a new cursor means more data, whatever the page size:
        // a source can cap its pages below the requested size. An empty page or
        // a repeated cursor is the end.
        const wantsMore =
          explicitHasMore !== undefined
            ? explicitHasMore
            : records.length > 0 && Boolean(nextCursor) && nextCursor !== cursor;

        if (nextCursor !== null && nextCursor.length === 0) {
          throw new DatasetIngestionError(
            "invalid_sync_cursor",
            "Upstream returned an empty pagination cursor string."
          );
        }

        if (wantsMore) {
          if (!nextCursor || seenCursors.has(nextCursor)) {
            throw new DatasetIngestionError(
              "invalid_sync_cursor",
              "Upstream reported more pages without advancing a non-empty unique cursor."
            );
          }
        } else if (nextCursor !== null && nextCursor !== cursor && seenCursors.has(nextCursor)) {
          throw new DatasetIngestionError(
            "invalid_sync_cursor",
            "Upstream terminal page rewound cursor to an earlier position."
          );
        }

        if (nextCursor !== null) {
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        }
        hasMore = wantsMore;
        page += 1;
      }

      if (hasMore) {
        throw new DatasetIngestionError(
          "sync_page_limit_exceeded",
          `Proxy MCP dataset sync exceeded ${maxPages} pages with more data remaining.`
        );
      }

      if (existingSnapshot && rowsUpserted === 0 && rowsDeleted === 0) {
        const synced = await this.deps.datasets.finishSyncNoChanges(
          tenantId,
          datasetId,
          syncRun.syncRunId,
          cursor,
          config.syncIntervalSeconds,
          options.actorUserId ?? null,
          fencingToken,
          { snapshotId: existingSnapshot.snapshotId, sourceVerifiedAt: sourceSnapshotAt }
        );
        return { syncRun: synced, snapshot: null };
      }

      const authoritativeEmptyAfterDeletes = rowsById.size === 0 && Boolean(existingSnapshot) && rowsDeleted > 0;
      if (rowsById.size === 0 && !authoritativeEmptyAfterDeletes) {
        throw new DatasetIngestionError("empty_sync_result", "Synced proxy MCP source yielded zero active rows.");
      }

      const rawCsvText = serializeBoundedCsvRows(headersOrder, rowsById, this.deps.maxUploadBytes);

      await renewLease();
      const { silverCsvText, piiSummary } = await classifyAndNormalizeDatasetCsv({
        tenantId,
        csvText: rawCsvText,
        piiProtection: this.deps.piiProtection,
        enforcePolicy: true,
        protectedIdColumn: config.idColumn,
        signal: options.signal
      });

      const silverBuf = Buffer.from(silverCsvText, "utf8");
      if (silverBuf.byteLength > this.deps.maxUploadBytes) {
        throw new DatasetIngestionError(
          "artifact_too_large",
          "Normalized Silver CSV snapshot exceeds maximum upload byte limit."
        );
      }

      if (options.signal?.aborted) {
        throw new DatasetIngestionError("sync_aborted", "Dataset sync was aborted.");
      }
      if (existingSnapshot && isSameSilverContent(existingSnapshot, silverBuf, piiSummary)) {
        const synced = await this.deps.datasets.finishSyncNoChanges(
          tenantId,
          datasetId,
          syncRun.syncRunId,
          cursor,
          config.syncIntervalSeconds,
          options.actorUserId ?? null,
          fencingToken,
          {
            snapshotId: existingSnapshot.snapshotId,
            sourceVerifiedAt: sourceSnapshotAt,
            rowsUpserted,
            rowsDeleted,
            piiSummary
          }
        );
        return { syncRun: synced, snapshot: null };
      }

      await renewLease();
      const snapshot = await this.deps.datasets.uploadCsvSnapshot(tenantId, datasetId, silverBuf, {
        sourceSnapshotAt,
        uploadedByUserId: options.actorUserId ?? null,
        qualityTier: "silver",
        piiSummary,
        syncRunId: syncRun.syncRunId,
        fencingToken,
        cursorAfter: cursor,
        rowsUpserted,
        rowsDeleted,
        allowEmptyRows: authoritativeEmptyAfterDeletes,
        preserveSchema: authoritativeEmptyAfterDeletes ? existingSnapshot?.schema : undefined
      });

      const completedRun =
        (await this.deps.datasets.getSyncRun(tenantId, datasetId, syncRun.syncRunId)) ?? {
          ...syncRun,
          status: "succeeded" as const,
          cursorAfter: cursor,
          rowsUpserted,
          rowsDeleted,
          snapshotId: snapshot.snapshotId,
          piiSummary,
          finishedAt: new Date().toISOString()
        };
      return { syncRun: completedRun, snapshot };
    } catch (error) {
      const failSafely = async (payload: {
        status: "failed" | "revoked";
        fencingToken: number;
        errorCode: string;
        errorMessage: string;
        piiSummary?: DatasetPiiSummary | null;
        syncIntervalSeconds: number;
        actorUserId: string | null;
      }): Promise<DatasetSyncRunRecord> => {
        try {
          return await this.deps.datasets.failSyncRun(tenantId, datasetId, syncRun.syncRunId, payload);
        } catch (failErr) {
          if (failErr instanceof DatasetValidationError) {
            throw new DatasetIngestionError("sync_lease_lost", "Dataset sync lease expired or was preempted.");
          }
          throw failErr;
        }
      };

      if (error instanceof DatasetPiiBlockedError) {
        this.deps.logger?.warn({ tenantId, datasetId, blockReason: error.blockReason }, "proxy MCP dataset sync blocked by PII");
        const failed = await failSafely({
          status: "failed",
          fencingToken,
          errorCode: error.code,
          errorMessage: publicSyncErrorMessage(error.code),
          piiSummary: error.piiSummary,
          syncIntervalSeconds: config.syncIntervalSeconds,
          actorUserId: options.actorUserId ?? null
        });
        return { syncRun: failed, snapshot: null };
      }
      const code =
        error instanceof DatasetIngestionError && error.code === "sync_lease_lost"
          ? error.code
          : options.signal?.aborted
            ? "sync_aborted"
            : error instanceof DatasetIngestionError
              ? error.code
              : error instanceof PiiProtectionServiceError
                ? piiSyncErrorCode(error)
                : "sync_failed";
      const status = code === "source_revoked" || code === "tool_not_read_only" ? "revoked" : "failed";
      this.deps.logger?.warn(
        {
          tenantId,
          datasetId,
          errorCode: code,
          detail: redactSecrets(error instanceof Error ? error.message : String(error))
        },
        "proxy MCP dataset sync failed"
      );
      if (code === "sync_lease_lost") {
        throw error instanceof DatasetIngestionError
          ? error
          : new DatasetIngestionError("sync_lease_lost", "Dataset sync lease expired or was preempted.");
      }
      const failed = await failSafely({
        status,
        fencingToken,
        errorCode: code,
        errorMessage: publicSyncErrorMessage(code),
        syncIntervalSeconds: config.syncIntervalSeconds,
        actorUserId: options.actorUserId ?? null
      });
      return { syncRun: failed, snapshot: null };
    }
  }
}
