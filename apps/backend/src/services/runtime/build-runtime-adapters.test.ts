import { describe, expect, test, vi } from "vitest";

import type { Pool } from "../../lib/db.js";
import { createSilentLogger } from "../../test-helpers/silent-logger.js";
import { createTestConfig } from "../../test-helpers/test-config.js";
import { NativeRuntimeAdapter } from "../agent-runtime/runtime-adapter.js";
import { DeepAgentsRuntimeAdapter } from "../deep-agents/deep-agents-runtime-adapter.js";
import { buildRuntimeAdapter } from "./build-runtime-adapters.js";

function makeInput(agentRuntime: "deep-agents" | "native") {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("to_regclass")) {
        return { rows: [{ reg: "deep_agents.checkpoints" }] };
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };
  const db = {
    connect: vi.fn(async () => client),
    query: vi.fn()
  } as unknown as Pool;

  return {
    queries,
    input: {
      config: createTestConfig({ AGENT_RUNTIME: agentRuntime }),
      db,
      logger: createSilentLogger(),
      stores: {
        approvals: {} as never,
        executions: {} as never,
        messages: {} as never,
        sessions: {} as never,
        auditEvents: {} as never,
        activationTracker: {} as never,
        runtimeSessions: {} as never,
        memories: {} as never,
        modelSpending: {} as never,
        tenantMembers: {} as never,
        toolContexts: {} as never,
        activeTurns: { snapshot: () => new Set<string>() } as never
      } as never,
      dynamicConfig: {} as never,
      skillBundleStorage: {} as never,
      managedToolCatalog: {} as never,
      providerCredentials: {
        hasKey: async () => true,
        resolveKey: async () => "test-key",
        platformProviders: new Set<never>()
      },
      policyService: { evaluate: vi.fn() } as never
    }
  };
}

describe("buildRuntimeAdapter", () => {
  test("defaults to DeepAgentsRuntimeAdapter when AGENT_RUNTIME is deep-agents", async () => {
    const { input } = makeInput("deep-agents");
    const { deepAgentsAdapter } = buildRuntimeAdapter(input);
    expect(deepAgentsAdapter).toBeInstanceOf(DeepAgentsRuntimeAdapter);
    await deepAgentsAdapter.close();
  });

  test("selects NativeRuntimeAdapter with PostgresAgentThreadStore and legacy deep_agents purge when AGENT_RUNTIME is native", async () => {
    const { input, queries } = makeInput("native");
    const { deepAgentsAdapter } = buildRuntimeAdapter(input);
    expect(deepAgentsAdapter).toBeInstanceOf(NativeRuntimeAdapter);

    await deepAgentsAdapter.purgeSessionData({
      tenantId: "t-1",
      sessionId: "s-1",
      userId: "u-1"
    });

    const sqlStatements = queries.map((q) => q.sql);
    expect(sqlStatements.some((s) => s.includes("DELETE FROM agent_threads"))).toBe(true);
    expect(sqlStatements.some((s) => s.includes("DELETE FROM deep_agents.checkpoint_writes"))).toBe(true);
    expect(sqlStatements.some((s) => s.includes("DELETE FROM deep_agents.checkpoint_blobs"))).toBe(true);
    expect(sqlStatements.some((s) => s.includes("DELETE FROM deep_agents.checkpoints"))).toBe(true);

    await deepAgentsAdapter.close();
  });
});
