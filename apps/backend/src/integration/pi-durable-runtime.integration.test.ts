// Phase 2 end-to-end PostgreSQL integration test for PiDurableRuntimeAdapter:
// - Real `app_user` pool + FORCE ROW LEVEL SECURITY + SessionExecutionStore WriteFence
// - Real ApprovalStore, AuditEventStore, SessionStore, TenantMemberStore, PostgresDurableStorage
// - Durable multi-turn conversation + StateWorkspace virtual file hydration across
//   brand-new adapter instances (replica switch / idle teardown)
// - Step-atomic approvals backed by real `approvals` rows (approve + sibling-blocking reject)
// - `purgeSessionData` removing all `pi_durable_*` rows for the purged session only

import { EventType, type BaseEvent } from "@ag-ui/client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { describe, expect, test, vi } from "vitest";

import { ActiveTurnsRegistry } from "../services/active-turns-registry.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { ApprovalStore } from "../services/auth/approval-store.js";
import type { DynamicConfigService } from "../services/dynamic-config-service.js";
import type { ModelSpendingStore } from "../services/model-spending-store.js";
import { PiDurableRuntimeAdapter } from "../services/pi-durable/pi-durable-runtime-adapter.js";
import { PiDurableWakeWorker } from "../services/pi-durable/pi-durable-wake-worker.js";
import { PostgresDurableStorage } from "../services/pi-durable/postgres-durable-storage.js";
import { RuntimeSessionStore } from "../services/runtime/runtime-session-store.js";
import { SessionExecutionStore, type ExecutionActor } from "../services/session-execution-store.js";
import { SessionStore } from "../services/session-store.js";
import { TenantMemberStore } from "../services/tenant-member-store.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

const MODEL_ID = "anthropic/claude-sonnet-4-6";
const VENDOR_MODEL = "claude-sonnet-4-6";

function makeAssistant(
  content: AssistantMessage["content"],
  overrides: Partial<AssistantMessage> = {}
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: VENDOR_MODEL,
    usage: {
      input: 80,
      output: 15,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 95,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
    ...overrides
  };
}

function makeScriptedModels(responses: AssistantMessage[]): {
  models: Models;
  capturedContexts: Context[];
} {
  const capturedContexts: Context[] = [];
  let idx = 0;

  const streamFn = (_model: Model<"anthropic-messages">, context: Context) => {
    const stream = createAssistantMessageEventStream();
    const msg = responses[idx++] ?? makeAssistant([{ type: "text", text: "done" }]);
    capturedContexts.push(context);
    queueMicrotask(() => {
      stream.push({ type: "start", partial: msg });
      stream.push({ type: "done", reason: msg.stopReason as "stop" | "length" | "toolUse", message: msg });
      stream.end();
    });
    return stream;
  };

  const models = createModels();
  const testModel: Model<"anthropic-messages"> = {
    id: VENDOR_MODEL,
    name: VENDOR_MODEL,
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384
  };
  models.setProvider(
    createProvider({
      id: "anthropic",
      name: "anthropic",
      baseUrl: testModel.baseUrl,
      auth: {
        apiKey: {
          name: "Test API key",
          resolve: async () => ({ auth: { apiKey: "test-key" } })
        }
      },
      models: [testModel],
      api: {
        stream: (m, c) => streamFn(m as Model<"anthropic-messages">, c),
        streamSimple: (m, c) => streamFn(m as Model<"anthropic-messages">, c)
      }
    })
  );
  return { models, capturedContexts };
}

function makeAdapter(input: {
  ownerId: string;
  models: Models;
  approvalPolicy?: "never" | "on-request";
}) {
  const pool = appPool();
  const config = createTestConfig({
    ANTHROPIC_API_KEY: "test-anthropic-key",
    E2B_API_KEY: undefined
  });
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis()
  } as unknown as ConstructorParameters<typeof PiDurableRuntimeAdapter>[2];

  const runtimePolicy = {
    id: "pol-pg-1",
    version: "1",
    hash: "pol-pg-hash",
    approvalPolicy: input.approvalPolicy ?? "never",
    sandboxMode: "workspace-write" as const,
    sandboxEgressDomains: [],
    allowCommandExecution: false,
    autoApproveReadOnlyTools: true,
    webSearchMode: "disabled" as const,
    enabledToolIds: [],
    policyEnforcementMode: "enforce" as const,
    developerInstructions: "Be concise."
  };

  const dynamicConfig = {
    compileRuntimeConfig: vi.fn().mockResolvedValue({
      hash: "pg-bundle-1",
      runtimePolicy,
      skills: [],
      mcpServers: [],
      sources: { mcpServers: [], integrationAccounts: {} }
    }),
    getRuntimePolicy: vi.fn().mockResolvedValue(runtimePolicy)
  } as unknown as DynamicConfigService;

  const executions = new SessionExecutionStore(pool, input.ownerId);
  const approvals = new ApprovalStore(pool);
  const auditEvents = new AuditEventStore(pool);
  const runtimeSessions = new RuntimeSessionStore(pool);
  const sessions = new SessionStore(pool);
  const tenantMembers = new TenantMemberStore(pool);
  const activeTurns = new ActiveTurnsRegistry();
  const modelSpending: Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish"> = {
    reserve: vi.fn().mockResolvedValue(null),
    startCall: vi.fn().mockResolvedValue(undefined),
    completeCall: vi.fn().mockResolvedValue(undefined),
    failCall: vi.fn().mockResolvedValue(undefined),
    finish: vi.fn().mockResolvedValue(undefined)
  };

  const adapter = new PiDurableRuntimeAdapter(
    config,
    dynamicConfig,
    logger,
    {
      pool,
      approvals,
      executions,
      sessions,
      auditEvents,
      runtimeSessions,
      policyService: { evaluate: vi.fn().mockResolvedValue({ gating: false, outcome: "allow", matchedRuleId: null }) },
      modelSpending,
      tenantMembers,
      toolContexts: {
        extend: vi.fn().mockResolvedValue(true),
        liveness: vi.fn().mockResolvedValue("live")
      },
      activeTurns
    },
    undefined,
    undefined,
    { models: input.models }
  );

  return { adapter, executions, approvals };
}

async function collect(iter: AsyncIterable<BaseEvent>, onEvent?: (ev: BaseEvent) => void): Promise<BaseEvent[]> {
  const out: BaseEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
    onEvent?.(ev);
  }
  return out;
}

function textOf(events: readonly BaseEvent[]): string {
  return events
    .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((e) => (e as unknown as { delta: string }).delta)
    .join("");
}

describe.skipIf(!adminDatabaseUrl())("PiDurableRuntimeAdapter PostgreSQL integration", () => {
  test("persists durable conversation + virtual files across adapter instances and purges cleanly", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const siblingSessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Replica A — Turn 1: writes /report.txt to StateWorkspace + answers
    const scriptedA = makeScriptedModels([
      makeAssistant([
        {
          type: "toolCall",
          id: "pg-write-1",
          name: "write_file",
          arguments: { file_path: "/report.txt", content: "durable postgres payload" }
        }
      ]),
      makeAssistant([{ type: "text", text: "Saved /report.txt on replica A" }])
    ]);
    const replicaA = makeAdapter({ ownerId: "replica-a", models: scriptedA.models });
    const exec1 = await replicaA.executions.acquire(actor, 60_000);
    const refA = await replicaA.adapter.createSession({ tenantId, sessionId, userId, execution: exec1 });
    const events1 = await collect(
      replicaA.adapter.runMessageAGUI(refA, {
        prompt: "Save a durable report",
        toolContextId: null,
        model: MODEL_ID
      })
    );
    expect(textOf(events1)).toBe("Saved /report.txt on replica A");
    await replicaA.adapter.close();
    await replicaA.executions.release(exec1);

    // Also create a sibling session row to verify purgeSessionData is strictly session-scoped
    const scriptedSibling = makeScriptedModels([makeAssistant([{ type: "text", text: "Sibling alive" }])]);
    const replicaSib = makeAdapter({ ownerId: "replica-sib", models: scriptedSibling.models });
    const execSib = await replicaSib.executions.acquire({ tenantId, sessionId: siblingSessionId, userId }, 60_000);
    const refSib = await replicaSib.adapter.createSession({
      tenantId,
      sessionId: siblingSessionId,
      userId,
      execution: execSib
    });
    await collect(
      replicaSib.adapter.runMessageAGUI(refSib, { prompt: "Hi sibling", toolContextId: null, model: MODEL_ID })
    );
    await replicaSib.adapter.close();
    await replicaSib.executions.release(execSib);

    // Replica B — brand-new adapter instance reads /report.txt AND runs Turn 2 with full prior history
    const scriptedB = makeScriptedModels([
      makeAssistant([
        {
          type: "toolCall",
          id: "pg-read-2",
          name: "read_file",
          arguments: { file_path: "/report.txt" }
        }
      ]),
      makeAssistant([{ type: "text", text: "Read back on replica B" }])
    ]);
    const replicaB = makeAdapter({ ownerId: "replica-b", models: scriptedB.models });
    const exec2 = await replicaB.executions.acquire(actor, 60_000);
    const refB = await replicaB.adapter.createSession({ tenantId, sessionId, userId, execution: exec2 });

    // Pre-turn runtime file read hydrates CogniplaneVirtualFilesDoc from Postgres!
    const hydratedBytes = await replicaB.adapter.readRuntimeFile(sessionId, "/report.txt");
    expect(new TextDecoder().decode(hydratedBytes)).toBe("durable postgres payload");

    const events2 = await collect(
      replicaB.adapter.runMessageAGUI(refB, {
        prompt: "Now read /report.txt",
        toolContextId: null,
        model: MODEL_ID
      })
    );
    expect(textOf(events2)).toBe("Read back on replica B");
    const toolResultEv = events2.find((e) => e.type === EventType.TOOL_CALL_RESULT) as { content: string } | undefined;
    expect(toolResultEv?.content).toContain("durable postgres payload");

    // Turn 2's provider context includes Turn 1's user prompt and assistant answer!
    const serializedCtx = JSON.stringify(scriptedB.capturedContexts[0]!.messages);
    expect(serializedCtx).toContain("Save a durable report");
    expect(serializedCtx).toContain("Saved /report.txt on replica A");

    await replicaB.adapter.close();
    await replicaB.executions.release(exec2);

    // Purge sessionId and verify pi_durable_entries deleted for sessionId ONLY
    await replicaB.adapter.purgeSessionData({ tenantId, sessionId, userId });
    const { rows: purgedRows } = await superuserPool().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );
    expect(Number(purgedRows[0]?.count)).toBe(0);

    const { rows: siblingRows } = await superuserPool().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, siblingSessionId]
    );
    expect(Number(siblingRows[0]?.count)).toBeGreaterThan(0);
  });

  test("persists real ApprovalStore rows and enforces step-atomic approve and reject", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    const scripted = makeScriptedModels([
      // Step 1: gated write_file (will be APPROVED)
      makeAssistant([
        {
          type: "toolCall",
          id: "pg-app-1",
          name: "write_file",
          arguments: { file_path: "/approved.txt", content: "approved content" }
        }
      ]),
      // Step 2: gated write_file + ungated ls (will be REJECTED -> sibling ls blocked too!)
      makeAssistant([
        {
          type: "toolCall",
          id: "pg-rej-1",
          name: "write_file",
          arguments: { file_path: "/never-written.txt", content: "nope" }
        },
        {
          type: "toolCall",
          id: "pg-sib-2",
          name: "ls",
          arguments: { path: "/" }
        }
      ]),
      makeAssistant([{ type: "text", text: "Approved first, declined second." }])
    ]);

    const { adapter, executions } = makeAdapter({
      ownerId: "replica-approval",
      models: scripted.models,
      approvalPolicy: "on-request"
    });
    const exec = await executions.acquire(actor, 60_000);
    const ref = await adapter.createSession({ tenantId, sessionId, userId, execution: exec });

    let round = 0;
    const events = await collect(
      adapter.runMessageAGUI(ref, {
        prompt: "Run approved then rejected step",
        toolContextId: null,
        model: MODEL_ID
      }),
      (ev) => {
        if (ev.type === EventType.CUSTOM && (ev as unknown as { name: string }).name === "approval_required") {
          const { approvalId } = (ev as unknown as { value: { approvalId: string } }).value;
          const decision = round++ === 0 ? "approve" : "reject";
          void adapter.resolveApproval({ tenantId, approvalId, userId, decision });
        }
      }
    );

    expect(round).toBe(2);
    expect(textOf(events)).toBe("Approved first, declined second.");

    // /approved.txt was written; /never-written.txt was NOT written.
    const approvedBytes = await adapter.readRuntimeFile(sessionId, "/approved.txt");
    expect(new TextDecoder().decode(approvedBytes)).toBe("approved content");
    await expect(adapter.readRuntimeFile(sessionId, "/never-written.txt")).rejects.toThrow();

    // Verify both approval records were durably persisted in Postgres `approvals` table!
    const { rows } = await superuserPool().query<{ status: string }>(
      "SELECT status FROM approvals WHERE tenant_id = $1 AND session_id = $2 ORDER BY created_at ASC",
      [tenantId, sessionId]
    );
    expect(rows.map((r) => r.status)).toEqual(["approved", "rejected"]);

    await adapter.close();
    await executions.release(exec);
  });

  test("PiDurableWakeWorker discovers due parked sessions via maintenance_user and wakes them under app_user fence", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const dueSessionId = await seedSession(tenantId, userId);
    const futureSessionId = await seedSession(tenantId, userId);

    // Seed a parked durable session with a pending RunTask admitted while paused (never resumed),
    // simulating a crash-recovered or deferred run waiting for the wake worker.
    const seedExecStore = new SessionExecutionStore(appPool(), "replica-crashed");
    const seedExec = await seedExecStore.acquire({ tenantId, sessionId: dueSessionId, userId }, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-seed-due");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId: dueSessionId,
      fence: {
        tenantId,
        sessionId: dueSessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-due"
      }
    });
    const unusedModels = makeScriptedModels([]);
    const pausedHarness = await Harness.open(
      seedStorage,
      { models: unusedModels.models, registry: createRegistry(), identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await pausedHarness.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
    // Admit the submission inside a commit without calling `resume()`, so the pending RunTask
    // stays parked in Postgres for the wake worker to discover and execute.
    await pausedHarness.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Resume me after restart", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await pausedHarness.close(BACKGROUND_CONTEXT);
    const wakeWriter = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId: dueSessionId,
      fence: {
        tenantId,
        sessionId: dueSessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-due"
      }
    });
    await wakeWriter.setWake({ active: true, at: Date.now() - 1_000 });
    await wakeWriter.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    // Also seed a future-scheduled session that must NOT be picked up yet.
    const futureExec = await seedExecStore.acquire({ tenantId, sessionId: futureSessionId, userId }, 60_000);
    await seedExecStore.bindRuntime(futureExec, "rt-seed-future");
    const futureStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId: futureSessionId,
      fence: {
        tenantId,
        sessionId: futureSessionId,
        userId,
        executionId: futureExec.executionId,
        ownerId: futureExec.ownerId,
        runtimeId: "rt-seed-future"
      }
    });
    await futureStorage.setWake({ active: true, at: Date.now() + 3_600_000 });
    await seedExecStore.release(futureExec);

    // Wake worker runs on a fresh replica using maintenancePool() for discovery and appPool() for execution.
    const recoveryModels = makeScriptedModels([
      makeAssistant([{ type: "text", text: "Recovered and finished by wake worker" }])
    ]);
    const { adapter, executions } = makeAdapter({
      ownerId: "replica-wake-worker",
      models: recoveryModels.models
    });
    const workerLogger = createSilentLogger();
    const workerWarn = vi.spyOn(workerLogger, "warn");
    const worker = new PiDurableWakeWorker({
      privilegedDb: maintenancePool(),
      executions,
      runtime: {
        wakeDurableSession: (input) => adapter.wakeDurableSession({ ...input, model: MODEL_ID })
      },
      logger: workerLogger,
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxConcurrent: 8,
      wakeTimeoutMs: 30_000
    });

    try {
      const dispatched = await worker.tick();
      await worker.waitForInFlight();
      expect(workerWarn.mock.calls).toEqual([]);
      expect(dispatched).toBeGreaterThanOrEqual(1);

      // Due session woke, completed the model turn, and cleared wake_active.
      const { rows: dueRows } = await superuserPool().query<{ wake_active: boolean; wake_at: Date | null }>(
        "SELECT wake_active, wake_at FROM pi_durable_sessions WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, dueSessionId]
      );
      expect(dueRows[0]).toEqual({ wake_active: false, wake_at: null });

      const { rows: entryRows } = await superuserPool().query<{ record: unknown }>(
        "SELECT record FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2 ORDER BY id ASC",
        [tenantId, dueSessionId]
      );
      expect(JSON.stringify(entryRows)).toContain("Recovered and finished by wake worker");

      // Future session stayed untouched with wake_active = true.
      const { rows: futureRows } = await superuserPool().query<{ wake_active: boolean }>(
        "SELECT wake_active FROM pi_durable_sessions WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, futureSessionId]
      );
      expect(futureRows[0]?.wake_active).toBe(true);

      // Execution lease was released cleanly.
      const { rows: activeLeases } = await superuserPool().query<{ count: string }>(
        "SELECT count(*)::text AS count FROM session_executions WHERE tenant_id = $1 AND session_id = $2 AND status = 'active'",
        [tenantId, dueSessionId]
      );
      expect(Number(activeLeases[0]?.count)).toBe(0);
    } finally {
      await worker.stop();
      await adapter.close();
    }
  });
});
