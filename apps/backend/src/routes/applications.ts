import {
  ApplicationDetailResponseSchema,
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
  DatasetSchema,
  DatasetSnapshotSchema,
  ReportApplicationErrorRequestSchema,
  RunApplicationReleaseTestsResponseSchema,
  TriggerApplicationRunRequestSchema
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
import {
  assertPiiSafeTestFixtures,
  type ApplicationAuthoringService
} from "../services/applications/application-authoring.js";
import {
  ApplicationDomainError,
  type ApplicationStore,
  type ReleaseApprovalActor
} from "../services/applications/application-store.js";
import {
  ApplicationSqlValidationError,
  buildPilotManifest,
  PILOT_METRIC_DEFINITION,
  PILOT_STALE_TICKETS_SQL
} from "../services/applications/application-sql.js";
import type { ApplicationTestRunner } from "../services/applications/application-test-runner.js";
import {
  CsvValidationError,
  DatasetNotFoundError,
  type DatasetStore
} from "../services/applications/dataset-store.js";
import type { DataRouteControl } from "../services/data-route-control.js";
import type { PiiProtectionService } from "../services/pii/pii-protection-service.js";
import { loadE2bSandboxClass } from "../services/runtime/e2b-sandbox.js";

const datasetIdParams = z.object({ datasetId: z.string().min(1) });
const applicationIdParams = z.object({ applicationId: z.string().min(1) });
const releaseParams = z.object({ applicationId: z.string().min(1), releaseId: z.string().min(1) });
const runParams = z.object({ applicationId: z.string().min(1), runId: z.string().min(1) });
const testCaseParams = z.object({ applicationId: z.string().min(1), testCaseId: z.string().min(1) });
const errorReportParams = z.object({ applicationId: z.string().min(1), reportId: z.string().min(1) });

const JsonCsvUploadSchema = z.object({
  csvText: z.string().min(1),
  sourceSnapshotAt: z.iso.datetime().optional()
});

function handleDomainError(reply: FastifyReply, error: unknown): unknown {
  if (error instanceof ApplicationDomainError) {
    return reply.code(error.statusCode).send(apiError(error.code, error.message));
  }
  if (error instanceof ApplicationSqlValidationError) {
    return reply.code(400).send(apiError(error.code, error.message));
  }
  if (error instanceof CsvValidationError) {
    return reply.code(400).send(apiError(error.code, error.message));
  }
  if (error instanceof DatasetNotFoundError) {
    return reply.code(404).send(apiError(error.code, error.message));
  }
  throw error;
}

function buildSamplePilotCsv(now: Date): string {
  const isoMinusHours = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  return [
    "ticket_id,title,status,assignee,updated_at",
    `TCK-101,Cannot export quarterly CSV from billing portal,open,alice@acme.test,${isoMinusHours(260)}`,
    `TCK-102,SSO callback fails after IdP certificate rotation,open,bob@acme.test,${isoMinusHours(190)}`,
    `TCK-103,Dark mode contrast adjustment on settings header,open,carol@acme.test,${isoMinusHours(12)}`,
    `TCK-104,Reset MFA link expired during onboarding,closed,alice@acme.test,${isoMinusHours(320)}`
  ].join("\n");
}

export type ApplicationRouteDeps = {
  db: Parameters<typeof ensureUser>[0];
  datasets: DatasetStore;
  applications: ApplicationStore;
  authoring?: Pick<ApplicationAuthoringService, "authorFromSession">;
  testRunner?: Pick<ApplicationTestRunner, "runReleaseTests">;
  dataRoutes: DataRouteControl;
  piiProtection?: Pick<PiiProtectionService, "evaluateText">;
  config: Pick<
    AppConfig,
    "ARTIFACT_MAX_UPLOAD_BYTES" | "APPLICATION_APPROVER_COOLING_OFF_MS" | "E2B_API_KEY" | "E2B_NETWORK_REQUEST_TIMEOUT_MS"
  >;
};

export async function registerApplicationRoutes(
  app: FastifyInstance,
  deps: ApplicationRouteDeps
): Promise<void> {
  const buildApprovalActor = (request: FastifyRequest, reply: FastifyReply): ReleaseApprovalActor => {
    let stepUpChecked = false;
    let stepUpResult = false;
    return {
      userId: request.auth.userId,
      role: request.auth.role,
      securityVersion: request.auth.session?.securityVersion,
      coolingOffMs: deps.config.APPLICATION_APPROVER_COOLING_OFF_MS,
      ownerNotice: (change) => deps.dataRoutes.ownerNotice(request, change),
      verifyLocalOrWorkOsStepUp: async () => {
        if (request.auth.session?.authSource === "workos") return "workos_blocked";
        if (!stepUpChecked) {
          stepUpChecked = true;
          stepUpResult = await deps.dataRoutes.requireStepUpForAction(request, reply, "application.release_approve");
        }
        return stepUpResult ? "ok" : "step_up_required";
      }
    };
  };

  app.get("/datasets", async (request, reply) => {
    const datasets = await deps.datasets.listDatasets(request.auth.tenantId);
    return reply.send({ datasets: datasets.map((d) => serialize(DatasetSchema, d)) });
  });

  app.post("/datasets", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const body = parseRequestInput(reply, CreateDatasetRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const dataset = await deps.datasets.createDataset(request.auth.tenantId, body.value, request.auth.userId);
      return reply.code(201).send(serialize(DatasetSchema, dataset));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/datasets/:datasetId/snapshots/csv", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, datasetIdParams, request.params);
    if (!params.ok) return params.response;

    try {
      let csvBuffer: Buffer;
      let sourceSnapshotAt: Date | undefined;

      if (request.isMultipart()) {
        const file = await request.file({ limits: { fileSize: deps.config.ARTIFACT_MAX_UPLOAD_BYTES } });
        if (!file) {
          return reply.code(400).send(apiError("missing_file", "A CSV file upload is required."));
        }
        csvBuffer = await file.toBuffer();
        const rawSnapshotAt = file.fields?.sourceSnapshotAt;
        if (rawSnapshotAt && !Array.isArray(rawSnapshotAt) && "value" in rawSnapshotAt && typeof rawSnapshotAt.value === "string") {
          const dt = new Date(rawSnapshotAt.value);
          if (!Number.isNaN(dt.getTime())) sourceSnapshotAt = dt;
        }
      } else {
        const body = parseRequestInput(reply, JsonCsvUploadSchema, request.body);
        if (!body.ok) return body.response;
        csvBuffer = Buffer.from(body.value.csvText, "utf8");
        if (csvBuffer.byteLength > deps.config.ARTIFACT_MAX_UPLOAD_BYTES) {
          return reply.code(413).send(apiError("artifact_too_large", "This file exceeds the upload size limit."));
        }
        if (body.value.sourceSnapshotAt) sourceSnapshotAt = new Date(body.value.sourceSnapshotAt);
      }

      if (sourceSnapshotAt && sourceSnapshotAt.getTime() > Date.now() + 60_000) {
        return reply.code(400).send(apiError("invalid_source_snapshot_at", "Source snapshot timestamp cannot be in the future."));
      }

      if (deps.piiProtection) {
        const piiEval = await deps.piiProtection.evaluateText({
          tenantId: request.auth.tenantId,
          text: csvBuffer.toString("utf8"),
          subject: { kind: "upload" }
        });
        if (piiEval.action === "block") {
          return reply.code(422).send(apiError("pii_upload_blocked", piiEval.blockReason));
        }
        if (piiEval.action === "transform") {
          csvBuffer = Buffer.from(piiEval.transformedText, "utf8");
        }
      }

      const snapshot = await deps.datasets.uploadCsvSnapshot(request.auth.tenantId, params.value.datasetId, csvBuffer, {
        sourceSnapshotAt,
        uploadedByUserId: request.auth.userId
      });
      return reply.code(201).send(serialize(DatasetSnapshotSchema, snapshot));
    } catch (error) {
      if (isFileTooLargeError(error)) {
        return reply.code(413).send(apiError("artifact_too_large", "This file exceeds the upload size limit."));
      }
      return handleDomainError(reply, error);
    }
  });

  app.get("/applications", async (request, reply) => {
    const applications = await deps.applications.listApplications(request.auth.tenantId);
    return reply.send({ applications: applications.map((a) => serialize(ApplicationSchema, a)) });
  });

  app.post("/applications", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const body = parseRequestInput(reply, CreateApplicationRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const created = await deps.applications.createApplication(request.auth.tenantId, body.value, request.auth.userId);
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

    const existingDatasets = await deps.datasets.listDatasets(tenantId);
    let dataset = existingDatasets.find((d) => d.name === "Pilot Tickets (CSV)");
    if (!dataset) {
      dataset = await deps.datasets.createDataset(
        tenantId,
        {
          name: "Pilot Tickets (CSV)",
          description: "Organization support tickets imported by CSV for the 168h stale-ticket pilot.",
          maxFreshnessSeconds: 7 * 24 * 3600
        },
        userId
      );
    }
    if (!dataset.latestSnapshot) {
      await deps.datasets.uploadCsvSnapshot(
        tenantId,
        dataset.datasetId,
        Buffer.from(buildSamplePilotCsv(now), "utf8"),
        {
          sourceSnapshotAt: new Date(now.getTime() - 3_600_000),
          uploadedByUserId: userId
        }
      );
    }

    const existingApps = await deps.applications.listApplications(tenantId);
    const existingPilot = existingApps.find((a) => a.slug === "stale-open-tickets-168h");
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
        userId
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
        userId
      );
      await deps.applications.submitReleaseForApproval(tenantId, appRecord.applicationId, draft.releaseId, userId);
    } else if (currentDetail.releases.every((r) => r.status === "draft")) {
      await deps.applications.submitReleaseForApproval(
        tenantId,
        appRecord.applicationId,
        currentDetail.releases[0]!.releaseId,
        userId
      );
    }

    const detail = await deps.applications.getApplicationDetail(tenantId, appRecord.applicationId, {
      userId,
      role: request.auth.role
    });
    return reply.code(existingPilot ? 200 : 201).send(serialize(ApplicationDetailResponseSchema, detail!));
  });

  app.get("/applications/:applicationId", async (request, reply) => {
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const detail = await deps.applications.getApplicationDetail(request.auth.tenantId, params.value.applicationId, {
      userId: request.auth.userId,
      role: request.auth.role
    });
    if (!detail) return reply.code(404).send(notFoundError("Application not found."));
    return reply.send(serialize(ApplicationDetailResponseSchema, detail));
  });

  app.post("/applications/:applicationId/releases", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, applicationIdParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, CreateApplicationReleaseRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const release = await deps.applications.createDraftRelease(
        request.auth.tenantId,
        params.value.applicationId,
        body.value,
        request.auth.userId
      );
      return reply.code(201).send(serialize(ApplicationReleaseSchema, release));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/releases/:releaseId/submit", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, releaseParams, request.params);
    if (!params.ok) return params.response;
    try {
      const release = await deps.applications.submitReleaseForApproval(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.releaseId,
        request.auth.userId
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
          suspend: true,
          ownerNotice: (change) => deps.dataRoutes.ownerNotice(request, change)
        }
      );
      if (releasedSandboxes.length > 0 && deps.config.E2B_API_KEY) {
        const SandboxClass = await loadE2bSandboxClass().catch(() => null);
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
      const run = await deps.applications.enqueueRun(request.auth.tenantId, params.value.applicationId, {
        triggerKind: "manual",
        humanPresence: true,
        initiatedByUserId: request.auth.userId,
        referenceTime,
        timezone: body.value.timezone
      });
      return reply.code(202).send(serialize(ApplicationRunSchema, run));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/applications/:applicationId/runs/:runId/events", async (request, reply) => {
    const params = parseRequestInput(reply, runParams, request.params);
    if (!params.ok) return params.response;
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
  });

  app.get("/applications/:applicationId/runs/:runId/output", async (request, reply) => {
    const params = parseRequestInput(reply, runParams, request.params);
    if (!params.ok) return params.response;
    const output = await deps.applications.getRunOutput(
      request.auth.tenantId,
      params.value.applicationId,
      params.value.runId
    );
    if (!output) return reply.code(404).send(notFoundError("Run output not found."));
    return reply.send(serialize(ApplicationOutputSchema, output));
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
        request.auth.userId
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
        body.value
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
      await assertPiiSafeTestFixtures(deps.piiProtection, request.auth.tenantId, [
        { fixtureInputs: body.value.fixtureInputs, expectedRows: body.value.expectedRows }
      ]);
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
        request.auth.userId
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
      const updated = await deps.applications.eraseTestFixture(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.testCaseId,
        request.auth.userId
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
      await assertPiiSafeTestFixtures(deps.piiProtection, request.auth.tenantId, [
        { fixtureInputs: body.value.fixtureInputs, expectedRows: body.value.expectedRows }
      ]);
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
        request.auth.userId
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
      const outcome = await deps.testRunner.runReleaseTests(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.releaseId,
        request.auth.userId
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
