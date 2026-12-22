import {
  ApplicationActionRecordSchema,
  ApplicationActionsResponseSchema,
  ApplicationEventDetailSchema,
  ApplicationTriggerSchema,
  ApplicationTriggersResponseSchema,
  ApplicationTriggerWithSecretResponseSchema,
  CreateApplicationTriggerRequestSchema,
  DecideApplicationActionRequestSchema,
  RotateApplicationWebhookSecretRequestSchema,
  UpdateApplicationTriggerRequestSchema
} from "@cogniplane/shared-types";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";

import { ensureUser } from "../lib/db.js";
import { notFoundError } from "../lib/http-errors.js";
import { requireRole } from "../lib/rbac.js";
import { parseRequestInput } from "../lib/route-validation.js";
import { serialize } from "../lib/serialize-response.js";
import type { ApplicationActionStore } from "../services/applications/application-action-store.js";
import type { ApplicationTriggerStore, TriggerActor } from "../services/applications/application-trigger-store.js";
import type { DataRouteControl } from "../services/data-route-control.js";
import { handleDomainError } from "./application-domain-errors.js";

// Management of the events that start application runs, and the approval inbox
// of external actions. The public webhook route is in application-webhooks.ts.

const applicationParams = z.object({ applicationId: z.string().min(1) });
const triggerParams = z.object({ applicationId: z.string().min(1), triggerId: z.string().min(1) });
const eventParams = z.object({ applicationId: z.string().min(1), eventId: z.string().min(1) });
const actionParams = z.object({ actionId: z.string().min(1) });
const actionsQuery = z.object({
  view: z.enum(["pending", "recent"]).default("pending"),
  applicationId: z.string().min(1).optional()
});

type Db = Parameters<typeof ensureUser>[0];

export function registerApplicationTriggerRoutes(
  app: FastifyInstance,
  deps: { db: Db; triggers: ApplicationTriggerStore; dataRoutes: DataRouteControl }
): void {
  const actorOf = (request: FastifyRequest): TriggerActor => ({
    userId: request.auth.userId,
    role: request.auth.role,
    securityVersion: request.auth.session?.securityVersion,
    ownerNotice: (change) => deps.dataRoutes.ownerNotice(request, change)
  });

  app.get("/applications/:applicationId/triggers", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    const params = parseRequestInput(reply, applicationParams, request.params);
    if (!params.ok) return params.response;
    try {
      const result = await deps.triggers.listTriggers(request.auth.tenantId, params.value.applicationId, actorOf(request));
      return reply.send(serialize(ApplicationTriggersResponseSchema, result));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.get("/applications/:applicationId/trigger-events/:eventId", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    const params = parseRequestInput(reply, eventParams, request.params);
    if (!params.ok) return params.response;
    const { applicationId, eventId } = params.value;
    try {
      const event = await deps.triggers.getEvent(request.auth.tenantId, applicationId, eventId, actorOf(request));
      if (!event) return reply.code(404).send(notFoundError("Application event not found."));
      return reply.send(serialize(ApplicationEventDetailSchema, event));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/triggers", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, applicationParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, CreateApplicationTriggerRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      // The secret of a webhook stays useful after a stolen session ends.
      if (
        body.value.kind === "webhook" &&
        !(await deps.dataRoutes.requireStepUpForAction(request, reply, "application.webhook_create"))
      ) {
        return;
      }
      const created = await deps.triggers.createTrigger(
        request.auth.tenantId,
        params.value.applicationId,
        body.value,
        actorOf(request)
      );
      return reply
        .code(201)
        .header("cache-control", "no-store")
        .send(serialize(ApplicationTriggerWithSecretResponseSchema, created));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.put("/applications/:applicationId/triggers/:triggerId", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, triggerParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, UpdateApplicationTriggerRequestSchema, request.body);
    if (!body.ok) return body.response;
    const { applicationId, triggerId } = params.value;
    try {
      const trigger = await deps.triggers.getTrigger(request.auth.tenantId, applicationId, triggerId);
      if (!trigger) return reply.code(404).send(notFoundError("Trigger not found."));
      if (
        body.value.enabled &&
        trigger.kind === "webhook" &&
        !(await deps.dataRoutes.requireStepUpForAction(request, reply, "application.webhook_enable"))
      ) {
        return;
      }
      const updated = await deps.triggers.setEnabled(
        request.auth.tenantId,
        applicationId,
        triggerId,
        body.value.enabled,
        actorOf(request)
      );
      return reply.send(serialize(ApplicationTriggerSchema, updated));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });

  app.post("/applications/:applicationId/triggers/:triggerId/rotate-secret", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, triggerParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, RotateApplicationWebhookSecretRequestSchema, request.body ?? {});
    if (!body.ok) return body.response;
    try {
      if (!(await deps.dataRoutes.requireStepUpForAction(request, reply, "application.webhook_rotate"))) return;
      const rotated = await deps.triggers.rotateSecret(
        request.auth.tenantId,
        params.value.applicationId,
        params.value.triggerId,
        body.value,
        actorOf(request)
      );
      return reply
        .header("cache-control", "no-store")
        .send(serialize(ApplicationTriggerWithSecretResponseSchema, rotated));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });
}

export function registerApplicationActionRoutes(
  app: FastifyInstance,
  deps: { db: Db; actions: ApplicationActionStore; coolingOffMs: number }
): void {
  app.get("/application-actions", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    const query = parseRequestInput(reply, actionsQuery, request.query);
    if (!query.ok) return query.response;
    const actions = await deps.actions.listActions(request.auth.tenantId, query.value, {
      userId: request.auth.userId,
      role: request.auth.role
    });
    return reply.send(serialize(ApplicationActionsResponseSchema, { actions }));
  });

  // The person approves fixed text of a release that two people reviewed, and
  // the approval gives no lasting right. So it needs no step-up.
  app.post("/application-actions/:actionId/decision", async (request, reply) => {
    if (!requireRole(request, reply, "owner", "admin")) return;
    await ensureUser(deps.db, request.auth.userId);
    const params = parseRequestInput(reply, actionParams, request.params);
    if (!params.ok) return params.response;
    const body = parseRequestInput(reply, DecideApplicationActionRequestSchema, request.body);
    if (!body.ok) return body.response;
    try {
      const action = await deps.actions.decide(request.auth.tenantId, params.value.actionId, body.value, {
        userId: request.auth.userId,
        role: request.auth.role,
        securityVersion: request.auth.session?.securityVersion,
        coolingOffMs: deps.coolingOffMs
      });
      return reply.send(serialize(ApplicationActionRecordSchema, action));
    } catch (error) {
      return handleDomainError(reply, error);
    }
  });
}
