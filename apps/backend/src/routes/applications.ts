import {withTenantScope} from "../lib/db.js";
import type {RequestLimitsInterface} from "../services/request-limits.js";
import {enforceRateLimit} from "../services/rate-limit-reply.js";
import {exportReport, askReport, reportTargets, linkReport, unlinkReport, projectReports, type ReportModel} from "../services/applications/report-actions.js";
import {
  ApplicationDetailResponseSchema,
  MaintenanceChangeSchema,
  PublicationReviewSchema,
  PublishedResultSchema,
  ProjectReportsSchema, ReportAnswerSchema, ReportQuestionSchema, ReportTargetsSchema, LinkReportSchema,
  SharedReportsSchema,
  ReportTasksSchema,
  ReaderReportSchema,
  PublicationHistorySchema,
  WithdrawalScopeSchema,
  WithdrawalImpactSchema,
  WithdrawPublicationSchema,
  PublicationTasksSchema,
  ReportLifecycleChangeSchema,
  ClosePublicationAudienceSchema,
  SubmitPublicationSchema,
  DecidePublicationSchema,
  GrantCandidatesSchema,
  permits,
  ApplicationErrorReportSchema,
  ApplicationOutputSchema,
  ApplicationReleaseSchema,
  ApplicationRunEventSchema,
  ApplicationRunSchema,
  ApplicationSchema,
  ApplicationTestCaseSchema,
  ApproveApplicationReleaseRequestSchema,
  AuthorApplicationFromSessionRequestSchema,
  AuthorApplicationFromSessionResponseSchema,
  ConvertErrorReportToTestCaseRequestSchema,
  CreateApplicationReleaseRequestSchema,
  CreateApplicationRequestSchema,
  CreateApplicationTestCaseRequestSchema,
  CreateDatasetRequestSchema,
  DatasetAccessGrantSchema,
  DatasetDetailResponseSchema,
  DatasetSchema,
  DatasetSnapshotSchema,
  DatasetSyncResponseSchema,
  ReportApplicationErrorRequestSchema,
  RunApplicationReleaseTestsResponseSchema,
  TriggerApplicationRunRequestSchema,
  type ApplicationExecutorKind,
  type DatasetDetailResponse,
  type DatasetRecord,
  UpdateDatasetSyncScheduleRequestSchema,
  UpsertDatasetGrantRequestSchema
} from "@cogniplane/shared-types";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import type { AppConfig } from "../config.js";
import { ensureUser } from "../lib/db.js";
import { apiError, notFoundError } from "../lib/http-errors.js";
import { isFileTooLargeError } from "../lib/multipart-errors.js";
import { requireRole } from "../lib/rbac.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import type { ApplicationAuthoringService } from "../services/applications/application-authoring.js";
import type { ApplicationStore, ReleaseApprovalActor } from "../services/applications/application-store.js";
import {
  buildPilotManifest,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL
} from "../services/applications/application-sql.js";
import type { RuntimeMcpServerRecord } from "../services/admin-config-records.js";
import type { ApplicationTestRunner } from "../services/applications/application-test-runner.js";
import {
  proxyDatasetMetadataScope,
  type DatasetIngestionService
} from "../services/applications/dataset-ingestion.js";
import type { DatasetStore } from "../services/applications/dataset-store.js";
import type { ApplicationActionStore } from "../services/applications/application-action-store.js";
import type { ApplicationTriggerStore } from "../services/applications/application-trigger-store.js";
import type { DataRouteControl } from "../services/data-route-control.js";
import type { ProxyToolMetadataCache } from "../services/mcp/proxy-tool-metadata-cache.js";
import { loadE2bSandboxClass } from "../services/runtime/e2b-sandbox.js";
import { ApplicationDomainError } from "../services/applications/application-errors.js";
import { handleDomainError } from "./application-domain-errors.js";
import { registerApplicationActionRoutes, registerApplicationTriggerRoutes } from "./application-events.js";

const datasetIdParams = z.object({ datasetId: z.string().min(1) });
const datasetGrantParams = z.object({ datasetId: z.string().min(1), userId: z.string().min(1) });
const applicationIdParams = z.object({ applicationId: z.string().min(1) });
const releaseParams = z.object({ applicationId: z.string().min(1), releaseId: z.string().min(1) });
const runParams = z.object({ applicationId: z.string().min(1), runId: z.string().min(1) });
const testCaseParams = z.object({ applicationId: z.string().min(1), testCaseId: z.string().min(1) });
const errorReportParams = z.object({ applicationId: z.string().min(1), reportId: z.string().min(1) });

const JsonCsvUploadSchema = z.object({
  csvText: z.string().min(1),
  sourceSnapshotAt: z.iso.datetime().optional()
});

function buildSamplePilotCsv(now: Date): string {
  const isoMinusHours = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  return [
    "ticket_id,title,status,assignee,updated_at",
    `TCK-101,Cannot export quarterly CSV from billing portal,open,alice,${isoMinusHours(260)}`,
    `TCK-102,SSO callback fails after IdP certificate rotation,open,bob,${isoMinusHours(190)}`,
    `TCK-103,Dark mode contrast adjustment on settings header,open,carol,${isoMinusHours(12)}`,
    `TCK-104,Reset MFA link expired during onboarding,closed,alice,${isoMinusHours(320)}`
  ].join("\n");
}

/**
 * A dataset without its connector settings. `staticArguments` and the cursors
 * can hold values of the source system, so only managers and data owners read them.
 */
function withoutSourceSettings(dataset: DatasetRecord): DatasetRecord {
  return { ...dataset, sourceConfig: null, lastCursor: null };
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

function isDatasetManager(viewer: { role: string }): boolean {
  return viewer.role === "owner" || viewer.role === "admin";
}

export type ApplicationRouteDeps = {
  availableExecutors?: () => Promise<ApplicationExecutorKind[]>;
  db: Parameters<typeof ensureUser>[0];
  datasets: DatasetStore;
  datasetIngestion?: Pick<DatasetIngestionService, "syncProxyMcpDataset">;
  mcpServers?: {
    getMcpServer(tenantId: string, serverId: string): Promise<RuntimeMcpServerRecord | null>;
  };
  proxyToolMetadataCache?: ProxyToolMetadataCache;
  applications: ApplicationStore;
  reportModel?: ReportModel | null;
  limits?: Pick<RequestLimitsInterface,"consumeRateLimit">;
  authoring?: Pick<ApplicationAuthoringService, "authorFromSession">;
  testRunner?: Pick<ApplicationTestRunner, "runReleaseTests">;
  triggers?: ApplicationTriggerStore;
  actions?: ApplicationActionStore;
  dataRoutes: DataRouteControl;
  config: Pick<
    AppConfig,
    "ARTIFACT_MAX_UPLOAD_BYTES" | "APPLICATION_APPROVER_COOLING_OFF_MS" | "E2B_API_KEY" | "E2B_NETWORK_REQUEST_TIMEOUT_MS"
  >;
};

export async function registerApplicationRoutes(
  app: FastifyInstance,
  deps: ApplicationRouteDeps
): Promise<void> {
  const viewerOf = (request: FastifyRequest) => ({
    userId: request.auth.userId,
    role: request.auth.role,
    securityVersion: request.auth.session?.securityVersion
  });

  const assertApplicationDatasetsReadable = async (
    request: FastifyRequest,
    applicationId: string,
    action: string,
    explicitReleaseId?: string | null
  ): Promise<void> => {
    if (typeof deps.datasets.assertReadableDatasets !== "function") return;
    const detail = await deps.applications.getApplicationDetail(request.auth.tenantId, applicationId);
    if (!detail) return;
    if (detail.application.builderDatasetId && (action === "run_events" || action === "run_output")) {
      const visible = await deps.applications.getApplicationDetail(request.auth.tenantId,applicationId,viewerOf(request));
      if (!visible) throw new ApplicationDomainError(404,"application_not_found","Application not found.");
    }
    const releases = explicitReleaseId
      ? detail.releases.filter((r) => r.releaseId === explicitReleaseId)
      : detail.releases;
    const datasetIds = releases.flatMap((r) => r.manifest.inputs.map((i) => i.datasetId));
    if (detail.application.builderDatasetId) datasetIds.push(detail.application.builderDatasetId);
    await deps.datasets.assertReadableDatasets(request.auth.tenantId, datasetIds, viewerOf(request), {
      action,
      applicationId
    });
  };

  const buildApprovalActor = (request: FastifyRequest, reply: FastifyReply): ReleaseApprovalActor => {
    return {
      userId: request.auth.userId,
      role: request.auth.role,
      securityVersion: request.auth.session?.securityVersion,
      coolingOffMs: deps.config.APPLICATION_APPROVER_COOLING_OFF_MS,
      authorizeDatasets: true,
      ownerNotice: (change) => deps.dataRoutes.ownerNotice(request, change),
      verifyStepUp: () => deps.dataRoutes.requireStepUpForAction(request, reply, "application.release_approve")
    };
  };

  if (deps.triggers) {
    registerApplicationTriggerRoutes(app, { db: deps.db, triggers: deps.triggers, dataRoutes: deps.dataRoutes });
  }
  if (deps.actions) {
    registerApplicationActionRoutes(app, {
      db: deps.db,
      actions: deps.actions,
      coolingOffMs: deps.config.APPLICATION_APPROVER_COOLING_OFF_MS
    });
  }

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

  app.get("/applications", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const applications = await deps.applications.listApplications(request.auth.tenantId, viewerOf(request));
    return reply.send({ applications: applications.map((a) => serialize(ApplicationSchema, a)) });
  });

  app.post("/applications", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const body = parseRequestInput(reply, CreateApplicationRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const created = await deps.applications.createApplication(request.auth.tenantId, body.value, request.auth.userId, request.auth.session?.securityVersion);
      return reply.code(201).send(serialize(ApplicationSchema, created));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  const reviewerOf = (request: FastifyRequest) => ({
    ...viewerOf(request),
    coolingOffMs: deps.config.APPLICATION_APPROVER_COOLING_OFF_MS
  });

  app.get("/report-tasks", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    try {
      const tasks = await deps.applications.reportTasks(request.auth.tenantId, viewerOf(request));
      return reply.send(serialize(ReportTasksSchema, tasks));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/reports", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    try {
      const reports = await deps.applications.sharedReports(request.auth.tenantId, viewerOf(request));
      return reply.send(serialize(SharedReportsSchema, reports));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  const reportParams = applicationIdParams.extend({ publicationId: z.string().min(1).optional() });
  const readReport = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, reportParams, request.params);
    if (!params.ok) return params.response;
    try {
      const report = await deps.applications.readerReport(
        request.auth.tenantId, viewerOf(request), params.value.applicationId, params.value.publicationId
      );
      return reply.send(serialize(ReaderReportSchema, report));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  };
  app.get("/reports/:applicationId", { exposeHeadRoute: false }, readReport);
  app.get("/reports/:applicationId/periods/:publicationId", { exposeHeadRoute: false }, readReport);

  const publicationParams = z.object({ publicationId: z.string().min(1) });
  app.post("/publications/:publicationId/questions", async (request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const params=parseRequestInput(reply,publicationParams,request.params);
    if(!params.ok)return params.response;
    const input=parseRequestInput(reply,ReportQuestionSchema,request.body);
    if(!input.ok)return input.response;
    const {tenantId,userId}=request.auth;
    if(await enforceRateLimit(request,reply,deps.limits,{resource:"message_turn",tenantId,userId},{failClosed:true}))return;
    try {
      const answer=await askReport(deps.db,tenantId,viewerOf(request),params.value.publicationId,input.value.question,deps.reportModel);
      return reply.send(serialize(ReportAnswerSchema,answer));
    }catch(error){return handleDomainError(reply,error);}
  });

  app.get("/publications/:publicationId/projects", async (request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const params=parseRequestInput(reply,publicationParams,request.params);
    if(!params.ok)return params.response;
    try{
      const targets=await withTenantScope(deps.db, request.auth.tenantId, client =>
        reportTargets(client,request.auth.tenantId,viewerOf(request),params.value.publicationId));
      return reply.send(serialize(ReportTargetsSchema,targets));
    }catch(error){return handleDomainError(reply,error);}
  });

  app.post("/publications/:publicationId/projects", async (request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const params=parseRequestInput(reply,publicationParams,request.params);
    if(!params.ok)return params.response;
    const input=parseRequestInput(reply,LinkReportSchema,request.body);
    if(!input.ok)return input.response;
    try{
      await withTenantScope(deps.db, request.auth.tenantId, client =>
        linkReport(client,request.auth.tenantId,viewerOf(request),params.value.publicationId,input.value));
      return reply.send(input.value);
    }catch(error){return handleDomainError(reply,error);}
  });

  app.delete("/projects/:projectId/reports/:publicationId",async (request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const params=parseRequestInput(reply,publicationParams.extend({projectId:z.string().min(1)}),request.params);
    if(!params.ok)return params.response;
    try{
      await withTenantScope(deps.db,request.auth.tenantId,client=>
        unlinkReport(client,request.auth.tenantId,viewerOf(request),params.value.publicationId,params.value.projectId));
      return reply.code(204).send();
    }catch(error){return handleDomainError(reply,error);}
  });

  app.get("/projects/:projectId/reports", async (request,reply)=>{
    reply.header("Cache-Control","private, no-store");
    const params=parseRequestInput(reply,z.object({projectId:z.string().min(1)}),request.params);
    if(!params.ok)return params.response;
    try{
      const reports=await withTenantScope(deps.db,request.auth.tenantId,client =>
        projectReports(client,request.auth.tenantId,viewerOf(request),params.value.projectId));
      return reply.send(serialize(ProjectReportsSchema,reports));
    }catch(error){return handleDomainError(reply,error);}
  });

  app.get("/publications/:publicationId/export", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, publicationParams, request.params);
    if (!params.ok) return params.response;
    try {
      const {tenantId,userId} = request.auth;
      if (await enforceRateLimit(request, reply, deps.limits, {resource:"resource_read",tenantId,userId}, {failClosed:true})) return;
      const csv = await withTenantScope(deps.db, request.auth.tenantId, client =>
        exportReport(client, request.auth.tenantId, viewerOf(request), params.value.publicationId));
      return reply.type("text/csv; charset=utf-8").header("Content-Disposition",'attachment; filename="report.csv"').send(csv);
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/publications/:publicationId", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, z.object({ publicationId: z.string().min(1) }), request.params);
    if (!params.ok) return params.response;
    try {
      const [result] = await deps.applications.readResults(request.auth.tenantId, viewerOf(request), params.value);
      return reply.send(serialize(PublishedResultSchema, result));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/reports/:applicationId/publications", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    try {
      const results = await deps.applications.readResults(request.auth.tenantId, viewerOf(request), params.value);
      return reply.send(serialize(PublicationHistorySchema, results));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/datasets/:datasetId/withdrawals/preview", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;
    const scope = parseRequestInput(reply, WithdrawalScopeSchema, request.body);
    if (!scope.ok) return scope.response;
    try {
      const impact = await deps.applications.withdrawalImpact(
        request.auth.tenantId, viewerOf(request), params.value.datasetId, scope.value
      );
      return reply.send(serialize(WithdrawalImpactSchema, impact));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/datasets/:datasetId/withdrawals", async (request, reply) => {
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, WithdrawPublicationSchema, request.body);
    if (!body.ok) return body.response;
    try {
      await deps.applications.withdrawPublication(
        request.auth.tenantId, viewerOf(request), params.value.datasetId, body.value
      );
      return reply.code(204).send();
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/publication-reviews", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    try {
      const tasks = await deps.applications.publicationTasks(request.auth.tenantId, reviewerOf(request));
      return reply.send(serialize(PublicationTasksSchema, tasks));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/applications/:applicationId/publication", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    try {
      const review = await deps.applications.getPublication(
        request.auth.tenantId,
        params.value.applicationId,
        reviewerOf(request)
      );
      return reply.send(serialize(PublicationReviewSchema, review));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/publication", async (request, reply) => {
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, SubmitPublicationSchema, request.body);
    if (!body.ok) return body.response;
    try {
      await deps.applications.submitPublication(
        request.auth.tenantId,
        params.value.applicationId,
        reviewerOf(request),
        body.value
      );
      return reply.code(204).send();
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/publication/lifecycle", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, ReportLifecycleChangeSchema, request.body);
    if (!body.ok) return body.response;
    if (!(await deps.dataRoutes.requireStepUp(request, reply, "POST /applications/:applicationId/publication/lifecycle"))) return;
    const { applicationId } = params.value;
    try {
      await deps.applications.changeReportLifecycle(
        request.auth.tenantId, applicationId, reviewerOf(request), body.value,
        deps.dataRoutes.ownerNotice(request, { setting: "report_lifecycle", applicationId, action: body.value.action })
      );
      return reply.code(204).send();
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/publication/close-audience", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, ClosePublicationAudienceSchema, request.body);
    if (!body.ok) return body.response;
    try {
      await deps.applications.closePublicationAudience(
        request.auth.tenantId,
        params.value.applicationId,
        reviewerOf(request),
        body.value
      );
      return reply.code(204).send();
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/publication/decisions", async (request, reply) => {
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, DecidePublicationSchema, request.body);
    if (!body.ok) return body.response;
    const proof = await deps.dataRoutes.publicationProof(request, reply, body.value.kind === "solo");
    if (!proof) return;
    const { applicationId } = params.value;
    try {
      await deps.applications.decidePublication(
        request.auth.tenantId,
        applicationId,
        reviewerOf(request),
        body.value,
        proof,
        deps.dataRoutes.ownerNotice(request, {
          setting: "application_publication",
          applicationId,
          revision: body.value.revision
        })
      );
      return reply.code(204).send();
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/maintenance", async (request, reply) => {
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, MaintenanceChangeSchema, request.body);
    if (!body.ok) return body.response;
    if (body.value.action !== "accept" && !requireRole(request, reply, "owner", "admin")) return;
    try {
      await deps.applications.updateMaintenance(request.auth.tenantId, params.value.applicationId, viewerOf(request), body.value);
      return reply.code(204).send();
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/pilot-seed", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const tenantId = request.auth.tenantId;
    const userId = request.auth.userId;
    const now = new Date();
    const viewer = viewerOf(request);

    try {
      // The sample release pins E2B. Check before creating its dataset.
      deps.applications.assertExecutorConfigured("e2b_duckdb");
      const existingDatasets = await deps.datasets.listDatasets(tenantId);
      let dataset = existingDatasets.find((d) => d.name === "Pilot Tickets (CSV)");
      if (dataset && typeof deps.datasets.assertReadableDatasets === "function") {
        await deps.datasets.assertReadableDatasets(tenantId, [dataset.datasetId], viewer, {
          action: "pilot_seed"
        });
      }
      if (!dataset) {
        dataset = await deps.datasets.createDataset(
          tenantId,
          {
            name: "Pilot Tickets (CSV)",
            description: "Organization support tickets imported by CSV for the 168h stale-ticket pilot.",
            maxFreshnessSeconds: 7 * 24 * 3600
          },
          userId,
          { securityVersion: viewer.securityVersion }
        );
      }
      if (!dataset.latestSnapshot) {
        await deps.datasets.uploadCsvSnapshot(
          tenantId,
          dataset.datasetId,
          Buffer.from(buildSamplePilotCsv(now), "utf8"),
          {
            sourceSnapshotAt: new Date(now.getTime() - 3_600_000),
            uploadedByUserId: userId,
            viewer
          }
        );
      }

      const existingApps = await deps.applications.listApplications(tenantId);
      const existingPilot = existingApps.find((a) => a.slug === "stale-open-tickets-168h");
      if (existingPilot) {
        await assertApplicationDatasetsReadable(request, existingPilot.applicationId, "pilot_seed");
      }
      const appRecord =
        existingPilot ??
        (await deps.applications.createApplication(
          tenantId,
          {
            slug: "stale-open-tickets-168h",
            name: "Stale Open Tickets (168h)",
            description: "Daily enterprise report of open tickets with no update for at least 168 hours.",
            scheduleCron: "0 8 * * *",
            scheduleTimezone: "UTC"
          },
          userId,
          viewer.securityVersion
        ));

      const currentDetail = await deps.applications.getApplicationDetail(tenantId, appRecord.applicationId, {
        userId,
        role: request.auth.role
      });
      if (!currentDetail || currentDetail.releases.length === 0) {
        const draft = await deps.applications.createDraftRelease(
          tenantId,
          appRecord.applicationId,
          {
            sqlQuery: PILOT_STALE_TICKETS_SQL,
            manifest: buildPilotManifest(dataset.datasetId),
            metricDefinition: PILOT_METRIC_DEFINITION
          },
          userId,
          viewer
        );
        await deps.applications.submitReleaseForApproval(tenantId, appRecord.applicationId, draft.releaseId, userId, viewer);
      } else if (currentDetail.releases.every((r) => r.status === "draft")) {
        await deps.applications.submitReleaseForApproval(
          tenantId,
          appRecord.applicationId,
          currentDetail.releases[0]!.releaseId,
          userId,
          viewer
        );
      }

      const detail = await deps.applications.getApplicationDetail(tenantId, appRecord.applicationId, {
        userId,
        role: request.auth.role
      });
      return reply.code(existingPilot ? 200 : 201).send(serialize(ApplicationDetailResponseSchema, detail!));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/applications/:applicationId", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    try {
      const detail = await deps.applications.getApplicationDetail(
        request.auth.tenantId,
        params.value.applicationId,
        viewerOf(request)
      );
      if (!detail) return reply.code(404).send(notFoundError("Application not found."));
      if (typeof deps.datasets.assertReadableDatasets === "function") {
        const datasetIds = detail.releases.flatMap((r) => r.manifest.inputs.map((i) => i.datasetId));
        await deps.datasets.assertReadableDatasets(request.auth.tenantId, datasetIds, viewerOf(request), {
          action: "application_detail",
          applicationId: params.value.applicationId
        });
      }
      if (detail.activeRelease && deps.availableExecutors) {
        const executors = await deps.availableExecutors();
        detail.executionAvailable = deps.applications.supportsRelease(detail.activeRelease, executors);
      }
      return reply.send(serialize(ApplicationDetailResponseSchema, detail));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/releases", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, CreateApplicationReleaseRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      if (typeof deps.datasets.assertReadableDatasets === "function") {
        await deps.datasets.assertReadableDatasets(
          request.auth.tenantId,
          body.value.manifest.inputs.map((inp) => inp.datasetId),
          viewerOf(request),
          { action: "release_create", applicationId: params.value.applicationId }
        );
      }
      const release = await deps.applications.createDraftRelease(
        request.auth.tenantId,
        params.value.applicationId,
        body.value,
        request.auth.userId,
        viewerOf(request)
      );
      return reply.code(201).send(serialize(ApplicationReleaseSchema, release));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/releases/:releaseId/submit", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, releaseParams, request.params);
    if (!params.ok) return params.response;
    try {
      await assertApplicationDatasetsReadable(
        request,
        params.value.applicationId,
        "release_submit",
        params.value.releaseId
      );
      const release = await deps.applications.submitReleaseForApproval(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.releaseId,
        request.auth.userId,
        viewerOf(request)
      );
      return reply.send(serialize(ApplicationReleaseSchema, release));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/releases/:releaseId/approve", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, releaseParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, ApproveApplicationReleaseRequestSchema, request.body ?? {});
    if (!body.ok) return body.response;
    try {
      const release = await deps.applications.approveRelease(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.releaseId,
        buildApprovalActor(request, reply),
        {
          note: body.value.note,
          expectedRevisionHash: body.value.expectedRevisionHash
        }
      );
      return reply.send(serialize(ApplicationReleaseSchema, release));
    } catch (error) {
      if (reply.sent) return;
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/releases/:releaseId/rollback", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, releaseParams, request.params);
    if (!params.ok) return params.response;
    try {
      const release = await deps.applications.rollbackRelease(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.releaseId,
        buildApprovalActor(request, reply)
      );
      return reply.send(serialize(ApplicationReleaseSchema, release));
    } catch (error) {
      if (reply.sent) return;
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/revoke-mandate", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    try {
      const { application, releasedSandboxes } = await deps.applications.revokeMandate(
        request.auth.tenantId,
        params.value.applicationId,
        {
          userId: request.auth.userId,
          role: request.auth.role,
          securityVersion: request.auth.session?.securityVersion,
          suspend: true,
          ownerNotice: (change) => deps.dataRoutes.ownerNotice(request, change)
        }
      );
      if (releasedSandboxes.length > 0) {
        const SandboxClass = deps.config.E2B_API_KEY ? await loadE2bSandboxClass().catch(() => null) : null;
        if (SandboxClass) {
          const results = await Promise.allSettled(
            releasedSandboxes.map((id) =>
              SandboxClass.kill(id, {
                apiKey: deps.config.E2B_API_KEY!,
                requestTimeoutMs: deps.config.E2B_NETWORK_REQUEST_TIMEOUT_MS
              })
            )
          );
          for (let i = 0; i < results.length; i += 1) {
            const res = results[i]!;
            if (res.status === "rejected") {
              const reason = res.reason instanceof Error ? res.reason.message : "Sandbox kill failed";
              await deps.applications.queueSandboxCleanup(request.auth.tenantId, releasedSandboxes[i]!, reason).catch(() => undefined);
            }
          }
        } else {
          for (const id of releasedSandboxes) {
            await deps.applications.queueSandboxCleanup(request.auth.tenantId, id, "E2B SDK unavailable during revocation").catch(() => undefined);
          }
        }
      }
      return reply.send(serialize(ApplicationSchema, application));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/runs", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, TriggerApplicationRunRequestSchema, request.body ?? {});
    if (!body.ok) return body.response;
    const isManager = request.auth.role === "owner" || request.auth.role === "admin";
    if (!isManager && (body.value.referenceTime !== undefined || body.value.timezone !== undefined)) {
      return reply.code(403).send(apiError("forbidden", "Only organization owners or admins can override run reference time or timezone."));
    }
    const referenceTime = body.value.referenceTime ? new Date(body.value.referenceTime) : undefined;
    if (referenceTime && referenceTime.getTime() > Date.now() + 60_000) {
      return reply.code(400).send(apiError("invalid_reference_time", "Run reference time cannot be in the future."));
    }
    try {
      const detail = await deps.applications.getApplicationDetail(request.auth.tenantId, params.value.applicationId, viewerOf(request));
      if (!isManager && !permits(detail?.application.access, "run")) {
        return reply.code(403).send(apiError("forbidden", "Only a maintainer or manager can run this application."));
      }
      if (detail?.activeRelease) {
        await assertApplicationDatasetsReadable(
          request,
          params.value.applicationId,
          "run_enqueue",
          detail.activeRelease.releaseId
        );
      }
      const run = await deps.applications.enqueueRun(request.auth.tenantId, params.value.applicationId, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: request.auth.userId,
        referenceTime,
        ...(body.value.internalOnly && { internalOnly: true }),
        ...(body.value.retryRunId ? { retryRunId: body.value.retryRunId } : {}),
        timezone: body.value.timezone,
        viewer: viewerOf(request)
      });
      return reply.code(202).send(serialize(ApplicationRunSchema, run));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/applications/:applicationId/runs/:runId/events", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, runParams, request.params);
    if (!params.ok) return params.response;
    try {
      const targetRun =
        typeof deps.applications.getRun === "function"
          ? await deps.applications.getRun(request.auth.tenantId, params.value.applicationId, params.value.runId)
          : undefined;
      if (targetRun === null) return reply.code(404).send(notFoundError("Application run not found."));
      await assertApplicationDatasetsReadable(
        request,
        params.value.applicationId,
        "run_events",
        targetRun?.releaseId ?? undefined
      );
      const events = await deps.applications.listRunEvents(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.runId
      );
      if (!events) return reply.code(404).send(notFoundError("Application run not found."));
      const isManager = request.auth.role === "owner" || request.auth.role === "admin";
      const visibleEvents = isManager
        ? events
        : events.map((ev) => ({
            ...ev,
            attributes: {}
          }));
      return reply.send({ events: visibleEvents.map((e) => serialize(ApplicationRunEventSchema, e)) });
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/applications/:applicationId/runs/:runId/output", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, runParams, request.params);
    if (!params.ok) return params.response;
    try {
      const output = await deps.applications.getRunOutput(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.runId
      );
      if (!output) return reply.code(404).send(notFoundError("Run output not found."));
      await assertApplicationDatasetsReadable(request, params.value.applicationId, "run_output", output.releaseId);
      return reply.send(serialize(ApplicationOutputSchema, output));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/error-reports", async (request, reply) => {
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, ReportApplicationErrorRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const report = await deps.applications.reportOutputError(
        request.auth.tenantId,
        params.value.applicationId,
        body.value,
        request.auth.userId,
        viewerOf(request)
      );
      return reply.code(201).send(serialize(ApplicationErrorReportSchema, report));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/from-session", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    if (!deps.authoring) {
      return reply.code(503).send(apiError("authoring_unavailable", "Application authoring service is not configured."));
    }
    const body = parseRequestInput(reply, AuthorApplicationFromSessionRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const result = await deps.authoring.authorFromSession(
        request.auth.tenantId,
        request.auth.userId,
        body.value,
        request.auth.session?.securityVersion
      );
      return reply.code(result.previewOnly ? 200 : 201).send(serialize(AuthorApplicationFromSessionResponseSchema, result));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/test-cases", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, CreateApplicationTestCaseRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      await assertApplicationDatasetsReadable(request, params.value.applicationId, "test_case_create");
      const created = await deps.applications.createTestCase(
        request.auth.tenantId,
        params.value.applicationId,
        {
          name: body.value.name,
          description: body.value.description,
          referenceTime: new Date(body.value.referenceTime),
          timezone: body.value.timezone,
          fixtureInputs: body.value.fixtureInputs,
          expectedColumns: body.value.expectedColumns,
          expectedRows: body.value.expectedRows
        },
        request.auth.userId,
        viewerOf(request)
      );
      return reply.code(201).send(serialize(ApplicationTestCaseSchema, created));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/test-cases/:testCaseId/erase-fixture", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, testCaseParams, request.params);
    if (!params.ok) return params.response;
    try {
      await assertApplicationDatasetsReadable(request, params.value.applicationId, "test_fixture_erase");
      const updated = await deps.applications.eraseTestFixture(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.testCaseId,
        request.auth.userId,
        viewerOf(request)
      );
      return reply.send(serialize(ApplicationTestCaseSchema, updated));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/error-reports/:reportId/convert-to-test-case", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, errorReportParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, ConvertErrorReportToTestCaseRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      await assertApplicationDatasetsReadable(request, params.value.applicationId, "error_report_convert");
      const created = await deps.applications.convertErrorReportToTestCase(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.reportId,
        {
          name: body.value.name,
          description: body.value.description,
          referenceTime: new Date(body.value.referenceTime),
          timezone: body.value.timezone,
          fixtureInputs: body.value.fixtureInputs,
          expectedColumns: body.value.expectedColumns,
          expectedRows: body.value.expectedRows
        },
        request.auth.userId,
        viewerOf(request)
      );
      return reply.code(201).send(serialize(ApplicationTestCaseSchema, created));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/releases/:releaseId/run-tests", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, releaseParams, request.params);
    if (!params.ok) return params.response;
    if (!deps.testRunner) {
      return reply.code(503).send(apiError("test_runner_unavailable", "Application test runner is not configured."));
    }
    try {
      await assertApplicationDatasetsReadable(request, params.value.applicationId, "test_run");
      const outcome = await deps.testRunner.runReleaseTests(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.releaseId,
        request.auth.userId,
        viewerOf(request)
      );
      return reply.send(
        serialize(RunApplicationReleaseTestsResponseSchema, {
          releaseId: outcome.release.releaseId,
          revisionHash: outcome.release.revisionHash,
          results: outcome.results
        })
      );
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });
}
