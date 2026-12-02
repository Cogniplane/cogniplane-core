import { parseRequestInput } from "../../lib/route-validation.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import {
  AdminIntegrationEnvelopeSchema,
  AdminIntegrationsListResponseSchema
} from "@cogniplane/shared-types";

import type { AppConfig } from "../../config.js";
import { encrypt } from "../../lib/crypto-utils.js";
import { apiError } from "../../lib/http-errors.js";
import { serialize } from "../../lib/serialize-response.js";
import type { AuditEventStore } from "../../services/audit-event-store.js";
import {
  type IntegrationRegistry,
  type IntegrationDescriptor
} from "../../services/integrations/integration-registry.js";
import type { IntegrationRegistryService } from "../../services/integrations/integration-registry-service.js";
import type { IntegrationStateStore } from "../../services/integrations/integration-state-store.js";
import type { RuntimeAdapter } from "../../runtime-contracts.js";
import type { DataRouteControl } from "../../services/data-route-control.js";
import { classifyIntegrationSave } from "./data-route-fields.js";
import { adminAuditEvent, createAdminAuditEvent, respondAdminNotFound, withAdmin } from "../../lib/admin-guard.js";
import { respondAdminMutationError } from "./admin-route-helpers.js";
import type { AppDependencies } from "../../app-dependencies.js";

export type AdminIntegrationsRouteStores = {
  config: AppConfig;
  integrationDescriptors: Pick<IntegrationRegistry, "get">;
  integrationRegistry: Pick<
    IntegrationRegistryService,
    "getIntegrationsForAdmin" | "isReadyToEnable"
  >;
  integrationStates: Pick<IntegrationStateStore, "get" | "applyChanges" | "clearConfig">;
  auditEvents: Pick<AuditEventStore, "create">;
  runtimeAdapter: Pick<RuntimeAdapter, "invalidateTenantRuntimes">;
  /** Step-up and owner notice: an integration's settings decide where its data goes. */
  dataRoutes: Pick<DataRouteControl, "requireStepUp" | "ownerNotice">;
};

const integrationIdParamsSchema = z.object({
  integrationId: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9][a-z0-9-_]*$/)
});

const updateIntegrationBodySchema = z.object({
  readsEnabled: z.boolean().optional(),
  writesEnabled: z.boolean().optional(),
  config: z.record(z.string(), z.string()).optional()
});

function encryptPasswordFields(
  descriptor: IntegrationDescriptor,
  rawConfig: Record<string, string>,
  existingConfig: Record<string, unknown>,
  encryptionSecret: string
): Record<string, unknown> {
  const next = { ...existingConfig };
  for (const [key, value] of Object.entries(rawConfig)) {
    const field = descriptor.configFields?.find((f) => f.key === key);
    if (!field) continue;
    if (field.type === "password") {
      // Empty string means "leave existing value alone" — frontend pattern:
      // password fields render with a placeholder and submit empty when
      // unchanged. Actual rotations send a non-empty new secret.
      if (value.length === 0) continue;
      next[key] = encrypt(value, encryptionSecret);
    } else {
      next[key] = value;
    }
  }
  return next;
}


async function invalidateAndAudit(
  stores: AdminIntegrationsRouteStores,
  request: import("fastify").FastifyRequest,
  integrationId: string
): Promise<void> {
  const tenantId = request.auth.tenantId;
  const collected = new Set<string>();
  // Integration toggles snapshot into runtime config, so tearing down every
  // tenant runtime is the correct blast radius (the runtime rebuilds with the
  // new tool catalog on the next turn). `integrationId` is retained only for
  // the audit payload below.
  const ids = await stores.runtimeAdapter.invalidateTenantRuntimes(tenantId, {
    workspaceResetReason:
      "An administrator changed integration access for this organization. " +
      "The execution workspace was reset so the new access rules take effect. Recreate any files you still need."
  });
  for (const id of ids) collected.add(id);
  if (collected.size > 0) {
    await createAdminAuditEvent(stores.auditEvents, {
      tenantId,
      userId: request.auth.userId,
      type: "tenant.integration.runtime_invalidated",
      payload: { integrationId, runtimeIds: [...collected] },
      ipAddress: request.ip,
      userAgent: request.headers["user-agent"]
    });
  }
}

/** The integration routes' dependencies, taken from the app dependencies they use. */
export function buildAdminIntegrationsRouteStores(
  deps: Pick<AppDependencies, "integrationDescriptors" | "integrationRegistry" | "integrationStates" | "auditEvents" | "runtimeAdapter">,
  controls: Pick<AdminIntegrationsRouteStores, "config" | "dataRoutes">
): AdminIntegrationsRouteStores {
  return {
    config: controls.config,
    integrationDescriptors: deps.integrationDescriptors,
    integrationRegistry: deps.integrationRegistry,
    integrationStates: deps.integrationStates,
    auditEvents: deps.auditEvents,
    runtimeAdapter: deps.runtimeAdapter,
    dataRoutes: controls.dataRoutes
  };
}

export async function registerAdminIntegrationsRoutes(
  app: FastifyInstance,
  stores: AdminIntegrationsRouteStores
): Promise<void> {
  if (!stores.integrationDescriptors) throw new Error("Admin integration routes require the app integration registry.");

  app.get(
    "/admin/integrations",
    withAdmin(app, async (request, _reply) => {
      const integrations = await stores.integrationRegistry.getIntegrationsForAdmin(
        request.auth.tenantId
      );
      return serialize(AdminIntegrationsListResponseSchema, { integrations });
    })
  );

  app.put(
    "/admin/integrations/:integrationId",
    withAdmin(app, async (request, reply) => {
      const paramsResult = parseRequestInput(reply, integrationIdParamsSchema, request.params);
      if (!paramsResult.ok) return paramsResult.response;

      const bodyResult = parseRequestInput(reply, updateIntegrationBodySchema, request.body);
      if (!bodyResult.ok) return bodyResult.response;

      const { integrationId } = paramsResult.value;
      const descriptor = stores.integrationDescriptors.get(integrationId);
      if (!descriptor) {
        return respondAdminNotFound(reply, "integration_not_found");
      }

      if (descriptor.status === "coming_soon") {
        reply.code(400);
        return apiError("integration_unavailable", "Integration is not yet available.");
      }

      // The route rejects only an explicit request. An admin can still turn off, or
      // leave unchanged, a writes flag that an older client sent.
      if (bodyResult.value.writesEnabled === true && descriptor.writeToolIds.length === 0) {
        reply.code(400);
        return apiError("integration_writes_unsupported", "This integration has no write tools.");
      }

      // The save is classified against this copy of the row (data-route-
      // fields.ts): the settings (an OAuth app, a site address) and turning
      // reads or writes on decide where the integration's data goes, so they
      // need step-up and the owner notice. Turning them off, or the same
      // values again, needs neither. Only what differs from the copy is
      // written, onto the row as it is at the write (applyChanges): a save
      // without step-up never writes back an older toggle or secret.
      const existing = await stores.integrationStates.get(request.auth.tenantId, integrationId);
      const save = classifyIntegrationSave({ descriptor, existing, body: bodyResult.value });
      const configChanges = encryptPasswordFields(descriptor, save.write.config, {}, stores.config.DATA_ENCRYPTION_SECRET);
      const nextConfig = { ...(existing?.config ?? {}), ...configChanges };

      const wantsReads = save.write.readsEnabled ?? existing?.readsEnabled ?? false;
      const wantsWrites = save.write.writesEnabled ?? existing?.writesEnabled ?? false;
      const ready =
        !wantsReads && !wantsWrites
          ? true
          : await stores.integrationRegistry.isReadyToEnable(
              request.auth.tenantId,
              integrationId,
              nextConfig
            );
      if (!ready) {
        reply.code(400);
        return apiError(
          "integration_config_required",
          "Required configuration fields are missing for this integration."
        );
      }

      const { changes } = save;
      if (changes.length > 0 && !(await stores.dataRoutes.requireStepUp(request, reply, "PUT /admin/integrations/:integrationId"))) {
        return reply;
      }

      try {
        // The audit event and the owner notice commit with the change.
        const updated = await stores.integrationStates.applyChanges(
          request.auth.tenantId,
          integrationId,
          {
            readsEnabled: save.write.readsEnabled,
            writesEnabled: save.write.writesEnabled,
            configChanges,
            updatedBy: request.auth.userId
          },
          (saved) => ({
            tenantId: request.auth.tenantId,
            sessionId: null,
            userId: request.auth.userId,
            type: "tenant.integration.updated",
            payload: {
              integrationId,
              readsEnabled: saved.readsEnabled,
              writesEnabled: saved.writesEnabled,
              configChanged: Object.keys(configChanges).length > 0
            },
            ipAddress: request.ip,
            userAgent: request.headers["user-agent"] ?? null,
            alsoInTransaction: changes.length > 0
              ? stores.dataRoutes.ownerNotice(request, { setting: "integration", integrationName: descriptor.name, fields: changes })
              : undefined
          })
        );

        const togglesChanged =
          (existing?.readsEnabled ?? false) !== updated.readsEnabled ||
          (existing?.writesEnabled ?? false) !== updated.writesEnabled;
        if (togglesChanged) {
          await invalidateAndAudit(stores, request, integrationId);
        }

        const refreshed = await stores.integrationRegistry.getIntegrationsForAdmin(
          request.auth.tenantId
        );
        const integration = refreshed.find((entry) => entry.id === integrationId);
        return serialize(AdminIntegrationEnvelopeSchema, { integration });
      } catch (error) {
        return respondAdminMutationError(reply, error, "Failed to update integration.");
      }
    })
  );

  app.delete(
    "/admin/integrations/:integrationId/config",
    withAdmin(app, async (request, reply) => {
      const paramsResult = parseRequestInput(reply, integrationIdParamsSchema, request.params);
      if (!paramsResult.ok) return paramsResult.response;

      const { integrationId } = paramsResult.value;
      const descriptor = stores.integrationDescriptors.get(integrationId);
      if (!descriptor) {
        return respondAdminNotFound(reply, "integration_not_found");
      }

      try {
        await stores.integrationStates.clearConfig(
          request.auth.tenantId,
          integrationId,
          request.auth.userId,
          () => adminAuditEvent(request, "tenant.integration.config_cleared", { integrationId })
        );

        await invalidateAndAudit(stores, request, integrationId);

        const refreshed = await stores.integrationRegistry.getIntegrationsForAdmin(
          request.auth.tenantId
        );
        const integration = refreshed.find((entry) => entry.id === integrationId);
        return serialize(AdminIntegrationEnvelopeSchema, { integration });
      } catch (error) {
        return respondAdminMutationError(reply, error, "Failed to clear integration configuration.");
      }
    })
  );
}
