import type { RequestLimitsInterface } from "../services/request-limits.js";
import type { ReportModel } from "../services/applications/report-actions.js";
import {
  ApplicationDetailResponseSchema,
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
  ReportApplicationErrorRequestSchema,
  RunApplicationReleaseTestsResponseSchema,
  TriggerApplicationRunRequestSchema,
  type ApplicationExecutorKind
} from "@cogniplane/shared-types";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import type { AppConfig } from "../config.js";
import { ensureUser } from "../lib/db.js";
import { apiError, notFoundError } from "../lib/http-errors.js";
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
import type { DatasetIngestionService } from "../services/applications/dataset-ingestion.js";
import type { DatasetStore } from "../services/applications/dataset-store.js";
import type { ApplicationActionStore } from "../services/applications/application-action-store.js";
import type { ApplicationTriggerStore } from "../services/applications/application-trigger-store.js";
import type { DataRouteControl } from "../services/data-route-control.js";
import type { ProxyToolMetadataCache } from "../services/mcp/proxy-tool-metadata-cache.js";
import { loadE2bSandboxClass } from "../services/runtime/e2b-sandbox.js";
import { ApplicationDomainError } from "../services/applications/application-errors.js";
import { handleDomainError } from "./application-domain-errors.js";
import { registerApplicationActionRoutes, registerApplicationTriggerRoutes } from "./application-events.js";
import { registerApplicationReportRoutes } from "./application-reports.js";
import { registerDatasetRoutes } from "./datasets.js";

const applicationIdParams = z.object({ applicationId: z.string().min(1) });
const releaseParams = z.object({ applicationId: z.string().min(1), releaseId: z.string().min(1) });
const runParams = z.object({ applicationId: z.string().min(1), runId: z.string().min(1) });
const testCaseParams = z.object({ applicationId: z.string().min(1), testCaseId: z.string().min(1) });
const errorReportParams = z.object({ applicationId: z.string().min(1), reportId: z.string().min(1) });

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

  registerDatasetRoutes(app, deps);
  registerApplicationReportRoutes(app, deps);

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
