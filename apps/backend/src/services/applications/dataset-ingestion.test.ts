import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test, vi } from "vitest";
import type { DatasetRecord, DatasetSnapshotRecord, DatasetSyncRunRecord } from "@cogniplane/shared-types";

import { DatasetIngestionError, DatasetIngestionService } from "./dataset-ingestion.js";
import { PiiProtectionServiceError } from "../pii/pii-protection-service.js";
import { classifyAndNormalizeDatasetCsv, DatasetPiiBlockedError } from "./dataset-pii.js";
import { DatasetNotFoundError, DatasetValidationError, type DatasetStore } from "./dataset-store.js";
import type { RuntimeMcpServerRecord } from "../admin-config-records.js";
import { ProxyToolMetadataCache } from "../mcp/proxy-tool-metadata-cache.js";
import { forwardSignedApplicationProxyRpc } from "../mcp/proxy-forward.js";
import { verifyProxyHeaders } from "../../lib/mcp-proxy-signature.js";

function makeProxyDataset(overrides: Partial<DatasetRecord> = {}): DatasetRecord {
  return {
    datasetId: "ds-proxy-1",
    tenantId: "t-1",
    name: "CRM Tickets",
    description: "",
    sourceKind: "proxy_mcp",
    sensitivity: "standard",
    sourceConfig: {
      serverId: "mcp-1",
      toolName: "tickets.list",
      cursorParam: "cursor",
      limitParam: "limit",
      pageSize: 2,
      idColumn: "ticket_id",
      deletedColumn: "deleted",
      staticArguments: { filter: "open" },
      syncIntervalSeconds: 300
    },
    syncEnabled: true,
    syncIntervalSeconds: 300,
    lastCursor: null,
    lastSyncStatus: "idle",
    syncConsecutiveFailures: 0,
    maxFreshnessSeconds: 86_400,
    createdByUserId: "u-1",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    latestSnapshot: null,
    ...overrides
  };
}

function makeServer(overrides: Partial<RuntimeMcpServerRecord> = {}): RuntimeMcpServerRecord {
  return {
    serverId: "mcp-1",
    tenantId: "t-1",
    name: "Acme CRM",
    transport: "streamable_http",
    mode: "proxy",
    credentialScope: "organization",
    enabled: true,
    isPublished: true,
    version: 1,
    configHash: "cfg-1",
    upstreamUrl: "https://crm.example.test/mcp",
    upstreamAuth: null,
    toolCount: 3,
    tools: [],
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides
  } as RuntimeMcpServerRecord;
}

function makeAllowedMetaCache(server: RuntimeMcpServerRecord, toolName = "tickets.list", ttlMs = 5 * 60_000): ProxyToolMetadataCache {
  const cache = new ProxyToolMetadataCache();
  const bucket = Math.floor(Date.now() / ttlMs);
  const scope = `org:${server.version ?? 1}:${server.configHash ?? "cfg-1"}:${bucket}`;
  cache.recordToolsPage(
    "t-1",
    server.serverId,
    "seed",
    {
      requestCursor: null,
      nextCursor: null,
      tools: [{ name: toolName, annotations: { readOnlyHint: true } }]
    },
    scope
  );
  return cache;
}

const allowAllSync = vi.fn().mockResolvedValue({ allowed: true });

describe("DatasetIngestionService (Phase 2 proxy MCP)", () => {
  test("syncs incremental pages with v3 application principal, deduplicates upserts & tombstones, and writes Silver PII summary", async () => {
    let latestCsv = Buffer.from(
      "ticket_id,title,assignee\nTCK-1,Old title,alice@acme.test\nTCK-2,To delete,bob@acme.test\n",
      "utf8"
    );
    const existingSnap: DatasetSnapshotRecord = {
      snapshotId: "snap-0",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      version: 1,
      storageBackend: "local",
      storageKey: "tenants/t-1/datasets/ds-proxy-1/snap-0.csv",
      sourceFormat: "csv",
      qualityTier: "silver",
      piiSummary: null,
      checksumSha256: "0".repeat(64),
      rowCount: 2,
      fileSizeBytes: latestCsv.byteLength,
      schema: [
        { name: "ticket_id", type: "text" },
        { name: "title", type: "text" },
        { name: "assignee", type: "text" }
      ],
      sourceSnapshotAt: "2026-12-20T00:00:00.000Z",
      uploadedByUserId: "u-1",
      createdAt: "2026-12-20T00:00:00.000Z"
    };
    const runningRun: DatasetSyncRunRecord = {
      syncRunId: "sr-1",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      sourceKind: "proxy_mcp",
      status: "running",
      cursorBefore: "c-0",
      cursorAfter: null,
      rowsUpserted: 0,
      rowsDeleted: 0,
      snapshotId: null,
      piiSummary: null,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-12-20T01:00:00.000Z",
      finishedAt: null
    };

    let uploadedCsv = "";
    const datasets = {
      startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset({ lastCursor: "c-0" }), syncRun: runningRun }),
      getLatestSnapshot: vi.fn().mockResolvedValue(existingSnap),
      readSnapshotBytes: vi.fn().mockResolvedValue(latestCsv),
      uploadCsvSnapshot: vi.fn().mockImplementation(async (_t, _d, buf, opts) => {
        uploadedCsv = buf.toString("utf8");
        latestCsv = buf;
        return {
          ...existingSnap,
          snapshotId: "snap-1",
          version: 2,
          qualityTier: opts.qualityTier,
          piiSummary: opts.piiSummary,
          syncRunId: opts.syncRunId
        };
      }),
      getSyncRun: vi.fn().mockResolvedValue({ ...runningRun, status: "succeeded", cursorAfter: "c-2", snapshotId: "snap-1" }),
      failSyncRun: vi.fn()
    } as unknown as DatasetStore;

    const dispatchRpc = vi
      .fn()
      .mockResolvedValueOnce({
        jsonrpc: "2.0",
        id: "sr-1:1",
        result: {
          structuredContent: {
            records: [
              { ticket_id: "TCK-1", title: "Updated title", assignee: "alice@acme.test" },
              { ticket_id: "TCK-2", deleted: true }
            ],
            nextCursor: "c-1",
            hasMore: true,
            sourceSnapshotAt: "2026-12-20T01:00:00.000Z"
          }
        }
      })
      .mockResolvedValueOnce({
        jsonrpc: "2.0",
        id: "sr-1:2",
        result: {
          structuredContent: {
            records: [{ ticket_id: "TCK-3", title: "New item", assignee: "user-3" }],
            nextCursor: "c-2",
            hasMore: false
          }
        }
      });

    const piiProtection = {
      evaluateText: vi.fn().mockImplementation(async ({ text }) => ({
        action: "transform" as const,
        transformedText: text.replaceAll("alice@acme.test", "[REDACTED_EMAIL]"),
        findings: [{ entityType: "email" }]
      })),
      evaluateArtifact: vi.fn().mockResolvedValue({ action: "allow" as const })
    };

    const srv1 = makeServer();
    const service = new DatasetIngestionService({
      datasets,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv1) },
      proxyToolMetadataCache: makeAllowedMetaCache(srv1),
      checkSyncAllowed: allowAllSync,
      piiProtection: piiProtection as never,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc
    });

    const outcome = await service.syncProxyMcpDataset("t-1", "ds-proxy-1", { actorUserId: "u-1" });
    expect(outcome?.syncRun.status).toBe("succeeded");
    expect(dispatchRpc).toHaveBeenCalledTimes(2);
    expect(dispatchRpc.mock.calls[0]![0]).toMatchObject({
      tenantId: "t-1",
      applicationId: "dataset:ds-proxy-1",
      runId: "sr-1",
      rpc: { method: "tools/call", params: { name: "tickets.list", arguments: { filter: "open", limit: 2, cursor: "c-0" } } }
    });
    expect(dispatchRpc.mock.calls[1]![0].rpc.params.arguments.cursor).toBe("c-1");

    expect(uploadedCsv).toContain("TCK-1,Updated title,[REDACTED_EMAIL]");
    expect(uploadedCsv).toContain("TCK-3,New item,user-3");
    expect(uploadedCsv).not.toContain("TCK-2");
    expect(uploadedCsv).not.toContain("Old title");
    expect(datasets.uploadCsvSnapshot).toHaveBeenCalledWith(
      "t-1",
      "ds-proxy-1",
      expect.any(Buffer),
      expect.objectContaining({
        qualityTier: "silver",
        cursorAfter: "c-2",
        rowsUpserted: 2,
        rowsDeleted: 1,
        piiSummary: expect.objectContaining({
          piiDetected: true,
          action: "transform",
          previewStrategy: "head_tail_sampled"
        })
      })
    );
  });

  test("marks sync as revoked when proxy server is disabled or loses organization credential scope", async () => {
    const runningRun: DatasetSyncRunRecord = {
      syncRunId: "sr-2",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      sourceKind: "proxy_mcp",
      status: "running",
      cursorBefore: "c-0",
      cursorAfter: null,
      rowsUpserted: 0,
      rowsDeleted: 0,
      snapshotId: null,
      piiSummary: null,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-12-20T01:00:00.000Z",
      finishedAt: null
    };
    const datasets = {
      startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset({ lastCursor: "c-0" }), syncRun: runningRun }),
      getLatestSnapshot: vi.fn().mockResolvedValue(null),
      failSyncRun: vi.fn().mockResolvedValue({ ...runningRun, status: "revoked", errorCode: "source_revoked" })
    } as unknown as DatasetStore;

    const srv2 = makeServer({ credentialScope: "personal" });
    const service = new DatasetIngestionService({
      datasets,
      mcpServers: {
        getMcpServer: vi
          .fn()
          .mockResolvedValue(srv2)
      },
      proxyToolMetadataCache: makeAllowedMetaCache(srv2),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn()
    });

    const outcome = await service.syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(outcome?.syncRun.status).toBe("revoked");
    expect(datasets.failSyncRun).toHaveBeenCalledWith(
      "t-1",
      "ds-proxy-1",
      "sr-2",
      expect.objectContaining({ status: "revoked", errorCode: "source_revoked" })
    );
  });

  test("records pii_upload_blocked without overwriting last snapshot when PII policy blocks sync", async () => {
    const runningRun: DatasetSyncRunRecord = {
      syncRunId: "sr-3",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      sourceKind: "proxy_mcp",
      status: "running",
      cursorBefore: null,
      cursorAfter: null,
      rowsUpserted: 0,
      rowsDeleted: 0,
      snapshotId: null,
      piiSummary: null,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-12-20T01:00:00.000Z",
      finishedAt: null
    };
    const datasets = {
      startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset(), syncRun: runningRun }),
      getLatestSnapshot: vi.fn().mockResolvedValue(null),
      uploadCsvSnapshot: vi.fn(),
      failSyncRun: vi.fn().mockResolvedValue({ ...runningRun, status: "failed", errorCode: "pii_upload_blocked" })
    } as unknown as DatasetStore;

    const piiProtection = {
      evaluateText: vi.fn().mockResolvedValue({
        action: "block",
        blockReason: "Sensitive email addresses blocked",
        findings: [{ entityType: "email" }]
      })
    };

    const srv3 = makeServer();
    const service = new DatasetIngestionService({
      datasets,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv3) },
      proxyToolMetadataCache: makeAllowedMetaCache(srv3),
      checkSyncAllowed: allowAllSync,
      piiProtection: piiProtection as never,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-3:1",
        result: {
          structuredContent: {
            records: [{ ticket_id: "TCK-9", assignee: "blocked@acme.test" }],
            hasMore: false
          }
        }
      })
    });

    const outcome = await service.syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(outcome?.syncRun.status).toBe("failed");
    expect(datasets.uploadCsvSnapshot).not.toHaveBeenCalled();
    expect(datasets.failSyncRun).toHaveBeenCalledWith(
      "t-1",
      "ds-proxy-1",
      "sr-3",
      expect.objectContaining({ status: "failed", errorCode: DatasetPiiBlockedError.name === "Function" ? "pii_upload_blocked" : "pii_upload_blocked" })
    );
  });

  test("uses finishSyncNoChanges when incremental poll yields no upserts or deletes", async () => {
    const existingSnap: DatasetSnapshotRecord = {
      snapshotId: "snap-0",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      version: 1,
      storageBackend: "local",
      storageKey: "tenants/t-1/datasets/ds-proxy-1/snap-0.csv",
      sourceFormat: "csv",
      checksumSha256: "0".repeat(64),
      rowCount: 1,
      fileSizeBytes: 25,
      schema: [{ name: "ticket_id", type: "text" }],
      sourceSnapshotAt: "2026-12-20T00:00:00.000Z",
      uploadedByUserId: "u-1",
      createdAt: "2026-12-20T00:00:00.000Z"
    };
    const runningRun: DatasetSyncRunRecord = {
      syncRunId: "sr-4",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      sourceKind: "proxy_mcp",
      status: "running",
      cursorBefore: "c-2",
      cursorAfter: null,
      rowsUpserted: 0,
      rowsDeleted: 0,
      snapshotId: null,
      piiSummary: null,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-12-20T01:00:00.000Z",
      finishedAt: null
    };
    const datasets = {
      startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset({ lastCursor: "c-2" }), syncRun: runningRun }),
      getLatestSnapshot: vi.fn().mockResolvedValue(existingSnap),
      readSnapshotBytes: vi.fn().mockResolvedValue(Buffer.from("ticket_id\nTCK-1\n", "utf8")),
      finishSyncNoChanges: vi.fn().mockResolvedValue({ ...runningRun, status: "succeeded", cursorAfter: "c-3" }),
      uploadCsvSnapshot: vi.fn(),
      failSyncRun: vi.fn()
    } as unknown as DatasetStore;

    const srv4 = makeServer();
    const service = new DatasetIngestionService({
      datasets,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv4) },
      proxyToolMetadataCache: makeAllowedMetaCache(srv4),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-4:1",
        result: {
          structuredContent: {
            records: [],
            nextCursor: "c-3",
            hasMore: false
          }
        }
      })
    });

    const outcome = await service.syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(outcome?.snapshot).toBeNull();
    expect(datasets.uploadCsvSnapshot).not.toHaveBeenCalled();
    expect(datasets.finishSyncNoChanges).toHaveBeenCalledWith("t-1", "ds-proxy-1", "sr-4", "c-3", 300, null, 1, {
      snapshotId: "snap-0",
      sourceVerifiedAt: expect.any(Date)
    });
  });

  test("handles missing dataset, non-proxy dataset, missing idColumn, and empty first sync", async () => {
    const missingDatasets = {
      startSyncRun: vi.fn().mockResolvedValue(null),
      getDataset: vi.fn().mockResolvedValue(null)
    } as unknown as DatasetStore;
    const srv5 = makeServer();
    const baseDeps = {
      datasets: missingDatasets,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv5) },
      proxyToolMetadataCache: makeAllowedMetaCache(srv5),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024
    };
    await expect(new DatasetIngestionService(baseDeps).syncProxyMcpDataset("t-1", "missing")).rejects.toThrow(
      DatasetNotFoundError
    );

    const csvDatasets = {
      startSyncRun: vi.fn().mockResolvedValue(null),
      getDataset: vi.fn().mockResolvedValue(makeProxyDataset({ sourceKind: "csv_upload" }))
    } as unknown as DatasetStore;
    await expect(
      new DatasetIngestionService({ ...baseDeps, datasets: csvDatasets }).syncProxyMcpDataset("t-1", "ds-proxy-1")
    ).rejects.toThrow(DatasetValidationError);

    const runningRun: DatasetSyncRunRecord = {
      syncRunId: "sr-5",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      sourceKind: "proxy_mcp",
      status: "running",
      cursorBefore: null,
      cursorAfter: null,
      rowsUpserted: 0,
      rowsDeleted: 0,
      snapshotId: null,
      piiSummary: null,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-12-20T01:00:00.000Z",
      finishedAt: null
    };
    const errDatasets = {
      startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset(), syncRun: runningRun }),
      getLatestSnapshot: vi.fn().mockResolvedValue(null),
      failSyncRun: vi.fn().mockImplementation(async (_t, _d, _s, inp) => ({ ...runningRun, ...inp }))
    } as unknown as DatasetStore;

    const badIdSvc = new DatasetIngestionService({
      ...baseDeps,
      datasets: errDatasets,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-5:1",
        result: { structuredContent: { records: [{ title: "Missing ID" }], hasMore: false } }
      })
    });
    const badIdOutcome = await badIdSvc.syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(badIdOutcome?.syncRun.errorCode).toBe("invalid_sync_payload");

    const emptyOutcome = await new DatasetIngestionService({
      ...baseDeps,
      datasets: errDatasets,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-5:1",
        result: { structuredContent: { records: [], hasMore: false } }
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(emptyOutcome?.syncRun.errorCode).toBe("empty_sync_result");
    expect(DatasetIngestionError.name).toBe("DatasetIngestionError");
  });

  test("enforces readOnlyHint via ProxyToolMetadataCache, Policy Center admission, cursor/page bounds, sanitized errors, and idColumn PII invariants", async () => {
    const baseRun: DatasetSyncRunRecord = {
      syncRunId: "sr-sec",
      tenantId: "t-1",
      datasetId: "ds-proxy-1",
      sourceKind: "proxy_mcp",
      status: "running",
      fencingToken: 1,
      cursorBefore: null,
      cursorAfter: null,
      rowsUpserted: 0,
      rowsDeleted: 0,
      snapshotId: null,
      piiSummary: null,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-12-20T01:00:00.000Z",
      finishedAt: null
    };

    const failCalls: Array<Record<string, unknown>> = [];
    const makeDatasets = () =>
      ({
        startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset(), syncRun: baseRun }),
        getLatestSnapshot: vi.fn().mockResolvedValue(null),
        uploadCsvSnapshot: vi.fn().mockResolvedValue({ snapshotId: "snap-1" }),
        failSyncRun: vi.fn().mockImplementation(async (_t, _d, _s, inp) => {
          failCalls.push(inp);
          return { ...baseRun, ...inp };
        })
      }) as unknown as DatasetStore;

    const srv = makeServer();
    const allowCache = () => makeAllowedMetaCache(srv);

    // 1. Non-readOnly tool rejected via tools/list metadata refresh -> tool_not_read_only + revoked + sanitized error
    const cache = new ProxyToolMetadataCache();
    const mutatingRpc = vi.fn().mockResolvedValue({
      jsonrpc: "2.0",
      id: "sr-sec:tools:1",
      result: {
        tools: [{ name: "tickets.list", annotations: { readOnlyHint: false } }]
      }
    });
    const nonReadOnlyRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: cache,
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: mutatingRpc
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(nonReadOnlyRes?.syncRun.status).toBe("revoked");
    expect(nonReadOnlyRes?.syncRun.errorCode).toBe("tool_not_read_only");

    // 2. readOnlyHint: true passes cache check, then checkSyncAllowed denies -> source_revoked
    const allowMetaCache = new ProxyToolMetadataCache();
    const okToolsRpc = vi.fn().mockResolvedValue({
      jsonrpc: "2.0",
      id: "sr-sec:tools:1",
      result: {
        tools: [{ name: "tickets.list", annotations: { readOnlyHint: true } }]
      }
    });
    const blockedPolicyRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowMetaCache,
      checkSyncAllowed: vi.fn().mockResolvedValue({ allowed: false, reason: "Sensitive secret rule details" }),
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: okToolsRpc
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(blockedPolicyRes?.syncRun.status).toBe("revoked");
    expect(blockedPolicyRes?.syncRun.errorCode).toBe("source_revoked");
    expect(blockedPolicyRes?.syncRun.errorMessage).not.toContain("Sensitive secret");

    // 3. Missing records/rows/items array -> invalid_sync_payload
    const missingRecordsRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({ jsonrpc: "2.0", id: "1", result: { structuredContent: { ok: true } } })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(missingRecordsRes?.syncRun.errorCode).toBe("invalid_sync_payload");

    // 4. Repeated cursor while hasMore: true -> invalid_sync_cursor
    let pageCall = 0;
    const dupCursorRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockImplementation(async () => {
        pageCall += 1;
        return {
          jsonrpc: "2.0",
          id: String(pageCall),
          result: {
            structuredContent: {
              records: [{ ticket_id: `TCK-${pageCall}` }],
              nextCursor: "stuck-cursor",
              hasMore: true
            }
          }
        };
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(dupCursorRes?.syncRun.errorCode).toBe("invalid_sync_cursor");

    // 5. Page budget exceeded with hasMore: true -> sync_page_limit_exceeded
    let budgetPage = 0;
    const budgetExceededRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      maxPagesPerSync: 2,
      dispatchRpc: vi.fn().mockImplementation(async () => {
        budgetPage += 1;
        return {
          jsonrpc: "2.0",
          id: String(budgetPage),
          result: {
            structuredContent: {
              records: [{ ticket_id: `TCK-${budgetPage}` }],
              nextCursor: `cur-${budgetPage}`,
              hasMore: true
            }
          }
        };
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(budgetExceededRes?.syncRun.errorCode).toBe("sync_page_limit_exceeded");

    // 6. Sanitized errorMessage (M4) on upstream RPC & generic errors
    const leakedUpstream = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi
        .fn()
        .mockRejectedValue(new DatasetIngestionError("upstream_rpc_error", "internal token=secret_xyz host=10.0.0.5"))
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(leakedUpstream?.syncRun.errorCode).toBe("upstream_rpc_error");
    expect(leakedUpstream?.syncRun.errorMessage).not.toContain("secret_xyz");

    const genericUpstream = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockRejectedValue(new Error("internal token=secret_xyz host=10.0.0.5"))
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(genericUpstream?.syncRun.errorCode).toBe("sync_failed");
    expect(genericUpstream?.syncRun.errorMessage).not.toContain("secret_xyz");

    // 7. PII transform mutating idColumn fails closed with id_column_pii_conflict (H8)
    const idMutatedRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      piiProtection: {
        evaluateText: vi.fn().mockResolvedValue({
          action: "transform",
          transformedText: "ticket_id,assignee\n[REDACTED_EMAIL],ok\n",
          findings: [{ entityType: "email" }]
        })
      } as never,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "1",
        result: {
          structuredContent: {
            records: [{ ticket_id: "alice@acme.test", assignee: "ok" }],
            hasMore: false
          }
        }
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(idMutatedRes?.syncRun.errorCode).toBe("pii_upload_blocked");
    await expect(
      classifyAndNormalizeDatasetCsv({
        tenantId: "t-1",
        csvText: "ticket_id,assignee\nalice@acme.test,ok\n",
        protectedIdColumn: "ticket_id",
        piiProtection: {
          evaluateText: vi.fn().mockResolvedValue({
            action: "transform",
            transformedText: "ticket_id,assignee\n[REDACTED_EMAIL],ok\n",
            findings: [{ entityType: "email" }]
          })
        } as never
      })
    ).rejects.toMatchObject({ code: "pii_upload_blocked", blockReason: "id_column_pii_conflict" });

    // 8. Terminal cursor rewind (c0 -> c1 -> c0) and empty terminal cursor "" reject with invalid_sync_cursor (H5)
    let rewindPage = 0;
    const rewindRes = await new DatasetIngestionService({
      datasets: {
        ...makeDatasets(),
        startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset({ lastCursor: "c0" }), syncRun: { ...baseRun, cursorBefore: "c0" } })
      } as unknown as DatasetStore,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockImplementation(async () => {
        rewindPage += 1;
        return {
          jsonrpc: "2.0",
          id: String(rewindPage),
          result: {
            structuredContent:
              rewindPage === 1
                ? { records: [{ ticket_id: "TCK-1" }], nextCursor: "c1", hasMore: true }
                : { records: [{ ticket_id: "TCK-2" }], nextCursor: "c0", hasMore: false }
          }
        };
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(rewindRes?.syncRun.errorCode).toBe("invalid_sync_cursor");

    const emptyCursorRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "1",
        result: { structuredContent: { records: [{ ticket_id: "TCK-1" }], nextCursor: "", hasMore: false } }
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(emptyCursorRes?.syncRun.errorCode).toBe("invalid_sync_cursor");

    // 9. Deleting the last active record via tombstone publishes authoritative 0-row snapshot (allowEmptyRows: true)
    const emptyTombDatasets = {
      startSyncRun: vi.fn().mockResolvedValue({ dataset: makeProxyDataset({ lastCursor: "c1" }), syncRun: { ...baseRun, cursorBefore: "c1" } }),
      getLatestSnapshot: vi.fn().mockResolvedValue({ snapshotId: "snap-0" }),
      readSnapshotBytes: vi.fn().mockResolvedValue(Buffer.from("ticket_id,title\nTCK-1,Old\n", "utf8")),
      uploadCsvSnapshot: vi.fn().mockResolvedValue({ snapshotId: "snap-empty", rowCount: 0 }),
      getSyncRun: vi.fn().mockResolvedValue({ ...baseRun, status: "succeeded", rowsDeleted: 1, cursorAfter: "c2" }),
      failSyncRun: vi.fn()
    } as unknown as DatasetStore;
    const tombstoneEmptyOutcome = await new DatasetIngestionService({
      datasets: emptyTombDatasets,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: allowCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "1",
        result: { structuredContent: { records: [{ ticket_id: "TCK-1", deleted: true }], nextCursor: "c2", hasMore: false } }
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(tombstoneEmptyOutcome?.syncRun.status).toBe("succeeded");
    expect(emptyTombDatasets.uploadCsvSnapshot).toHaveBeenCalledWith(
      "t-1",
      "ds-proxy-1",
      expect.any(Buffer),
      expect.objectContaining({ allowEmptyRows: true, rowsDeleted: 1 })
    );

    // 10. Failed renewSyncLease mid-pagination aborts BEFORE next RPC with sync_lease_lost
    const lostLeaseDispatch = vi.fn().mockResolvedValueOnce({
      jsonrpc: "2.0",
      id: "1",
      result: { structuredContent: { records: [{ ticket_id: "TCK-1" }], nextCursor: "c1", hasMore: true } }
    });
    await expect(
      new DatasetIngestionService({
        datasets: {
          ...makeDatasets(),
          renewSyncLease: vi.fn().mockResolvedValue(false)
        } as unknown as DatasetStore,
        mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
        proxyToolMetadataCache: allowCache(),
        checkSyncAllowed: allowAllSync,
        signingSecret: "a".repeat(64),
        rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
        maxUploadBytes: 1024 * 1024,
        dispatchRpc: lostLeaseDispatch
      }).syncProxyMcpDataset("t-1", "ds-proxy-1")
    ).rejects.toMatchObject({ code: "sync_lease_lost" });
    expect(lostLeaseDispatch).toHaveBeenCalledTimes(1);

    // 11. Transient tools/list RPC error fails sync as upstream_rpc_error (failed), NEVER permanently revoking sync_enabled
    const freshCache = new ProxyToolMetadataCache();
    const rpcErrMetaRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: freshCache,
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-sec:tools:1",
        error: { code: -32000, message: "Upstream 503" }
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(rpcErrMetaRes?.syncRun.status).toBe("failed");
    expect(rpcErrMetaRes?.syncRun.errorCode).toBe("upstream_rpc_error");

    // 12. Incomplete 20-page tools/list listing with trailing nextCursor fails as upstream_rpc_error (never revoked)
    let pageCounter = 0;
    const exhaustedListingRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: new ProxyToolMetadataCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockImplementation(async () => {
        pageCounter += 1;
        return {
          jsonrpc: "2.0",
          id: `sr-sec:tools:${pageCounter}`,
          result: {
            tools: [{ name: `other_tool_${pageCounter}`, annotations: { readOnlyHint: true } }],
            nextCursor: `cursor-${pageCounter}`
          }
        };
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(pageCounter).toBe(20);
    expect(exhaustedListingRes?.syncRun.status).toBe("failed");
    expect(exhaustedListingRes?.syncRun.errorCode).toBe("upstream_rpc_error");

    // 13. Malformed tool entry or non-string nextCursor fails as upstream_rpc_error (never revoked)
    const malformedToolRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: new ProxyToolMetadataCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-sec:tools:1",
        result: {
          tools: [{ annotations: { readOnlyHint: true } }]
        }
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(malformedToolRes?.syncRun.status).toBe("failed");
    expect(malformedToolRes?.syncRun.errorCode).toBe("upstream_rpc_error");

    const invalidCursorTypeRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: new ProxyToolMetadataCache(),
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-sec:tools:1",
        result: {
          tools: [{ name: "other_tool", annotations: { readOnlyHint: true } }],
          nextCursor: 123
        }
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(invalidCursorTypeRes?.syncRun.status).toBe("failed");
    expect(invalidCursorTypeRes?.syncRun.errorCode).toBe("upstream_rpc_error");

    // 14. Empty tool name, non-boolean readOnlyHint, or empty continuation cursor fails as upstream_rpc_error
    for (const malformedResult of [
      { tools: [{ name: "  ", annotations: { readOnlyHint: true } }] },
      { tools: [{ name: "export_records", annotations: { readOnlyHint: "true" } }] },
      { tools: [{ name: "other_tool", annotations: { readOnlyHint: true } }], nextCursor: "" }
    ]) {
      const malformedRes = await new DatasetIngestionService({
        datasets: makeDatasets(),
        mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
        proxyToolMetadataCache: new ProxyToolMetadataCache(),
        checkSyncAllowed: allowAllSync,
        signingSecret: "a".repeat(64),
        rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
        maxUploadBytes: 1024 * 1024,
        dispatchRpc: vi.fn().mockResolvedValue({
          jsonrpc: "2.0",
          id: "sr-sec:tools:1",
          result: malformedResult
        })
      }).syncProxyMcpDataset("t-1", "ds-proxy-1");
      expect(malformedRes?.syncRun.status).toBe("failed");
      expect(malformedRes?.syncRun.errorCode).toBe("upstream_rpc_error");
    }

    // 15. Explicit null metadata fields (annotations/readOnlyHint/_meta/nextCursor) on page 1 or page 2
    //     fail as upstream_rpc_error with ZERO cache writes
    for (const nullMetaResult of [
      { tools: [{ name: "tickets.list", inputSchema: { type: "object" }, annotations: null }] },
      { tools: [{ name: "tickets.list", annotations: { readOnlyHint: null } }] },
      { tools: [{ name: "tickets.list", annotations: { readOnlyHint: true }, _meta: null }] },
      { tools: [{ name: "other_tool", annotations: { readOnlyHint: true } }], nextCursor: null },
      { tools: [{ name: "tickets.list", annotations: { readOnlyHint: true } }], _meta: null }
    ]) {
      const metaCache = new ProxyToolMetadataCache();
      const recordSpy = vi.spyOn(metaCache, "recordToolsPage");
      const nullRes = await new DatasetIngestionService({
        datasets: makeDatasets(),
        mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
        proxyToolMetadataCache: metaCache,
        checkSyncAllowed: allowAllSync,
        signingSecret: "a".repeat(64),
        rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
        maxUploadBytes: 1024 * 1024,
        dispatchRpc: vi.fn().mockResolvedValue({
          jsonrpc: "2.0",
          id: "sr-sec:tools:1",
          result: nullMetaResult
        })
      }).syncProxyMcpDataset("t-1", "ds-proxy-1");
      expect(nullRes?.syncRun.status).toBe("failed");
      expect(nullRes?.syncRun.errorCode).toBe("upstream_rpc_error");
      expect(recordSpy).not.toHaveBeenCalled();
    }

    const page2NullCache = new ProxyToolMetadataCache();
    const page2RecordSpy = vi.spyOn(page2NullCache, "recordToolsPage");
    let multiPageCall = 0;
    const page2NullRes = await new DatasetIngestionService({
      datasets: makeDatasets(),
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: page2NullCache,
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockImplementation(async () => {
        multiPageCall += 1;
        return {
          jsonrpc: "2.0",
          id: `sr-sec:tools:${multiPageCall}`,
          result:
            multiPageCall === 1
              ? { tools: [{ name: "other_tool", annotations: { readOnlyHint: true } }], nextCursor: "p2" }
              : { tools: [{ name: "tickets.list", annotations: null }], nextCursor: null }
        };
      })
    }).syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(multiPageCall).toBe(2);
    expect(page2NullRes?.syncRun.status).toBe("failed");
    expect(page2NullRes?.syncRun.errorCode).toBe("upstream_rpc_error");
    expect(page2RecordSpy).not.toHaveBeenCalled();

    expect(failCalls.length).toBeGreaterThanOrEqual(10);
  });

  test("applies CSV header PII classification when tombstone deletes empty the snapshot", async () => {
    const srv = makeServer();
    const metaCache = makeAllowedMetaCache(srv);
    const prevSnapshot: DatasetSnapshotRecord = {
      snapshotId: "snap-prev-empty",
      datasetId: "ds-proxy-1",
      tenantId: "t-1",
      version: 1,
      storageBackend: "local",
      storageKey: "tenants/t-1/datasets/ds-proxy-1/snap-prev-empty.csv",
      sourceFormat: "csv",
      rowCount: 1,
      fileSizeBytes: 32,
      checksumSha256: "0".repeat(64),
      schema: [
        { name: "ticket_id", type: "text" },
        { name: "note", type: "text" }
      ],
      qualityTier: "silver",
      piiSummary: {
        piiDetected: false,
        entityTypes: [],
        action: "allow",
        flaggedColumns: [],
        findingCount: 0,
        previewStrategy: "rules_only"
      },
      sourceSnapshotAt: "2026-04-11T00:00:00.000Z",
      uploadedByUserId: null,
      createdAt: "2026-04-11T00:00:00.000Z"
    };
    const dataset = makeProxyDataset({ latestSnapshot: prevSnapshot });
    const baseSyncRun: DatasetSyncRunRecord = {
      syncRunId: "sr-empty-hdr",
      datasetId: "ds-proxy-1",
      tenantId: "t-1",
      sourceKind: "proxy_mcp",
      status: "running",
      fencingToken: 1,
      leaseExpiresAt: "2026-04-12T00:05:00.000Z",
      cursorBefore: null,
      cursorAfter: null,
      rowsUpserted: 0,
      rowsDeleted: 0,
      snapshotId: null,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-04-12T00:00:00.000Z",
      finishedAt: null
    };
    const uploadMock = vi.fn().mockImplementation(async (_t, _d, _buf, opts) => ({
      ...prevSnapshot,
      snapshotId: "snap-empty-pii",
      version: 2,
      rowCount: 0,
      piiSummary: opts.piiSummary
    }));
    const dsStore = {
      getLatestSnapshot: vi.fn().mockResolvedValue(prevSnapshot),
      readSnapshotBytes: vi.fn().mockResolvedValue(Buffer.from("ticket_id,note\n1,ok\n", "utf8")),
      startSyncRun: vi.fn().mockResolvedValue({ dataset, syncRun: baseSyncRun }),
      finishSyncNoChanges: vi.fn(),
      failSyncRun: vi.fn().mockImplementation(async (_t, _d, id, payload) => ({
        ...baseSyncRun,
        syncRunId: id,
        status: payload.status,
        errorCode: payload.errorCode
      })),
      uploadCsvSnapshot: uploadMock,
      getSyncRun: vi.fn().mockResolvedValue({
        ...baseSyncRun,
        status: "succeeded"
      })
    } as unknown as DatasetStore;
    const allowAllSync = vi.fn().mockResolvedValue({ allowed: true, reason: null });

    const svc = new DatasetIngestionService({
      datasets: dsStore,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: metaCache,
      checkSyncAllowed: allowAllSync,
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-empty-hdr:1",
        result: {
          structuredContent: {
            records: [
              { ticket_id: "2", "jane@example.org": "hi" },
              { ticket_id: "1", deleted: true },
              { ticket_id: "2", deleted: true }
            ],
            hasMore: false
          }
        }
      })
    });
    const out = await svc.syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(out?.snapshot?.piiSummary?.piiDetected).toBe(true);
    expect(out?.snapshot?.piiSummary?.entityTypes).toContain("email");
    expect(uploadMock).toHaveBeenCalledTimes(1);

    const failSync = vi.fn().mockImplementation(async (_t, _d, id, payload) => ({
      ...baseSyncRun,
      syncRunId: id,
      status: payload.status,
      errorCode: payload.errorCode
    }));
    const strictUpload = vi.fn();
    const strictSvc = new DatasetIngestionService({
      datasets: {
        ...dsStore,
        failSyncRun: failSync,
        uploadCsvSnapshot: strictUpload
      } as unknown as DatasetStore,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(srv) },
      proxyToolMetadataCache: metaCache,
      checkSyncAllowed: allowAllSync,
      piiProtection: {
        evaluateText: vi.fn(),
        evaluateDatasetCsv: vi.fn().mockRejectedValue(
          Object.assign(new Error("CSV header row contains literal PII"), {
            name: "PiiProtectionServiceError",
            code: "pii_transform_incomplete"
          })
        )
      },
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc: vi.fn().mockResolvedValue({
        jsonrpc: "2.0",
        id: "sr-empty-hdr:1",
        result: {
          structuredContent: {
            records: [
              { ticket_id: "2", "jane@example.org": "hi" },
              { ticket_id: "1", deleted: true },
              { ticket_id: "2", deleted: true }
            ],
            hasMore: false
          }
        }
      })
    });
    const strictOut = await strictSvc.syncProxyMcpDataset("t-1", "ds-proxy-1");
    expect(strictOut?.syncRun.status).toBe("failed");
    expect(strictUpload).not.toHaveBeenCalled();
  });
});

describe("DatasetIngestionService page, time and content rules", () => {
  type Page = Record<string, unknown>;

  /** Runs one sync against `pages`, with `existingCsv` as the latest snapshot. */
  async function runSync(options: {
    pages: Page[];
    existingCsv?: string;
    config?: Partial<NonNullable<DatasetRecord["sourceConfig"]>>;
    evaluateDatasetCsv?: () => Promise<never>;
    signal?: AbortSignal;
    onPage?: () => void;
  }) {
    const base = makeProxyDataset();
    const dataset = makeProxyDataset({ sourceConfig: { ...base.sourceConfig!, ...options.config } });
    const run = {
      syncRunId: "sr", tenantId: "t-1", datasetId: "ds-proxy-1", sourceKind: "proxy_mcp", status: "running", fencingToken: 1,
      cursorBefore: null, cursorAfter: null, rowsUpserted: 0, rowsDeleted: 0, snapshotId: null, errorCode: null, errorMessage: null,
      startedAt: "2026-12-20T00:00:00.000Z", finishedAt: null
    } satisfies DatasetSyncRunRecord;
    const snapshot = options.existingCsv === undefined ? null : {
      snapshotId: "snap-0", qualityTier: "silver", schema: [],
      piiSummary: { piiDetected: false, entityTypes: [], action: "allow", flaggedColumns: [], findingCount: 0 },
      checksumSha256: createHash("sha256").update(options.existingCsv).digest("hex")
    };
    const uploaded: string[] = [];
    const datasets = {
      startSyncRun: vi.fn().mockResolvedValue({ dataset, syncRun: run }),
      getLatestSnapshot: vi.fn().mockResolvedValue(snapshot),
      readSnapshotBytes: vi.fn().mockResolvedValue(Buffer.from(options.existingCsv ?? "", "utf8")),
      renewSyncLease: vi.fn().mockResolvedValue(true),
      uploadCsvSnapshot: vi.fn().mockImplementation(async (_t, _d, csv: Buffer) => {
        uploaded.push(csv.toString("utf8"));
        return { snapshotId: "snap-1" };
      }),
      finishSyncNoChanges: vi.fn().mockResolvedValue({ ...run, status: "succeeded" }),
      getSyncRun: vi.fn().mockResolvedValue({ ...run, status: "succeeded" }),
      failSyncRun: vi.fn().mockImplementation(async (_t, _d, _s, input) => ({ ...run, ...input }))
    };
    const server = makeServer();
    const dispatchRpc = vi.fn();
    for (const page of options.pages) {
      dispatchRpc.mockImplementationOnce(async () => {
        options.onPage?.();
        options.signal?.throwIfAborted();
        return { jsonrpc: "2.0", id: "1", result: { structuredContent: page } };
      });
    }
    const outcome = await new DatasetIngestionService({
      datasets: datasets as unknown as DatasetStore,
      mcpServers: { getMcpServer: vi.fn().mockResolvedValue(server) },
      proxyToolMetadataCache: makeAllowedMetaCache(server),
      checkSyncAllowed: vi.fn().mockResolvedValue({ allowed: true }),
      ...(options.evaluateDatasetCsv
        ? { piiProtection: { evaluateText: vi.fn(), evaluateDatasetCsv: options.evaluateDatasetCsv } }
        : {}),
      signingSecret: "a".repeat(64),
      rpcLimits: { allowPrivateAddresses: false, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 },
      maxUploadBytes: 1024 * 1024,
      dispatchRpc
    }).syncProxyMcpDataset("t-1", "ds-proxy-1", { signal: options.signal });
    return { outcome, datasets, dispatchRpc, uploaded };
  }

  test("follows nextCursor without hasMore when the source caps pages below pageSize", async () => {
    const { dispatchRpc, uploaded, datasets } = await runSync({
      config: { pageSize: 500 },
      pages: [
        { records: [{ ticket_id: "A" }], nextCursor: "c-1" },
        { records: [{ ticket_id: "B" }], nextCursor: "c-2" },
        // The source repeats its last cursor when it has nothing more.
        { records: [], nextCursor: "c-2" }
      ]
    });
    expect(dispatchRpc).toHaveBeenCalledTimes(3);
    expect(uploaded).toEqual(["ticket_id\nA\nB\n"]);
    expect(datasets.uploadCsvSnapshot.mock.calls[0]![3]).toMatchObject({ cursorAfter: "c-2", rowsUpserted: 2 });
  });

  test("reads 50,000 rows in one sync at the default page size, and fails when more pages remain", async () => {
    const makePages = (last: Page) => Array.from({ length: 250 }, (_, page) => ({
      records: Array.from({ length: 200 }, (_row, row) => ({ ticket_id: `T${page * 200 + row}` })),
      nextCursor: `c-${page + 1}`,
      hasMore: true,
      ...(page === 249 ? last : {})
    }));
    const full = await runSync({ pages: makePages({ hasMore: false }) });
    expect(full.dispatchRpc).toHaveBeenCalledTimes(250);
    expect(full.datasets.uploadCsvSnapshot.mock.calls[0]![3]).toMatchObject({ cursorAfter: "c-250", rowsUpserted: 50_000 });

    const tooLong = await runSync({ pages: makePages({}) });
    expect(tooLong.outcome?.syncRun.errorCode).toBe("sync_page_limit_exceeded");
    expect(tooLong.uploaded).toEqual([]);
  });

  test("rejects a future source time and clamps one inside the clock skew", async () => {
    const future = await runSync({ pages: [{ records: [{ ticket_id: "A" }], hasMore: false, sourceSnapshotAt: "2099-01-01T00:00:00.000Z" }] });
    expect(future.outcome?.syncRun.errorCode).toBe("invalid_sync_payload");
    expect(future.uploaded).toEqual([]);

    const skewed = await runSync({
      pages: [{ records: [{ ticket_id: "A" }], hasMore: false, sourceSnapshotAt: new Date(Date.now() + 30_000).toISOString() }]
    });
    expect(skewed.datasets.uploadCsvSnapshot.mock.calls[0]![3].sourceSnapshotAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  test("records a check instead of a new snapshot when the content is identical", async () => {
    const pages = [{ records: [{ ticket_id: "A", state: "open" }], nextCursor: "c-9", hasMore: false }];
    const same = await runSync({ existingCsv: "ticket_id,state\nA,open\n", pages });
    expect(same.datasets.uploadCsvSnapshot).not.toHaveBeenCalled();
    expect(same.datasets.finishSyncNoChanges).toHaveBeenCalledWith(
      "t-1", "ds-proxy-1", "sr", "c-9", 300, null, 1,
      expect.objectContaining({ snapshotId: "snap-0", rowsUpserted: 1, rowsDeleted: 0 })
    );
    const changed = await runSync({ existingCsv: "ticket_id,state\nA,closed\n", pages });
    expect(changed.datasets.uploadCsvSnapshot).toHaveBeenCalledTimes(1);
  });

  test("gives a PII failure its own public code", async () => {
    const pages = [{ records: [{ ticket_id: "A" }], hasMore: false }];
    for (const [thrown, code] of [
      ["file_too_large", "file_too_large"],
      ["pii_transform_incomplete", "pii_transform_incomplete"],
      ["pii_timeout", "pii_service_unavailable"]
    ] as const) {
      const { outcome } = await runSync({
        pages,
        evaluateDatasetCsv: async () => { throw new PiiProtectionServiceError(thrown, "internal detail"); }
      });
      expect(outcome?.syncRun).toMatchObject({ status: "failed", errorCode: code });
      expect(outcome?.syncRun.errorMessage).not.toContain("internal detail");
    }
  });

  test("stores a sparse column named like an Object.prototype key", async () => {
    const { uploaded } = await runSync({
      pages: [{ records: [{ ticket_id: "A" }, { ticket_id: "B", constructor: "Acme" }], hasMore: false }]
    });
    expect(uploaded).toEqual(["ticket_id,constructor\nA,\nB,Acme\n"]);
  });

  test("reports sync_aborted when the worker stops during a request", async () => {
    const abort = new AbortController();
    const { outcome } = await runSync({
      signal: abort.signal, onPage: () => abort.abort(), pages: [{ records: [{ ticket_id: "A" }], hasMore: false }]
    });
    expect(outcome?.syncRun).toMatchObject({ status: "failed", errorCode: "sync_aborted" });
  });
});

describe("Bronze -> Silver PII classification and v3 proxy forwarding", () => {
  test("classifyAndNormalizeDatasetCsv covers rules-only, sampled evaluateArtifact block/findings, and non-enforced block", async () => {
    const rulesOnly = await classifyAndNormalizeDatasetCsv({
      tenantId: "t-1",
      csvText: "ticket_id,assignee\nTCK-1,alice@acme.test\n"
    });
    expect(rulesOnly.piiSummary.piiDetected).toBe(true);
    expect(rulesOnly.piiSummary.previewStrategy).toBe("rules_only");
    expect(rulesOnly.piiSummary.flaggedColumns).toEqual(["assignee"]);

    // A column name is a hint for its own column, not a value to find in other cells.
    const hinted = await classifyAndNormalizeDatasetCsv({
      tenantId: "t-1",
      csvText: "id,email,note\n1,none,the email bounced\n"
    });
    expect(hinted.piiSummary.flaggedColumns).toEqual(["email"]);

    // With the policy off, no preview was sampled.
    const policyOff = await classifyAndNormalizeDatasetCsv({
      tenantId: "t-1",
      csvText: "id\n1\n",
      piiProtection: { evaluateText: vi.fn(), evaluateDatasetCsv: vi.fn().mockResolvedValue({ action: "allow", reason: "disabled" }) }
    });
    expect(policyOff.piiSummary.previewStrategy).toBe("rules_only");

    const sampledBlocked = {
      evaluateText: vi.fn().mockResolvedValue({ action: "allow" as const, findings: [] }),
      evaluateArtifact: vi.fn().mockResolvedValue({
        action: "block" as const,
        blockReason: "email_late_row",
        findings: [{ entityType: "email", value: "late@acme.test" }]
      })
    };
    await expect(
      classifyAndNormalizeDatasetCsv({
        tenantId: "t-1",
        csvText: "ticket_id,assignee\nTCK-1,late@acme.test\n",
        piiProtection: sampledBlocked as never,
        enforcePolicy: true
      })
    ).rejects.toThrow(DatasetPiiBlockedError);

    const sampledReported = {
      evaluateText: vi.fn().mockResolvedValue({ action: "allow" as const, findings: [] }),
      evaluateArtifact: vi.fn().mockResolvedValue({
        action: "report" as const,
        findings: [{ entityType: "email", value: "late@acme.test" }]
      })
    };
    const reportedOut = await classifyAndNormalizeDatasetCsv({
      tenantId: "t-1",
      csvText: "ticket_id,assignee\nTCK-1,late@acme.test\n",
      piiProtection: sampledReported as never,
      enforcePolicy: true
    });
    expect(reportedOut.piiSummary.entityTypes).toContain("email");
    expect(reportedOut.piiSummary.flaggedColumns).toContain("assignee");

    const nonEnforcedBlock = await classifyAndNormalizeDatasetCsv({
      tenantId: "t-1",
      csvText: "ticket_id,assignee\nTCK-1,alice@acme.test\n",
      piiProtection: {
        evaluateText: vi.fn().mockResolvedValue({
          action: "block" as const,
          blockReason: "policy_block",
          findings: [{ entityType: "email", value: "alice@acme.test" }]
        })
      } as never,
      enforcePolicy: false
    });
    expect(nonEnforcedBlock.piiSummary.action).toBe("block");
  });

  test("forwardSignedApplicationProxyRpc rejects missing upstream and sends v3 signed RPC", async () => {
    expect(() =>
      forwardSignedApplicationProxyRpc({
        server: { id: "srv-1", upstreamUrl: null, upstreamAuth: null },
        rpc: { jsonrpc: "2.0", id: "1", method: "tools/list", params: {} },
        tenantId: "t-1",
        applicationId: "dataset:ds-1",
        runId: "sr-1",
        signingSecret: "a".repeat(64),
        limits: { allowPrivateAddresses: true, timeoutMs: 5_000, maxResponseBytes: 1024 }
      })
    ).toThrow("Proxy upstream is not configured");

    let seenHeaders: Record<string, string | string[] | undefined> = {};
    let seenBody = "";
    const server = http.createServer((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: "1", result: { ok: true } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const secret = "a".repeat(64);
      const res = await forwardSignedApplicationProxyRpc({
        server: { id: "srv-1", upstreamUrl: `http://127.0.0.1:${port}/mcp`, upstreamAuth: null },
        rpc: { jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "tickets.list", arguments: {} } },
        tenantId: "t-1",
        applicationId: "dataset:ds-1",
        releaseId: "rel-1",
        runId: "sr-1",
        signingSecret: secret,
        limits: { allowPrivateAddresses: true, timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 }
      });
      expect(res.result).toEqual({ ok: true });
      const { proxyServerSigningKey } = await import("../../lib/mcp-proxy-signature.js");
      const verified = verifyProxyHeaders(
        seenHeaders as Record<string, string>,
        seenBody,
        proxyServerSigningKey(secret, { tenantId: "t-1", serverId: "srv-1" }),
        { serverId: "srv-1", maxAgeMs: 60_000 }
      );
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.version).toBe("v3");
        expect(verified.principalType).toBe("application");
        expect(verified.applicationId).toBe("dataset:ds-1");
        expect(verified.releaseId).toBe("rel-1");
        expect(verified.runId).toBe("sr-1");
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
