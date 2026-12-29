import {
  ClosePublicationAudienceSchema,
  DecidePublicationSchema,
  LinkReportSchema,
  MaintenanceChangeSchema,
  ProjectReportsSchema,
  PublicationHistorySchema,
  PublicationReviewSchema,
  PublicationTasksSchema,
  PublishedResultSchema,
  ReaderReportSchema,
  ReportAnswerSchema,
  ReportLifecycleChangeSchema,
  ReportQuestionSchema,
  ReportTargetsSchema,
  ReportTasksSchema,
  SharedReportsSchema,
  SubmitPublicationSchema,
  WithdrawPublicationSchema,
  WithdrawalImpactSchema,
  WithdrawalScopeSchema
} from "@cogniplane/shared-types";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import type { AppConfig } from "../config.js";
import { withTenantScope } from "../lib/db.js";
import { requireRole } from "../lib/rbac.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import type { ApplicationStore } from "../services/applications/application-store.js";
import {
  askReport,
  exportReport,
  linkReport,
  projectReports,
  reportTargets,
  unlinkReport,
  type ReportModel
} from "../services/applications/report-actions.js";
import type { DataRouteControl } from "../services/data-route-control.js";
import { enforceRateLimit } from "../services/rate-limit-reply.js";
import type { RequestLimitsInterface } from "../services/request-limits.js";
import { handleDomainError } from "./application-domain-errors.js";

const datasetIdParams = z.object({ datasetId: z.string().min(1) });
const applicationIdParams = z.object({ applicationId: z.string().min(1) });
const publicationParams = z.object({ publicationId: z.string().min(1) });

export type ApplicationReportRouteDeps = {
  db: Parameters<typeof withTenantScope>[0];
  applications: ApplicationStore;
  reportModel?: ReportModel | null;
  limits?: Pick<RequestLimitsInterface, "consumeRateLimit">;
  dataRoutes: DataRouteControl;
  config: Pick<AppConfig, "APPLICATION_APPROVER_COOLING_OFF_MS">;
};

export function registerApplicationReportRoutes(
  app: FastifyInstance,
  deps: ApplicationReportRouteDeps
): void {
  const viewerOf = (request: FastifyRequest) => ({
    userId: request.auth.userId,
    role: request.auth.role,
    securityVersion: request.auth.session?.securityVersion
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

  app.post("/publications/:publicationId/questions", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, publicationParams, request.params);
    if (!params.ok) return params.response;
    const input = parseRequestInput(reply, ReportQuestionSchema, request.body);
    if (!input.ok) return input.response;
    const { tenantId, userId } = request.auth;
    if (await enforceRateLimit(request, reply, deps.limits, { resource: "message_turn", tenantId, userId }, { failClosed: true })) return;
    try {
      const answer = await askReport(deps.db, tenantId, viewerOf(request), params.value.publicationId, input.value.question, deps.reportModel);
      return reply.send(serialize(ReportAnswerSchema, answer));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/publications/:publicationId/projects", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, publicationParams, request.params);
    if (!params.ok) return params.response;
    try {
      const targets = await withTenantScope(deps.db, request.auth.tenantId, (client) =>
        reportTargets(client, request.auth.tenantId, viewerOf(request), params.value.publicationId));
      return reply.send(serialize(ReportTargetsSchema, targets));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/publications/:publicationId/projects", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, publicationParams, request.params);
    if (!params.ok) return params.response;
    const input = parseRequestInput(reply, LinkReportSchema, request.body);
    if (!input.ok) return input.response;
    try {
      await withTenantScope(deps.db, request.auth.tenantId, (client) =>
        linkReport(client, request.auth.tenantId, viewerOf(request), params.value.publicationId, input.value));
      return reply.send(input.value);
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.delete("/projects/:projectId/reports/:publicationId", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, publicationParams.extend({ projectId: z.string().min(1) }), request.params);
    if (!params.ok) return params.response;
    try {
      await withTenantScope(deps.db, request.auth.tenantId, (client) =>
        unlinkReport(client, request.auth.tenantId, viewerOf(request), params.value.publicationId, params.value.projectId));
      return reply.code(204).send();
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/projects/:projectId/reports", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, z.object({ projectId: z.string().min(1) }), request.params);
    if (!params.ok) return params.response;
    try {
      const reports = await withTenantScope(deps.db, request.auth.tenantId, (client) =>
        projectReports(client, request.auth.tenantId, viewerOf(request), params.value.projectId));
      return reply.send(serialize(ProjectReportsSchema, reports));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/publications/:publicationId/export", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, publicationParams, request.params);
    if (!params.ok) return params.response;
    try {
      const { tenantId, userId } = request.auth;
      if (await enforceRateLimit(request, reply, deps.limits, { resource: "resource_read", tenantId, userId }, { failClosed: true })) return;
      const csv = await withTenantScope(deps.db, request.auth.tenantId, (client) =>
        exportReport(client, request.auth.tenantId, viewerOf(request), params.value.publicationId));
      return reply.type("text/csv; charset=utf-8").header("Content-Disposition", 'attachment; filename="report.csv"').send(csv);
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/publications/:publicationId", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = parseRequestInput(reply, publicationParams, request.params);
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
}
