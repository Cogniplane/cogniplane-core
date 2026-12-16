import { describe, expect, test, vi } from "vitest";

import { createTestConfig } from "../../test-helpers/test-config.js";
import type { Stores } from "../build-stores.js";
import type { DynamicConfigService } from "../dynamic-config-service.js";
import type { ManagedToolCatalog } from "../managed-tools/catalog.js";
import { PiDurableRuntimeAdapter } from "../pi-durable/pi-durable-runtime-adapter.js";
import type { PolicyService } from "../policy/policy-service.js";
import type { SkillBundleStorage } from "../skills/skill-bundle-storage.js";
import { buildRuntimeAdapter } from "./build-runtime-adapters.js";
import type { ProviderCredentials } from "./provider-credentials.js";

function makeStubInputs() {
  const config = createTestConfig();
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis()
  } as unknown as Parameters<typeof buildRuntimeAdapter>[0]["logger"];
  const stores = {
    approvals: {},
    executions: {},
    messages: {},
    sessions: {},
    auditEvents: {},
    activationTracker: {},
    runtimeSessions: {},
    memories: {},
    modelSpending: {},
    tenantMembers: {},
    toolContexts: {},
    activeTurns: {}
  } as unknown as Stores;

  return {
    config,
    logger,
    stores,
    dynamicConfig: {} as unknown as DynamicConfigService,
    skillBundleStorage: {} as unknown as SkillBundleStorage,
    managedToolCatalog: {} as unknown as ManagedToolCatalog,
    providerCredentials: {} as unknown as ProviderCredentials,
    policyService: { evaluate: vi.fn() } as unknown as Pick<PolicyService, "evaluate">
  };
}

describe("buildRuntimeAdapter", () => {
  test("builds PiDurableRuntimeAdapter as the runtime adapter", async () => {
    const { deepAgentsAdapter } = buildRuntimeAdapter(makeStubInputs());
    expect(deepAgentsAdapter).toBeInstanceOf(PiDurableRuntimeAdapter);
    expect(deepAgentsAdapter.id).toBe("pi-durable");
    await deepAgentsAdapter.close();
  });
});
