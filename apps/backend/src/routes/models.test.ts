import Fastify from "fastify";
import { test, expect } from "vitest";

import type { EffortLevel, ModelProvider } from "@cogniplane/shared-types";
import { MODEL_PROVIDERS } from "@cogniplane/shared-types";

import { createTestConfig } from "../test-helpers/test-config.js";
import type { TenantSettingsRecord } from "../services/tenant-settings-store.js";
import type { RuntimeAdapter } from "../runtime-contracts.js";
import { resolveRuntimeModel } from "../services/runtime/runtime-model-resolver.js";

import { registerModelRoutes, type ModelRouteStores } from "./models.js";

function settingsWith(overrides: Partial<TenantSettingsRecord> = {}): TenantSettingsRecord {
  return {
    tenantId: "t",
    showEffortSelector: false,
    webSearchMode: "disabled",
    approvalPolicy: "on-request",
    approvalReviewer: "user",
    allowCommandExecution: false,
    autoApproveReadOnlyTools: true,
    policyEnforcementMode: "monitor",
    developerInstructions: null,
    enabledToolIds: [],
    enabledMcpServerIds: [],
    enabledProviders: [...MODEL_PROVIDERS],
    enabledModelIds: null,
    defaultModelId: null,
    modelDefaultEfforts: {},
    approvedSandboxEgressDomains: [],
    version: 1,
    configHash: "test-config",
    updatedAt: "2026-09-04T00:00:00.000Z",
    ...overrides
  };
}

function makeStores(overrides: Partial<ModelRouteStores> = {}): ModelRouteStores {
  return {
    dynamicConfig: {
      async getOrCreateTenantSettings() {
        return settingsWith();
      }
    },
    configuredProviders: configured(),
    ...overrides
  };
}

async function makeModelsApp(stores: ModelRouteStores) {
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    request.auth = {
      userId: "u",
      tenantId: "t",
      role: "member",
      isAdmin: false
    };
  });
  await registerModelRoutes(app, stores);
  return app;
}

const configured = (...providers: ModelProvider[]) =>
  async () => new Set<ModelProvider>(providers);

test("/models lists only Anthropic models when only the Anthropic key is present", async () => {
  const app = await makeModelsApp(
    makeStores({
      configuredProviders: configured("anthropic")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.models.length).toBeGreaterThan(0);
    expect(body.models.every((m: { provider: string }) => m.provider === "anthropic")).toBe(true);
  } finally {
    await app.close();
  }
});

test("/models marks the organization default for the chat picker", async () => {
  const app = await makeModelsApp(makeStores({
    dynamicConfig: { async getOrCreateTenantSettings() {
      return settingsWith({ defaultModelId: "openai/gpt-5.6-sol" });
    } },
    configuredProviders: configured("anthropic", "openai")
  }));
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(200);
    const defaults = response.json().models.filter((model: { isDefault: boolean }) => model.isDefault);
    expect(defaults.map((model: { id: string }) => model.id)).toEqual(["openai/gpt-5.6-sol"]);
  } finally {
    await app.close();
  }
});

test("/models marks the configured fallback when the saved default has no key", async () => {
  const settings = settingsWith({ defaultModelId: "openai/gpt-5.6-sol" });
  const app = await makeModelsApp(makeStores({
    dynamicConfig: { async getOrCreateTenantSettings() {
      return settings;
    } },
    configuredProviders: configured("anthropic")
  }));
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(200);
    const defaults = response.json().models.filter((model: { isDefault: boolean }) => model.isDefault);
    expect(defaults.map((model: { id: string }) => model.id)).toEqual(["deepagents/claude-haiku-5-5"]);
    const runtime = await resolveRuntimeModel({
      tenantId: "t",
      requestedModel: undefined,
      requestedEffort: undefined,
      runtimeAdapter: {} as RuntimeAdapter,
      stores: {
        getModelAvailability: async () => settings,
        hasProviderKey: async (_tenantId, provider) => provider === "anthropic"
      }
    });
    expect(runtime.kind).toBe("ok");
    if (runtime.kind === "ok") expect(runtime.selectedModel?.id).toBe(defaults[0].id);
  } finally {
    await app.close();
  }
});

test("/models marks the OpenAI default when only an OpenAI key is configured", async () => {
  const app = await makeModelsApp(makeStores({ configuredProviders: configured("openai") }));
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(200);
    const models = response.json().models;
    expect(models.filter((model: { isDefault: boolean }) => model.isDefault).map((model: { id: string }) => model.id)).toEqual(["openai/gpt-6-luna"]);
  } finally {
    await app.close();
  }
});

test("/models lists a provider's models when only that provider is configured", async () => {
  const app = await makeModelsApp(
    makeStores({
      configuredProviders: configured("openai")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    const body = response.json();
    expect(body.models.length).toBeGreaterThan(0);
    expect(body.models.every((m: { provider: string }) => m.provider === "openai")).toBe(true);
  } finally {
    await app.close();
  }
});

test("/models exposes the new provider models with valid effort choices", async () => {
  const app = await makeModelsApp(makeStores({
    configuredProviders: configured("anthropic", "openai", "google")
  }));
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(200);
    const models = response.json().models as Array<{
      id: string;
      supportedEfforts: string[];
      defaultEffort: string;
      contextWindow: number;
    }>;
    for (const id of ["deepagents/claude-opus-5-5", "deepagents/claude-sonnet-5-5"]) {
      expect(models.find((model) => model.id === id)).toMatchObject({
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        contextWindow: 1_000_000
      });
    }
    expect(models.find((model) => model.id === "openai/gpt-6.1-sol")).toMatchObject({
      supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      contextWindow: 1_050_000
    });
    for (const id of ["openai/gpt-6.1-terra", "openai/gpt-6-sol", "openai/gpt-6-luna"]) {
      expect(models.find((model) => model.id === id)).toMatchObject({
        supportedEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultEffort: "medium",
        contextWindow: 1_050_000
      });
    }
    for (const id of ["google/gemini-4-neon", "google/gemini-4-hydrogen"]) {
      expect(models.find((model) => model.id === id)).toMatchObject({
        supportedEfforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "high",
        contextWindow: 1_048_576
      });
    }
  } finally {
    await app.close();
  }
});

test("/models returns an empty list when no provider key is available", async () => {
  const app = await makeModelsApp(
    makeStores({
      configuredProviders: configured()
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(200);
    expect(response.json().models).toEqual([]);
  } finally {
    await app.close();
  }
});

test("/models surfaces showEffortSelector from tenant settings", async () => {
  const app = await makeModelsApp(
    makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          return settingsWith({ showEffortSelector: true });
        }
      },
      configuredProviders: configured("anthropic")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.json().showEffortSelector).toBe(true);
  } finally {
    await app.close();
  }
});

test("/models returns the tenant's enabled tool ids", async () => {
  const enabledToolIds = ["project_get_conflict_context", "project_reconcile_conflict"];
  const app = await makeModelsApp(
    makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          return settingsWith({ enabledToolIds });
        }
      }
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.json().enabledToolIds).toEqual(enabledToolIds);
  } finally {
    await app.close();
  }
});

test("/models hides models of a disabled provider even when its key is configured", async () => {
  const app = await makeModelsApp(
    makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          return settingsWith({ enabledProviders: ["openai"] });
        }
      },
      configuredProviders: configured("anthropic", "openai")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    const body = response.json();
    expect(body.models.length).toBeGreaterThan(0);
    expect(body.models.every((m: { provider: string }) => m.provider === "openai")).toBe(true);
  } finally {
    await app.close();
  }
});

test("/models applies the enabledModelIds allowlist", async () => {
  const app = await makeModelsApp(
    makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          return settingsWith({ enabledModelIds: ["deepagents/claude-sonnet-5"] });
        }
      },
      configuredProviders: configured("anthropic", "openai")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    const body = response.json();
    expect(body.models.map((m: { id: string }) => m.id)).toEqual(["deepagents/claude-sonnet-5"]);
  } finally {
    await app.close();
  }
});

test.each([
  { enabledProviders: [] },
  { enabledModelIds: [] }
] satisfies Partial<TenantSettingsRecord>[])(
  "/models returns no models for an empty allowlist: %j",
  async (availability) => {
    const app = await makeModelsApp(makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          return settingsWith(availability);
        }
      },
      configuredProviders: configured(...MODEL_PROVIDERS)
    }));
    try {
      const response = await app.inject({ method: "GET", url: "/models" });
      expect(response.statusCode).toBe(200);
      expect(response.json().models).toEqual([]);
    } finally {
      await app.close();
    }
  }
);

test("/models overrides defaultEffort from tenant modelDefaultEfforts", async () => {
  const app = await makeModelsApp(
    makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          return settingsWith({
            modelDefaultEfforts: { "deepagents/claude-sonnet-5": "high" satisfies EffortLevel }
          });
        }
      },
      configuredProviders: configured("anthropic")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    const sonnet = response
      .json()
      .models.find((m: { id: string }) => m.id === "deepagents/claude-sonnet-5");
    expect(sonnet.defaultEffort).toBe("high");
  } finally {
    await app.close();
  }
});

test("/models ignores a defaultEffort override the model does not support", async () => {
  const app = await makeModelsApp(
    makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          // Haiku 4.5 only supports "none"; a stale "high" override is ignored.
          return settingsWith({
            modelDefaultEfforts: { "deepagents/claude-haiku-4-5": "high" satisfies EffortLevel }
          });
        }
      },
      configuredProviders: configured("anthropic")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    const haiku = response
      .json()
      .models.find((m: { id: string }) => m.id === "deepagents/claude-haiku-4-5");
    expect(haiku.defaultEffort).toBe("none");
  } finally {
    await app.close();
  }
});

test("/models fails closed when the tenant settings lookup throws", async () => {
  // Availability is an admin policy control. Degrading to "all models" on a
  // settings failure would silently ignore admin restrictions.
  const app = await makeModelsApp(
    makeStores({
      dynamicConfig: {
        async getOrCreateTenantSettings() {
          throw new Error("postgres unreachable");
        }
      },
      configuredProviders: configured("anthropic")
    })
  );
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(500);
  } finally {
    await app.close();
  }
});

test("/models states for each model whether it accepts image input", async () => {
  const app = await makeModelsApp(makeStores({
    configuredProviders: configured("anthropic", "zai", "openrouter"),
    customModels: {
      async list() {
        return [{
          modelId: "openrouter/acme/vision-1", provider: "openrouter" as const, vendorModelId: "acme/vision-1",
          displayName: "Acme Vision", description: "", contextWindow: 100_000, createdBy: null,
          createdAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:00.000Z"
        }];
      }
    }
  }));
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.statusCode).toBe(200);
    const models = response.json().models as Array<{ id: string; supportsImageInput?: boolean }>;
    const flag = (id: string) => models.find((model) => model.id === id)?.supportsImageInput;
    expect(models.every((model) => typeof model.supportsImageInput === "boolean")).toBe(true);
    expect(flag("deepagents/claude-haiku-5-5")).toBe(true);
    expect(flag("openrouter/deepseek/deepseek-v4-pro")).toBe(false);
    expect(flag("zai/glm-5.3")).toBe(false);
    // A custom model has no record of the capability, so it gets no image.
    expect(flag("openrouter/acme/vision-1")).toBe(false);
  } finally {
    await app.close();
  }
});

test("workspace status separates model policy, mail and execution without exposing credentials", async () => {
  const app = await makeModelsApp(makeStores({ availableExecutors: async () => ["e2b_duckdb"] }));
  app.decorate("config", createTestConfig({ E2B_API_KEY: "private-key", E2B_TEMPLATE_ID: "private-template" }));
  try {
    const response = await app.inject({ method: "GET", url: "/models" });
    expect(response.json()).toMatchObject({
      models: [],
      workspace: { mail: false, sandbox: false, applicationExecutors: ["e2b_duckdb"] }
    });
    expect(response.body).not.toContain("private-");
  } finally {
    await app.close();
  }
});
