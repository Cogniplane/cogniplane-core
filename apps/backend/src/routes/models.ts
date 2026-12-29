import type { FastifyInstance } from "fastify";

import { ModelsListResponseSchema, type ApplicationExecutorKind, type ModelProvider } from "@cogniplane/shared-types";

import type { AppDependencies } from "../app-dependencies.js";
import { isMailEnabled } from "../config.js";
import { AVAILABLE_MODELS } from "../domain/models.js";
import { listEnabledModels, withEffectiveDefaultEffort } from "../domain/model-availability.js";
import {
  toAvailableModel,
  type CustomModelStore
} from "../services/custom-model-store.js";
import type { DynamicConfigService } from "../services/dynamic-config-service.js";
import { serialize } from "../lib/serialize-response.js";

export function buildModelRouteStores(
  deps: AppDependencies,
  extras: {
    /** The providers the tenant currently has a key for (tenant or platform). */
    configuredProviders: (tenantId: string) => Promise<Set<ModelProvider>>;
  }
) {
  return {
    dynamicConfig: deps.dynamicConfig,
    customModels: deps.customModels,
    availableExecutors: deps.capacity.available,
    configuredProviders: extras.configuredProviders
  };
}

export type ModelRouteStores = {
  availableExecutors?: () => Promise<ApplicationExecutorKind[]>;
  dynamicConfig: Pick<DynamicConfigService, "getOrCreateTenantSettings">;
  customModels?: Pick<CustomModelStore, "list">;
  configuredProviders: (tenantId: string) => Promise<Set<ModelProvider>>;
};

export async function registerModelRoutes(app: FastifyInstance, stores: ModelRouteStores): Promise<void> {
  app.get("/models", async (request) => {
    const tenantId = request.auth.tenantId;

    // A model is selectable iff the admin enabled its provider and the model
    // itself (tenant_settings), AND a key is configured for that provider
    // (server- or tenant-level). An empty list is the "configure a model
    // provider key" empty state. The catalog is built-ins merged with the
    // tenant's admin-added custom models.
    const [configured, settings, customs, applicationExecutors] = await Promise.all([
      stores.configuredProviders(tenantId),
      stores.dynamicConfig.getOrCreateTenantSettings(tenantId),
      stores.customModels ? stores.customModels.list(tenantId) : Promise.resolve([]),
      stores.availableExecutors?.()
    ]);
    const catalog = [...AVAILABLE_MODELS, ...customs.map(toAvailableModel)];
    const usableModels = listEnabledModels(settings, catalog)
      .filter((model) => configured.has(model.provider));
    const effectiveDefault = usableModels.find((model) => model.id === settings.defaultModelId)
      ?? usableModels.find((model) => model.isDefault)
      ?? usableModels[0];
    const models = usableModels.map((model) => ({
        ...withEffectiveDefaultEffort(model, settings),
        isDefault: model.id === effectiveDefault?.id
      }));

    return serialize(ModelsListResponseSchema, {
      models,
      workspace: applicationExecutors && {
        mail: isMailEnabled(app.config),
        sandbox: Boolean(app.config.E2B_API_KEY && settings.allowCommandExecution),
        applicationExecutors
      },
      showEffortSelector: models.length > 0 ? settings.showEffortSelector : false,
      enabledToolIds: settings.enabledToolIds
    });
  });
}
