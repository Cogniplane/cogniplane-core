import {
  CreateDatasetRequestSchema,
  DatasetAccessGrantSchema,
  DatasetDetailResponseSchema,
  DatasetSchema,
  DatasetSnapshotSchema,
  DatasetSyncResponseSchema,
  GrantCandidatesSchema,
  UpdateDatasetSyncScheduleRequestSchema,
  UpsertDatasetGrantRequestSchema,
  type DatasetDetailResponse,
  type DatasetRecord
} from "@cogniplane/shared-types";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import type { AppConfig } from "../config.js";
import { ensureUser } from "../lib/db.js";
import { apiError, notFoundError } from "../lib/http-errors.js";
import { isFileTooLargeError } from "../lib/multipart-errors.js";
import { requireRole } from "../lib/rbac.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import type { RuntimeMcpServerRecord } from "../services/admin-config-records.js";
import {
  proxyDatasetMetadataScope,
  type DatasetIngestionService
} from "../services/applications/dataset-ingestion.js";
import type { DatasetStore } from "../services/applications/dataset-store.js";
import type { DataRouteControl } from "../services/data-route-control.js";
import type { ProxyToolMetadataCache } from "../services/mcp/proxy-tool-metadata-cache.js";
import { handleDomainError } from "./application-domain-errors.js";

const datasetIdParams = z.object({ datasetId: z.string().min(1) });
const datasetGrantParams = z.object({ datasetId: z.string().min(1), userId: z.string().min(1) });

const JsonCsvUploadSchema = z.object({
  csvText: z.string().min(1),
  sourceSnapshotAt: z.iso.datetime().optional()
});

/**
 * A dataset without its connector settings. `staticArguments` and the cursors
 * can hold values of the source system, so only managers and data owners read them.
 */
function withoutSourceSettings(dataset: DatasetRecord): DatasetRecord {
  return { ...dataset, sourceConfig: null, lastCursor: null };
}

function isDatasetManager(viewer: { role: string }): boolean {
  return viewer.role === "owner" || viewer.role === "admin";
}

function visibleDatasetDetail(
  detail: DatasetDetailResponse,
  viewer: { userId: string; role: string }
): DatasetDetailResponse {
  const isDataOwner = detail.grants.some((g) => g.userId === viewer.userId && g.role === "data_owner");
  if (isDatasetManager(viewer) || isDataOwner) return detail;
  return {
    ...detail,
    dataset: withoutSourceSettings(detail.dataset),
    syncRuns: detail.syncRuns.map((run) => ({ ...run, cursorBefore: null, cursorAfter: null }))
  };
}

export type DatasetRouteDeps = {
  db: Parameters<typeof ensureUser>[0];
  datasets: DatasetStore;
  datasetIngestion?: Pick<DatasetIngestionService, "syncProxyMcpDataset">;
  mcpServers?: {
    getMcpServer(tenantId: string, serverId: string): Promise<RuntimeMcpServerRecord | null>;
  };
  proxyToolMetadataCache?: ProxyToolMetadataCache;
  dataRoutes: DataRouteControl;
  config: Pick<AppConfig, "ARTIFACT_MAX_UPLOAD_BYTES">;
};

export function registerDatasetRoutes(app: FastifyInstance, deps: DatasetRouteDeps): void {
  const viewerOf = (request: FastifyRequest) => ({
    userId: request.auth.userId,
    role: request.auth.role,
    securityVersion: request.auth.session?.securityVersion
  });

  app.get("/datasets", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const viewer = viewerOf(request);
    const datasets = await deps.datasets.listDatasets(request.auth.tenantId, viewer);
    const visible = isDatasetManager(viewer) ? datasets : datasets.map(withoutSourceSettings);
    return reply.send({ datasets: visible.map((d) => serialize(DatasetSchema, d)) });
  });

  app.get("/datasets/:datasetId", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;
    try {
      const detail = await deps.datasets.getDatasetDetail(
        request.auth.tenantId,
        params.value.datasetId,
        viewerOf(request)
      );
      if (!detail) return reply.code(404).send(notFoundError("Dataset not found."));
      return reply.send(serialize(DatasetDetailResponseSchema, visibleDatasetDetail(detail, viewerOf(request))));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/datasets", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const body = parseRequestInput(reply, CreateDatasetRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      if (body.value.sourceKind === "proxy_mcp") {
        if (!(await deps.dataRoutes.requireStepUpForAction(request, reply, "dataset.proxy_create"))) {
          return;
        }
        const cfg = body.value.sourceConfig!;
        if (deps.mcpServers) {
          const server = await deps.mcpServers.getMcpServer(request.auth.tenantId, cfg.serverId);
          if (!server) {
            return reply.code(400).send(apiError("invalid_source_server", "Configured proxy MCP server was not found."));
          }
          if (server.mode !== "proxy" || server.credentialScope !== "organization" || !server.enabled || !server.isPublished) {
            return reply.code(403).send(
              apiError("source_revoked", "Dataset ingestion requires an enabled, published organization-scoped proxy MCP server.")
            );
          }
          if (deps.proxyToolMetadataCache) {
            const cached = deps.proxyToolMetadataCache.isReadOnly(
              request.auth.tenantId,
              server.serverId,
              cfg.toolName,
              proxyDatasetMetadataScope(server)
            );
            if (cached === false) {
              return reply.code(403).send(
                apiError("tool_not_read_only", "Proxy MCP ingestion requires a tool annotated with readOnlyHint=true.")
              );
            }
          }
        }
      }

      const dataset = await deps.datasets.createDataset(request.auth.tenantId, body.value, request.auth.userId, {
        securityVersion: request.auth.session?.securityVersion,
        alsoInTransaction:
          body.value.sourceKind === "proxy_mcp"
            ? async (client, datasetId) => {
                const notice = deps.dataRoutes.ownerNotice(request, {
                  setting: "dataset_proxy",
                  datasetId,
                  serverId: body.value.sourceConfig!.serverId,
                  toolName: body.value.sourceConfig!.toolName,
                  change: "created"
                });
                if (notice) await notice(client);
              }
            : undefined
      });
      return reply.code(201).send(serialize(DatasetSchema, dataset));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/datasets/:datasetId/snapshots/csv", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;

    try {
      if (typeof deps.datasets.assertReadableDatasets === "function") {
        await deps.datasets.assertReadableDatasets(request.auth.tenantId, [params.value.datasetId], viewerOf(request), {
          action: "dataset_upload"
        });
      }
      let csvBuffer: Buffer;
      let sourceSnapshotAt: Date | undefined;

      if (request.isMultipart()) {
        // Consume all parts. A timestamp may follow the file.
        let contents: Buffer | undefined;
        for await (const part of request.parts({ limits: { fileSize: deps.config.ARTIFACT_MAX_UPLOAD_BYTES } })) {
          if (part.type === "file") {
            if (contents) return reply.code(400).send(apiError("invalid_file", "Upload one CSV file."));
            contents = Buffer.from((await part.toBuffer()).toString("utf8"), "utf8");
          } else if (part.fieldname === "sourceSnapshotAt") {
            const parsed = JsonCsvUploadSchema.shape.sourceSnapshotAt.safeParse(part.value);
            if (sourceSnapshotAt || !parsed.success || !parsed.data || part.valueTruncated)
              return reply.code(400).send(apiError("invalid_source_snapshot_at", "Supply one ISO source timestamp in UTC."));
            sourceSnapshotAt = new Date(parsed.data);
          }
        }
        if (!contents) return reply.code(400).send(apiError("missing_file", "A CSV file upload is required."));
        csvBuffer = contents;
      } else {
        const body = parseRequestInput(reply, JsonCsvUploadSchema, request.body);
        if (!body.ok) return body.response;
        csvBuffer = Buffer.from(body.value.csvText, "utf8");
        if (body.value.sourceSnapshotAt) sourceSnapshotAt = new Date(body.value.sourceSnapshotAt);
      }
      if (csvBuffer.byteLength > deps.config.ARTIFACT_MAX_UPLOAD_BYTES) {
        return reply.code(413).send(apiError("artifact_too_large", "This file exceeds the upload size limit."));
      }
      if (sourceSnapshotAt && sourceSnapshotAt.getTime() > Date.now() + 60_000) {
        return reply.code(400).send(apiError("invalid_source_snapshot_at", "Source snapshot timestamp cannot be in the future."));
      }

      const snapshot = await deps.datasets.uploadCsvSnapshot(request.auth.tenantId, params.value.datasetId, csvBuffer, {
        sourceSnapshotAt,
        uploadedByUserId: request.auth.userId,
        viewer: viewerOf(request)
      });
      return reply.code(201).send(serialize(DatasetSnapshotSchema, snapshot));
    } catch (error) {
      if (isFileTooLargeError(error)) {
        return reply.code(413).send(apiError("artifact_too_large", "This file exceeds the upload size limit."));
      }
      return handleDomainError(reply, error);
    }
  });

  app.post("/datasets/:datasetId/sync", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;
    if (!deps.datasetIngestion) {
      return reply.code(503).send(apiError("ingestion_unavailable", "Dataset ingestion service is not configured."));
    }
    try {
      if (typeof deps.datasets.assertReadableDatasets === "function") {
        await deps.datasets.assertReadableDatasets(request.auth.tenantId, [params.value.datasetId], viewerOf(request), {
          action: "dataset_sync"
        });
      }
      const outcome = await deps.datasetIngestion.syncProxyMcpDataset(request.auth.tenantId, params.value.datasetId, {
        actorUserId: request.auth.userId
      });
      if (!outcome) {
        return reply.code(409).send(apiError("sync_skipped", "Dataset sync could not be started."));
      }
      return reply.send(serialize(DatasetSyncResponseSchema, outcome));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.put("/datasets/:datasetId/sync-schedule", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, UpdateDatasetSyncScheduleRequestSchema, request.body);
    if (!body.ok) return body.response;
    const { syncEnabled } = body.value;
    try {
      if (syncEnabled && !(await deps.dataRoutes.requireStepUpForAction(request, reply, "dataset.sync_enable"))) {
        return;
      }
      const dataset = await deps.datasets.setSyncEnabled(
        request.auth.tenantId,
        params.value.datasetId,
        syncEnabled,
        viewerOf(request),
        {
          alsoInTransaction: async (client, before) => {
            if (!syncEnabled || !before.sourceConfig) return;
            const notice = deps.dataRoutes.ownerNotice(request, {
              setting: "dataset_proxy",
              datasetId: before.datasetId,
              serverId: before.sourceConfig.serverId,
              toolName: before.sourceConfig.toolName,
              change: "sync_enabled"
            });
            if (notice) await notice(client);
          }
        }
      );
      return reply.send(serialize(DatasetSchema, dataset));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/datasets/:datasetId/grant-candidates", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;
    try {
      const members = await deps.datasets.grantCandidates(request.auth.tenantId, params.value.datasetId, viewerOf(request));
      return reply.send(serialize(GrantCandidatesSchema, { members }));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/datasets/:datasetId/grants", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, UpsertDatasetGrantRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const grant = await deps.datasets.upsertDatasetGrant(
        request.auth.tenantId,
        params.value.datasetId,
        body.value,
        viewerOf(request)
      );
      return reply.send(serialize(DatasetAccessGrantSchema, grant));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.delete("/datasets/:datasetId/grants/:userId", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, datasetGrantParams, request.params);
    if (!params.ok) return params.response;
    try {
      const deleted = await deps.datasets.deleteDatasetGrant(
        request.auth.tenantId,
        params.value.datasetId,
        params.value.userId,
        viewerOf(request)
      );
      if (!deleted) return reply.code(404).send(notFoundError("Dataset access grant not found."));
      return reply.send({ deleted: true });
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });
}
