import type { FastifyBaseLogger } from "fastify";
import type { Pool } from "pg";

import type { AppConfig } from "../../config.js";
import type { DynamicConfigService } from "../dynamic-config-service.js";
import type { ManagedToolCatalog } from "../managed-tools/catalog.js";
import { PiDurableRuntimeAdapter } from "../pi-durable/pi-durable-runtime-adapter.js";
import type { PolicyService } from "../policy/policy-service.js";
import type { SkillBundleStorage } from "../skills/skill-bundle-storage.js";
import type { ProviderCredentials } from "./provider-credentials.js";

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

  const piDurableAdapter = new PiDurableRuntimeAdapter(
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
      activeTurns: stores.activeTurns
    },
    providerCredentials,
    managedToolCatalog
  );

  return { deepAgentsAdapter: piDurableAdapter };
}
