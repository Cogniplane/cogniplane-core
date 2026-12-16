import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import type { AppConfig } from "../../config.js";
import { AVAILABLE_MODELS } from "../../domain/models.js";
import { toAvailableModel } from "../custom-model-store.js";
import type { DynamicConfigService } from "../dynamic-config-service.js";
import type { ManagedToolCatalog } from "../managed-tools/catalog.js";
import { PiDurableRuntimeAdapter } from "../pi-durable/pi-durable-runtime-adapter.js";
import type { PolicyService } from "../policy/policy-service.js";
import type { SkillBundleStorage } from "../skills/skill-bundle-storage.js";
import { buildApiKeyPresenceCheckers } from "./api-key-presence.js";
import type { ProviderCredentials } from "./provider-credentials.js";
import { resolveRuntimeModel } from "./runtime-model-resolver.js";

import type { Stores } from "../build-stores.js";

export type BuiltRuntimeAdapter = PiDurableRuntimeAdapter;

export function buildRuntimeAdapter(input: {
  config: AppConfig;
  logger: FastifyBaseLogger;
  db?: Pool;
  stores: Stores;
  dynamicConfig: DynamicConfigService;
  skillBundleStorage: SkillBundleStorage;
  managedToolCatalog: ManagedToolCatalog;
  providerCredentials: ProviderCredentials;
  /** Gates the workspace memory-injection read like a memory_search call. */
  policyService: Pick<PolicyService, "evaluate">;
}): { deepAgentsAdapter: PiDurableRuntimeAdapter } {
  const {
    config,
    logger,
    db,
    stores,
    dynamicConfig,
    managedToolCatalog,
    providerCredentials,
    policyService,
    skillBundleStorage
  } = input;

  const { hasProviderKey } = buildApiKeyPresenceCheckers({
    credentials: providerCredentials
  });

  const piDurableAdapter: PiDurableRuntimeAdapter = new PiDurableRuntimeAdapter(
    config,
    dynamicConfig,
    logger,
    {
      pool: db,
      approvals: stores.approvals,
      executions: stores.executions,
      conversationMessages: stores.messages,
      sessions: stores.sessions,
      auditEvents: stores.auditEvents,
      activationTracker: stores.activationTracker,
      runtimeSessions: stores.runtimeSessions,
      memories: stores.memories,
      policyService,
      messages: stores.messages,
      modelSpending: stores.modelSpending,
      skillBundles: skillBundleStorage,
      tenantMembers: stores.tenantMembers,
      toolContexts: stores.toolContexts,
      activeTurns: stores.activeTurns,
      resolveWakeModel: async (tenantId, requestedModel) => {
        const resolution = await resolveRuntimeModel({
          tenantId,
          requestedModel,
          requestedEffort: undefined,
          runtimeAdapter: piDurableAdapter,
          stores: {
            hasProviderKey,
            getModelAvailability:
              typeof dynamicConfig.getOrCreateTenantSettings === "function"
                ? (tid) => dynamicConfig.getOrCreateTenantSettings(tid)
                : undefined,
            listModels:
              stores.customModels && typeof stores.customModels.list === "function"
                ? async (tid) => [
                    ...AVAILABLE_MODELS,
                    ...(await stores.customModels.list(tid)).map(toAvailableModel)
                  ]
                : undefined
          }
        });
        if (resolution.kind === "error") {
          const message =
            resolution.body.message ??
            resolution.body.details?.map((d) => d.message).join("; ") ??
            resolution.body.error;
          return { ok: false, message };
        }
        return {
          ok: true,
          modelId: resolution.selectedModel.id,
          contextWindow: resolution.selectedModel.contextWindow
        };
      }
    },
    providerCredentials,
    managedToolCatalog
  );

  return { deepAgentsAdapter: piDurableAdapter };
}
