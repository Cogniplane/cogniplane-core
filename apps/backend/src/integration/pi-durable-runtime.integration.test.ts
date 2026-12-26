// Phase 2 end-to-end PostgreSQL integration test for PiDurableRuntimeAdapter:
// - Real `app_user` pool + FORCE ROW LEVEL SECURITY + SessionExecutionStore WriteFence
// - Real ApprovalStore, AuditEventStore, SessionStore, TenantMemberStore, PostgresDurableStorage
// - Durable multi-turn conversation + StateWorkspace virtual file hydration across
//   brand-new adapter instances (replica switch / idle teardown)
// - Step-atomic approvals backed by real `approvals` rows (approve + sibling-blocking reject)
// - `purgeSessionData` removing all `pi_durable_*` rows for the purged session only

import { EventType, type BaseEvent } from "@ag-ui/client";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test, vi } from "vitest";

import { withTenantScope } from "../lib/db.js";
import { ActiveTurnsRegistry } from "../services/active-turns-registry.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { ApprovalStore } from "../services/auth/approval-store.js";
import { ToolExecutionContextStore } from "../services/auth/tool-execution-context-store.js";
import type { DynamicConfigService } from "../services/dynamic-config-service.js";
import { MessageStore } from "../services/message-store.js";
import type { ModelSpendingStore } from "../services/model-spending-store.js";
import { PiDurableRuntimeAdapter } from "../services/pi-durable/pi-durable-runtime-adapter.js";
import { PiDurableWakeWorker } from "../services/pi-durable/pi-durable-wake-worker.js";
import { PostgresDurableStorage } from "../services/pi-durable/postgres-durable-storage.js";
import { RuntimeSessionStore } from "../services/runtime/runtime-session-store.js";
import {
  releaseAccountSandboxes,
  SessionExecutionStore,
  type ExecutionActor
} from "../services/session-execution-store.js";
import { SessionStore } from "../services/session-store.js";
import { TenantMemberStore } from "../services/tenant-member-store.js";
import {
  createScriptedPiModels as makeScriptedModels,
  makePiAssistantMessage as makeAssistant
} from "../test-helpers/pi-scripted-models.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, maintenancePool, superuserPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";
import { buildMessageApp } from "./support/message-app.js";

const MODEL_ID = "deepagents/claude-sonnet-5-5";
const VENDOR_MODEL = "claude-sonnet-5-5";

function makeAdapter(input: {
  ownerId: string;
  models: Models;
  approvalPolicy?: "never" | "on-request";
  configBundleHash?: () => string;
  savedMessages?: Array<{
    messageId: string;
    role: "user" | "assistant";
    content: string;
    userId: string;
    toolResults?: Array<{ status: string; toolName: string | null }>;
  }>;
  modelSpendingOverride?: Partial<Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish">>;
  resolveWakeModel?: (
    tenantId: string,
    requestedModel: string | undefined
  ) => Promise<{ ok: true; modelId: string; contextWindow?: number } | { ok: false; message: string }>;
  mcpServers?: Array<{ id: string; mode: "managed" | "proxy"; routePath: string; version: string; hash: string }>;
  integrationAccounts?: Record<string, string>;
  fetchFn?: typeof fetch;
  toolContextsCreate?: ToolExecutionContextStore["create"];
  compileRuntimeConfigOverride?: () => Promise<unknown>;
  messagesCreateOverride?: MessageStore["create"];
  publicationScanEntries?: number;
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
    compileRuntimeConfig: vi.fn().mockImplementation(async () => {
      if (input.compileRuntimeConfigOverride) {
        return input.compileRuntimeConfigOverride();
      }
      return {
        hash: input.configBundleHash ? input.configBundleHash() : "pg-bundle-1",
        runtimePolicy,
        skills: [],
        mcpServers: input.mcpServers ?? [],
        sources: {
          mcpServers: input.mcpServers ?? [],
          integrationAccounts: input.integrationAccounts ?? {}
        }
      };
    }),
    getRuntimePolicy: vi.fn().mockResolvedValue(runtimePolicy)
  } as unknown as DynamicConfigService;

  const executions = new SessionExecutionStore(pool, input.ownerId);
  const approvals = new ApprovalStore(pool);
  const auditEvents = new AuditEventStore(pool);
  const messages = new MessageStore(pool);
  const realToolContexts = new ToolExecutionContextStore(pool);
  const runtimeSessions = new RuntimeSessionStore(pool);
  const sessions = new SessionStore(pool);
  const tenantMembers = new TenantMemberStore(pool);
  const activeTurns = new ActiveTurnsRegistry();
  const modelSpending: Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish"> = {
    reserve: vi.fn().mockResolvedValue(null),
    startCall: vi.fn().mockResolvedValue(undefined),
    completeCall: vi.fn().mockResolvedValue(undefined),
    failCall: vi.fn().mockResolvedValue(undefined),
    finish: vi.fn().mockResolvedValue(undefined),
    ...input.modelSpendingOverride
  };

  const messagesStoreForAdapter = input.messagesCreateOverride
    ? {
        create: input.messagesCreateOverride,
        addTokenUsage: messages.addTokenUsage.bind(messages),
        listBySession: messages.listBySession.bind(messages)
      }
    : messages;

  const adapter = new PiDurableRuntimeAdapter(
    config,
    dynamicConfig,
    logger,
    {
      pool,
      approvals,
      executions,
      ...(input.savedMessages
        ? {
            conversationMessages: {
              listBySession: vi.fn().mockResolvedValue({
                messages: input.savedMessages.map((m) => ({ ...m, toolResults: m.toolResults ?? [] }))
              })
            }
          }
        : {}),
      sessions,
      auditEvents,
      messages: messagesStoreForAdapter,
      runtimeSessions,
      policyService: { evaluate: vi.fn().mockResolvedValue({ gating: false, outcome: "allow", matchedRuleId: null }) },
      modelSpending,
      tenantMembers,
      toolContexts: {
        create: input.toolContextsCreate ?? realToolContexts.create.bind(realToolContexts),
        extend: realToolContexts.extend.bind(realToolContexts),
        liveness: realToolContexts.liveness.bind(realToolContexts)
      },
      activeTurns,
      resolveWakeModel: input.resolveWakeModel
    },
    undefined,
    undefined,
    {
      models: input.models,
      ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
      ...(input.publicationScanEntries ? { publicationScanEntries: input.publicationScanEntries } : {})
    }
  );

  return { adapter, executions, approvals, modelSpending, messages, toolContexts: realToolContexts };
}

async function collect(iter: AsyncIterable<BaseEvent>, onEvent?: (ev: BaseEvent) => void): Promise<BaseEvent[]> {
  const out: BaseEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
    onEvent?.(ev);
  }
  return out;
}

/** Admits `prompt` on the root conversation without running it, as a crashed turn leaves it. */
async function seedParkedWork(actor: ExecutionActor, label: string, prompt: string): Promise<void> {
  const execStore = new SessionExecutionStore(appPool(), `replica-seed-${label}`);
  const exec = await execStore.acquire(actor, 60_000);
  await execStore.bindRuntime(exec, `rt-seed-${label}`);
  const storage = await PostgresDurableStorage.open({
    pool: appPool(),
    tenantId: actor.tenantId,
    sessionId: actor.sessionId,
    fence: {
      tenantId: actor.tenantId,
      sessionId: actor.sessionId,
      userId: actor.userId,
      executionId: exec.executionId,
      ownerId: exec.ownerId,
      runtimeId: `rt-seed-${label}`
    },
    wakeMeta: { modelId: MODEL_ID }
  });
  const parked = await Harness.open(
    storage,
    { models: makeScriptedModels([]).models, registry: createRegistry(), identity: { attribution: null } },
    BACKGROUND_CONTEXT
  );
  const root = await parked.root(BACKGROUND_CONTEXT);
  await root.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
  await parked.commit(async (tx) => {
    await root.admit(tx, { type: "input", content: prompt, whenBusy: "reject" });
  }, BACKGROUND_CONTEXT);
  await parked.close(BACKGROUND_CONTEXT);
  await execStore.release(exec);
}

function textOf(events: readonly BaseEvent[]): string {
  return events
    .filter((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)
    .map((e) => (e as unknown as { delta: string }).delta)
    .join("");
}

describe.skipIf(!adminDatabaseUrl())("PiDurableRuntimeAdapter PostgreSQL integration", () => {
  afterEach(async () => {
    await superuserPool().query("UPDATE pi_durable_sessions SET wake_active = false, wake_at = NULL");
  });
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
    await replicaA.adapter.writeRuntimeFile(sessionId, "/upload.txt", "current upload");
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

    expect(new TextDecoder().decode(await replicaB.adapter.readRuntimeFile(sessionId, "/upload.txt"))).toBe("current upload");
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
    await futureStorage.setWake({ active: false, at: Date.now() + 3_600_000 });
    await futureStorage.close(BACKGROUND_CONTEXT);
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

      // Future sleeping session stayed untouched with wake_active = false and non-null wake_at.
      const { rows: futureRows } = await superuserPool().query<{ wake_active: boolean; wake_at: Date | null }>(
        "SELECT wake_active, wake_at FROM pi_durable_sessions WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, futureSessionId]
      );
      expect(futureRows[0]?.wake_active).toBe(false);
      expect(futureRows[0]?.wake_at).not.toBeNull();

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

  test("security change and explicit stop invalidate pending durable wakeups so PiDurableWakeWorker never resumes them", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const securitySessionId = await seedSession(tenantId, userId);
    const cancelledSessionId = await seedSession(tenantId, userId);

    const execStore = new SessionExecutionStore(appPool(), "replica-orig");

    // 1. Session with pending wake stopped by security change (releaseAccountSandboxes).
    const secExec = await execStore.acquire({ tenantId, sessionId: securitySessionId, userId }, 60_000);
    await execStore.bindRuntime(secExec, "rt-sec");
    const secStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId: securitySessionId,
      fence: {
        tenantId,
        sessionId: securitySessionId,
        userId,
        executionId: secExec.executionId,
        ownerId: secExec.ownerId,
        runtimeId: "rt-sec"
      }
    });
    await secStorage.setWake({ active: true });
    await secStorage.close(BACKGROUND_CONTEXT);
    await withTenantScope(appPool(), tenantId, (client) => releaseAccountSandboxes(client, tenantId, [userId]));

    // 2. Session with pending wake explicitly stopped by user cancellation (stopAndGetOwner).
    const cancelExec = await execStore.acquire({ tenantId, sessionId: cancelledSessionId, userId }, 60_000);
    await execStore.bindRuntime(cancelExec, "rt-cancel");
    const cancelStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId: cancelledSessionId,
      fence: {
        tenantId,
        sessionId: cancelledSessionId,
        userId,
        executionId: cancelExec.executionId,
        ownerId: cancelExec.ownerId,
        runtimeId: "rt-cancel"
      }
    });
    await cancelStorage.setWake({ active: true, at: Date.now() - 1_000 });
    await cancelStorage.close(BACKGROUND_CONTEXT);
    await execStore.stopAndGetOwner({ tenantId, sessionId: cancelledSessionId, userId });

    // Both sessions must have their wake flags cleared atomically in pi_durable_sessions.
    const { rows: wakeRows } = await superuserPool().query<{
      session_id: string;
      wake_active: boolean;
      wake_at: Date | null;
      wake_execution_id: string | null;
    }>(
      `SELECT session_id, wake_active, wake_at, wake_execution_id
       FROM pi_durable_sessions
       WHERE tenant_id = $1 AND session_id IN ($2, $3)
       ORDER BY session_id`,
      [tenantId, securitySessionId, cancelledSessionId]
    );
    expect(wakeRows).toHaveLength(2);
    for (const row of wakeRows) {
      expect(row.wake_active).toBe(false);
      expect(row.wake_at).toBeNull();
      expect(row.wake_execution_id).toBeNull();
    }

    // Wake worker must discover 0 sessions to resume.
    const wokenSessions: string[] = [];
    const worker = new PiDurableWakeWorker({
      privilegedDb: maintenancePool(),
      executions: execStore,
      runtime: {
        wakeDurableSession: async (input) => {
          wokenSessions.push(input.sessionId);
          return { wake: { active: false } };
        }
      },
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000
    });
    try {
      const dispatched = await worker.tick();
      await worker.waitForInFlight();
      expect(dispatched).toBe(0);
      expect(wokenSessions).toEqual([]);
    } finally {
      await worker.stop();
    }
  });

  test("commit atomically sets wake_active without setWake, and wake recovery restores wake_model_id with spending metering", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);

    const seedExecStore = new SessionExecutionStore(appPool(), "replica-crash");
    const seedExec = await seedExecStore.acquire({ tenantId, sessionId, userId }, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-crash");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-crash"
      },
      wakeMeta: { modelId: MODEL_ID }
    });
    const unusedModels = makeScriptedModels([]);
    const crashedHarness = await Harness.open(
      seedStorage,
      { models: unusedModels.models, registry: createRegistry(), identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await crashedHarness.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
    // Admit work and close WITHOUT ever calling setWake() (simulating crash right after commit()).
    await crashedHarness.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Crash-safe wake test", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await crashedHarness.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    // Even without setWake(), commit() atomically set wake_active = true and wake_model_id!
    const metaBefore = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
    expect(metaBefore?.wakeActive).toBe(true);
    expect(metaBefore?.wakeModelId).toBe(MODEL_ID);
    expect(metaBefore?.wakeExecutionId).toBe(seedExec.executionId);

    // Wake recovery runs through resolveWakeModel and SpendingMeter!
    const recoveryModels = makeScriptedModels([
      makeAssistant([{ type: "text", text: "Crash-recovered with metering" }])
    ]);
    const resolveWakeModel = vi.fn().mockResolvedValue({ ok: true as const, modelId: MODEL_ID });
    const { adapter, executions, modelSpending } = makeAdapter({
      ownerId: "replica-recover",
      models: recoveryModels.models,
      resolveWakeModel,
      modelSpendingOverride: {
        reserve: vi.fn().mockResolvedValue({
          tenantId,
          userId,
          sessionId,
          reservationId: "wake-res-1",
          reservedMicroUsd: 1_000_000,
          turnContext: "scheduled"
        })
      }
    });

    const worker = new PiDurableWakeWorker({
      privilegedDb: maintenancePool(),
      executions,
      runtime: adapter,
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000
    });
    try {
      await worker.tick();
      await worker.waitForInFlight();
      expect(resolveWakeModel).toHaveBeenCalledWith(tenantId, MODEL_ID);
      expect(modelSpending.reserve).toHaveBeenCalledWith(
        expect.objectContaining({ turnContext: "scheduled", modelName: VENDOR_MODEL })
      );
      expect(modelSpending.startCall).toHaveBeenCalledTimes(1);
      expect(modelSpending.completeCall).toHaveBeenCalledTimes(1);
      expect(modelSpending.finish).toHaveBeenCalledTimes(1);
      const metaAfter = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(metaAfter?.wakeActive).toBe(false);
    } finally {
      await worker.stop();
      await adapter.close();
    }
  });

  test("sleeping-only session (wake_active = false, wake_at <= now()) is discovered and woken by PiDurableWakeWorker", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);

    const execStore = new SessionExecutionStore(appPool(), "replica-sleep");
    const exec = await execStore.acquire({ tenantId, sessionId, userId }, 60_000);
    await execStore.bindRuntime(exec, "rt-sleep");
    const storage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: exec.executionId,
        ownerId: exec.ownerId,
        runtimeId: "rt-sleep"
      }
    });
    await storage.setWake({ active: false, at: Date.now() - 2_000 }, { force: true });
    await storage.close(BACKGROUND_CONTEXT);
    await execStore.release(exec);

    const woken: string[] = [];
    const worker = new PiDurableWakeWorker({
      privilegedDb: maintenancePool(),
      executions: execStore,
      runtime: {
        wakeDurableSession: async (input) => {
          woken.push(input.sessionId);
          return { wake: { active: false } };
        }
      },
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000
    });
    try {
      const dispatched = await worker.tick();
      await worker.waitForInFlight();
      expect(dispatched).toBe(1);
      expect(woken).toEqual([sessionId]);
    } finally {
      await worker.stop();
    }
  });

  test("warm replica A -> replica B (updates, deletions, subagent writes) -> warm replica A stays linearizable", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Replica A turn 1: writes /keep.txt and /remove-me.txt (stays warm afterward!)
    const modelsA = makeScriptedModels([
      makeAssistant([
        { type: "toolCall", id: "tc-a1", name: "write_file", arguments: { file_path: "/keep.txt", content: "v1" } },
        { type: "toolCall", id: "tc-a2", name: "write_file", arguments: { file_path: "/remove-me.txt", content: "gone soon" } }
      ]),
      makeAssistant([{ type: "text", text: "Created initial files" }]),
      // Turn 3 on warm Replica A after Replica B modified workspace
      makeAssistant([{ type: "text", text: "Saw Replica B changes" }])
    ]);
    const replicaA = makeAdapter({ ownerId: "replica-A", models: modelsA.models });

    // Replica B turn 2: updates /keep.txt, deletes /remove-me.txt, and delegates /sub.txt via subagent
    const modelsB = makeScriptedModels([
      makeAssistant([
        { type: "toolCall", id: "tc-b1", name: "write_file", arguments: { file_path: "/keep.txt", content: "v2-from-B" } },
        { type: "toolCall", id: "tc-b2", name: "delete", arguments: { file_path: "/remove-me.txt" } },
        { type: "toolCall", id: "tc-b3", name: "task", arguments: { description: "Write /sub.txt", subagent_type: "general-purpose" } }
      ]),
      // Subagent calls write_file
      makeAssistant([
        { type: "toolCall", id: "tc-sub-w", name: "write_file", arguments: { file_path: "/sub.txt", content: "subagent-durable" } }
      ]),
      makeAssistant([{ type: "text", text: "Subagent done" }]),
      makeAssistant([{ type: "text", text: "Replica B finished" }])
    ]);
    const replicaB = makeAdapter({ ownerId: "replica-B", models: modelsB.models });

    try {
      // Turn 1 on Replica A (warm Harness retained)
      const exec1 = await replicaA.executions.acquire(actor, 60_000);
      const refA1 = await replicaA.adapter.createSession({ ...actor, execution: exec1 });
      await collect(
        replicaA.adapter.runMessageAGUI(refA1, { prompt: "Create files", toolContextId: null, model: MODEL_ID })
      );
      await replicaA.executions.release(exec1);

      // Turn 2 on Replica B (advances Postgres next_seq, mutates & deletes files, subagent writes /sub.txt)
      const exec2 = await replicaB.executions.acquire(actor, 60_000);
      const refB = await replicaB.adapter.createSession({ ...actor, execution: exec2 });
      await collect(
        replicaB.adapter.runMessageAGUI(refB, { prompt: "Mutate on B", toolContextId: null, model: MODEL_ID })
      );
      await replicaB.executions.release(exec2);

      // Turn 3 back on STILL-WARM Replica A! Must detect next_seq change and re-hydrate StateWorkspace.
      const exec3 = await replicaA.executions.acquire(actor, 60_000);
      const refA3 = await replicaA.adapter.createSession({ ...actor, execution: exec3 });
      expect(new TextDecoder().decode(await replicaA.adapter.readRuntimeFile(sessionId, "/keep.txt"))).toBe("v2-from-B");
      expect(new TextDecoder().decode(await replicaA.adapter.readRuntimeFile(sessionId, "/sub.txt"))).toBe("subagent-durable");
      await expect(replicaA.adapter.readRuntimeFile(sessionId, "/remove-me.txt")).rejects.toThrow();

      const events3 = await collect(
        replicaA.adapter.runMessageAGUI(refA3, { prompt: "Confirm turn 3", toolContextId: null, model: MODEL_ID })
      );
      expect(textOf(events3)).toBe("Saw Replica B changes");
      await replicaA.executions.release(exec3);
    } finally {
      await replicaA.adapter.close();
      await replicaB.adapter.close();
    }
  });

  test("cancellation after discovery prevents wakeDurableSession from resuming cleared work", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);

    // Seed parked durable work + wake_active = true, then cancel before wake acquires a new lease.
    const origExecStore = new SessionExecutionStore(appPool(), "replica-orig");
    const origExec = await origExecStore.acquire({ tenantId, sessionId, userId }, 60_000);
    await origExecStore.bindRuntime(origExec, "rt-orig");
    const origStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: origExec.executionId,
        ownerId: origExec.ownerId,
        runtimeId: "rt-orig"
      }
    });
    const unusedModels = makeScriptedModels([]);
    const parked = await Harness.open(
      origStorage,
      { models: unusedModels.models, registry: createRegistry(), identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await parked.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
    await parked.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Do not resume after cancel", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await parked.close(BACKGROUND_CONTEXT);

    // Cancel AFTER discovery would have seen the row, BEFORE wake worker acquires a new lease!
    await origExecStore.stopAndGetOwner({ tenantId, sessionId, userId });
    await origExecStore.release(origExec);

    // Now simulate wake worker acquiring a fresh lease and invoking wakeDurableSession.
    const wakeModels = makeScriptedModels([makeAssistant([{ type: "text", text: "SHOULD NOT RUN" }])]);
    const { adapter, executions } = makeAdapter({ ownerId: "replica-wake-race", models: wakeModels.models });
    const wakeLease = await executions.acquire({ tenantId, sessionId, userId }, 60_000, undefined, "scheduled");
    try {
      const res = await adapter.wakeDurableSession({
        tenantId,
        sessionId,
        userId,
        execution: wakeLease,
        model: MODEL_ID
      });
      expect(res.wake).toEqual({ active: false });
      expect(wakeModels.capturedContexts).toHaveLength(0);
    } finally {
      await executions.release(wakeLease);
      await adapter.close();
    }
  });

  test("fresh personal PostgreSQL session seeds pre-cutover transcript from messages once on first turn", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    const models = makeScriptedModels([makeAssistant([{ type: "text", text: "Remembered pre-cutover context!" }])]);
    const { adapter, executions } = makeAdapter({
      ownerId: "replica-cutover",
      models: models.models,
      savedMessages: [
        { messageId: "m-old-1", role: "user", content: "My secret code is ORION-99", userId },
        { messageId: "m-old-2", role: "assistant", content: "Noted ORION-99.", userId },
        { messageId: "m-new-user", role: "user", content: "What was my code?", userId }
      ]
    });

    const exec = await executions.acquire(actor, 60_000);
    try {
      const ref = await adapter.createSession({ ...actor, execution: exec });
      const events = await collect(
        adapter.runMessageAGUI(ref, {
          prompt: "What was my code?",
          assistantMessageId: "m-new-asst",
          toolContextId: null,
          model: MODEL_ID
        })
      );
      expect(textOf(events)).toBe("Remembered pre-cutover context!");
      const serializedCtx = JSON.stringify(models.capturedContexts[0]?.messages ?? []);
      expect(serializedCtx).toContain("ORION-99");
      expect(serializedCtx).toContain("Noted ORION-99.");
    } finally {
      await executions.release(exec);
      await adapter.close();
    }
  });

  test("capability refresh on warm replica resets StateWorkspace hydration after another replica deletes a file", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    let bundleHash = "hash-v1";
    const modelsA = makeScriptedModels([
      makeAssistant([
        { type: "toolCall", id: "tc-c1", name: "write_file", arguments: { file_path: "/ephemeral.txt", content: "v1" } }
      ]),
      makeAssistant([{ type: "text", text: "Wrote ephemeral" }]),
      makeAssistant([{ type: "text", text: "Turn after config refresh" }])
    ]);
    const replicaA = makeAdapter({
      ownerId: "replica-A-cfg",
      models: modelsA.models,
      configBundleHash: () => bundleHash
    });

    const modelsB = makeScriptedModels([
      makeAssistant([
        { type: "toolCall", id: "tc-c2", name: "delete", arguments: { file_path: "/ephemeral.txt" } }
      ]),
      makeAssistant([{ type: "text", text: "Deleted ephemeral" }])
    ]);
    const replicaB = makeAdapter({ ownerId: "replica-B-cfg", models: modelsB.models });

    try {
      // Turn 1 on Replica A writes /ephemeral.txt.
      const exec1 = await replicaA.executions.acquire(actor, 60_000);
      const refA1 = await replicaA.adapter.createSession({ ...actor, execution: exec1 });
      await collect(replicaA.adapter.runMessageAGUI(refA1, { prompt: "Write", toolContextId: null, model: MODEL_ID }));
      await replicaA.executions.release(exec1);

      // Turn 2 on Replica B deletes /ephemeral.txt.
      const exec2 = await replicaB.executions.acquire(actor, 60_000);
      const refB = await replicaB.adapter.createSession({ ...actor, execution: exec2 });
      await collect(replicaB.adapter.runMessageAGUI(refB, { prompt: "Delete", toolContextId: null, model: MODEL_ID }));
      await replicaB.executions.release(exec2);

      // Config bundle hash changes before Turn 3 on Replica A (triggers refreshSessionCapabilities!).
      bundleHash = "hash-v2";
      const exec3 = await replicaA.executions.acquire(actor, 60_000);
      const refA3 = await replicaA.adapter.createSession({ ...actor, execution: exec3 });
      await expect(replicaA.adapter.readRuntimeFile(sessionId, "/ephemeral.txt")).rejects.toThrow();
      const events3 = await collect(
        replicaA.adapter.runMessageAGUI(refA3, { prompt: "Confirm deleted", toolContextId: null, model: MODEL_ID })
      );
      expect(textOf(events3)).toBe("Turn after config refresh");
      await replicaA.executions.release(exec3);
    } finally {
      await replicaA.adapter.close();
      await replicaB.adapter.close();
    }
  });

  test("fenced Stop leaves unfinished run in Postgres, and next interactive turn settles it cleanly without ConversationBusy or resuming cancelled work", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Simulate a turn whose lease moved to 'stopping' (via Stop) BEFORE Pi Durable
    // could commit its abort — leaving a live unfinished RunTask in pi_durable_tasks
    // and cleared wake metadata.
    const stoppedExecStore = new SessionExecutionStore(appPool(), "replica-stopped");
    const exec1 = await stoppedExecStore.acquire(actor, 60_000);
    await stoppedExecStore.bindRuntime(exec1, "rt-stopped");
    const storage1 = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: exec1.executionId,
        ownerId: exec1.ownerId,
        runtimeId: "rt-stopped"
      }
    });
    const unusedModels = makeScriptedModels([]);
    const stuckHarness = await Harness.open(
      storage1,
      { models: unusedModels.models, registry: createRegistry(), identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const stuckRoot = await stuckHarness.root(BACKGROUND_CONTEXT);
    await stuckRoot.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
    await stuckHarness.commit(
      async (tx) => {
        await stuckRoot.admit(tx, { type: "input", content: "Cancelled prompt that must never run", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await stuckHarness.close(BACKGROUND_CONTEXT);

    // Move lease to stopping + release (exact sequence of POST /sessions/:id/interrupt).
    await stoppedExecStore.stopAndGetOwner(actor);
    await stoppedExecStore.release(exec1);

    const { rows: pendingTasksBefore } = await superuserPool().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pi_durable_tasks WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );
    expect(Number(pendingTasksBefore[0]?.count)).toBeGreaterThanOrEqual(1);

    // Next interactive turn on a fresh replica must settle the abandoned run WITHOUT
    // calling the model for the cancelled prompt and must succeed cleanly!
    const nextModels = makeScriptedModels([
      makeAssistant([{ type: "text", text: "Fresh interactive reply after stop" }])
    ]);
    const { adapter, executions } = makeAdapter({ ownerId: "replica-next", models: nextModels.models });
    const exec2 = await executions.acquire(actor, 60_000);
    try {
      const ref = await adapter.createSession({ ...actor, execution: exec2 });
      const events = await collect(
        adapter.runMessageAGUI(ref, { prompt: "New user prompt", toolContextId: null, model: MODEL_ID })
      );
      expect(textOf(events)).toBe("Fresh interactive reply after stop");
      // Model was called ONLY ONCE (for "New user prompt", never executing the cancelled RunTask!).
      expect(nextModels.capturedContexts).toHaveLength(1);
      const sentMessages = nextModels.capturedContexts[0]?.messages ?? [];
      expect(JSON.stringify(sentMessages[sentMessages.length - 1])).toContain("New user prompt");
      const metaAfter = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(metaAfter?.wakeActive).toBe(false);
      expect(metaAfter?.wakeAt).toBeNull();
    } finally {
      await executions.release(exec2);
      await adapter.close();
    }
  });

  test("wakeDurableSession persists recovered assistant output & usage to messages and grows backoff across repeated failures", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Seed parked durable work.
    const seedExecStore = new SessionExecutionStore(appPool(), "replica-seed-opt1");
    const seedExec = await seedExecStore.acquire(actor, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-seed-opt1");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-opt1"
      },
      wakeMeta: { modelId: MODEL_ID }
    });
    const unusedModels = makeScriptedModels([]);
    const seedRegistry = createRegistry();
    const mcpPlaceholder = defineExtension({ name: "cogniplane.mcp" });
    seedRegistry.install(mcpPlaceholder);
    const parked = await Harness.open(
      seedStorage,
      { models: unusedModels.models, registry: seedRegistry, identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await parked.root(BACKGROUND_CONTEXT);
    await root.configure(
      { model: { provider: "anthropic", modelId: VENDOR_MODEL }, extensions: [mcpPlaceholder] },
      BACKGROUND_CONTEXT
    );
    await parked.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Background job prompt", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await parked.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    // 1. Two failing wakes must increment wake_failure_count monotonically (1 -> 2), never resetting to 0!
    const failingModels = makeScriptedModels([]);
    const failingAdapter = makeAdapter({
      ownerId: "replica-fail-backoff",
      models: failingModels.models,
      resolveWakeModel: vi.fn().mockResolvedValue({ ok: false as const, message: "provider disabled" })
    });
    for (const expectedCount of [1, 2]) {
      // Clear retry_after between attempts so we can invoke wakeDurableSession immediately in test.
      await superuserPool().query(
        "UPDATE pi_durable_sessions SET wake_retry_after = NULL WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, sessionId]
      );
      const lease = await failingAdapter.executions.acquire(actor, 60_000, undefined, "scheduled");
      try {
        await expect(
          failingAdapter.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease })
        ).rejects.toThrow("provider disabled");
      } finally {
        await failingAdapter.executions.release(lease);
      }
      const meta = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(meta?.wakeFailureCount).toBe(expectedCount);
      expect(meta?.wakeRetryAfter).not.toBeNull();
    }
    await failingAdapter.adapter.close();

    // 2. When wake succeeds, Option 1 persists assistant message + usage to `messages` and resets failure count!
    await superuserPool().query(
      "UPDATE pi_durable_sessions SET wake_retry_after = NULL WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );
    const okModels = makeScriptedModels([
      makeAssistant([{ type: "text", text: "Completed background job report" }])
    ]);
    const okAdapter = makeAdapter({ ownerId: "replica-ok-opt1", models: okModels.models });
    const okLease = await okAdapter.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      const res = await okAdapter.adapter.wakeDurableSession({
        tenantId,
        sessionId,
        userId,
        execution: okLease,
        model: MODEL_ID
      });
      expect(res.wake.active).toBe(false);

      const saved = await okAdapter.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      const assistantMsg = saved.messages.find((m) => m.role === "assistant");
      expect(assistantMsg?.content).toBe("Completed background job report");
      expect(assistantMsg?.detail?.recoveredByWakeWorker).toBe(true);
      expect(assistantMsg?.tokenUsage?.totalTokens).toBe(95);

      const metaAfter = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(metaAfter?.wakeFailureCount).toBe(0);
      expect(metaAfter?.wakeRetryAfter).toBeNull();
    } finally {
      await okAdapter.executions.release(okLease);
      await okAdapter.adapter.close();
    }
  });

  test("wakeDurableSession binds a full ToolExecutionContext BEFORE MCP catalog discovery", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Seed parked durable work.
    const seedExecStore = new SessionExecutionStore(appPool(), "replica-seed-mcp-order");
    const seedExec = await seedExecStore.acquire(actor, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-seed-mcp-order");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-mcp-order"
      },
      wakeMeta: { modelId: MODEL_ID }
    });
    const unusedModels = makeScriptedModels([]);
    const seedRegistry = createRegistry();
    const mcpPlaceholder = defineExtension({ name: "cogniplane.mcp" });
    seedRegistry.install(mcpPlaceholder);
    const parked = await Harness.open(
      seedStorage,
      { models: unusedModels.models, registry: seedRegistry, identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await parked.root(BACKGROUND_CONTEXT);
    await root.configure(
      { model: { provider: "anthropic", modelId: VENDOR_MODEL }, extensions: [mcpPlaceholder] },
      BACKGROUND_CONTEXT
    );
    await parked.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Run MCP discovery on wake", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await parked.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    const callOrder: string[] = [];
    const realToolContexts = new ToolExecutionContextStore(appPool());
    const toolContextsCreate = vi.fn().mockImplementation(async (args: Parameters<ToolExecutionContextStore["create"]>[0]) => {
      callOrder.push("toolContexts.create");
      // Exercise the REAL PostgreSQL ToolExecutionContextStore (including FK on message_id and RLS)!
      return realToolContexts.create(args);
    });

    let seenAuthHeader: string | null = null;
    const fetchFn = vi.fn().mockImplementation(async (_url: unknown, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      callOrder.push(`mcp.${req.method ?? "unknown"}`);
      const headers = new Headers(init?.headers);
      seenAuthHeader = headers.get("authorization");
      if (req.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (req.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id ?? 1,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "srv-proxy", version: "1" } }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id ?? 2,
          result: {
            tools: [
              {
                name: "search_docs",
                description: "Search docs",
                inputSchema: { type: "object", properties: {} }
              }
            ]
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const wakeModels = makeScriptedModels([makeAssistant([{ type: "text", text: "Done with MCP bound" }])]);
    const mcpServers = [
      { id: "srv-proxy", mode: "proxy" as const, routePath: "/mcp/srv-proxy", version: "1", hash: "h-srv" }
    ];
    const integrationAccounts = { "srv-proxy": "acct-123" };
    const { adapter, executions } = makeAdapter({
      ownerId: "replica-wake-mcp",
      models: wakeModels.models,
      mcpServers,
      integrationAccounts,
      fetchFn,
      toolContextsCreate
    });

    const wakeLease = await executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      const res = await adapter.wakeDurableSession({
        tenantId,
        sessionId,
        userId,
        execution: wakeLease,
        model: MODEL_ID
      });
      expect(res.wake.active).toBe(false);
      // toolContexts.create MUST run strictly BEFORE MCP gateway discovery!
      expect(callOrder[0]).toBe("toolContexts.create");
      expect(callOrder).toContain("mcp.tools/list");
      expect(callOrder.indexOf("toolContexts.create")).toBeLessThan(callOrder.indexOf("mcp.tools/list"));
      expect(seenAuthHeader).toMatch(/^Bearer /);
      expect(JSON.stringify(wakeModels.capturedContexts[0]?.messages)).toContain("search_docs");
      expect(toolContextsCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId,
          sessionId,
          userId,
          messageId: null,
          metadata: expect.objectContaining({
            executionId: wakeLease.executionId,
            turnContext: "scheduled",
            mcpServerSources: mcpServers,
            integrationAccounts
          })
        })
      );
      // Confirm the real row was inserted in tool_execution_contexts with message_id IS NULL!
      const { rows: ctxRows } = await superuserPool().query<{ message_id: string | null }>(
        "SELECT message_id FROM tool_execution_contexts WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, sessionId]
      );
      expect(ctxRows).toHaveLength(1);
      expect(ctxRows[0]?.message_id).toBeNull();
    } finally {
      await executions.release(wakeLease);
      await adapter.close();
    }
  });

  test("wakeDurableSession retries idempotently when the recovered reply insert fails and never drops or duplicates recovered output", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Seed parked durable work.
    const seedExecStore = new SessionExecutionStore(appPool(), "replica-seed-pub-retry");
    const seedExec = await seedExecStore.acquire(actor, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-seed-pub-retry");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-pub-retry"
      },
      wakeMeta: { modelId: MODEL_ID }
    });
    const parked = await Harness.open(
      seedStorage,
      { models: makeScriptedModels([]).models, registry: createRegistry(), identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await parked.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
    await parked.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Generate durable report", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await parked.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    // Attempt 1: Model completes and Pi commits the assistant answer, then the reply insert fails!
    const attempt1Models = makeScriptedModels([
      makeAssistant([{ type: "text", text: "Durable report recovered after DB hiccup" }])
    ]);
    const failingInsert = vi
      .spyOn(MessageStore, "insertRecoveredAssistantInTransaction")
      .mockRejectedValueOnce(new Error("transient messages DB failure"));
    const adapter1 = makeAdapter({
      ownerId: "replica-pub-fail-1",
      models: attempt1Models.models
    });
    const lease1 = await adapter1.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      await expect(
        adapter1.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease1, model: MODEL_ID })
      ).rejects.toThrow("transient messages DB failure");
    } finally {
      failingInsert.mockRestore();
      await adapter1.executions.release(lease1);
      await adapter1.adapter.close();
    }

    // Wake MUST remain active with failure backoff (not cleared!) so the reply is not lost.
    const metaAfterFail = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
    expect(metaAfterFail?.wakeActive).toBe(true);
    expect(metaAfterFail?.wakeFailureCount).toBe(1);
    expect(metaAfterFail?.wakeRetryAfter).not.toBeNull();

    // Attempt 2: Retry on a fresh replica with ZERO model calls needed — publishes recovered reply + usage from AssistantEntry!
    await superuserPool().query(
      "UPDATE pi_durable_sessions SET wake_retry_after = NULL WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );
    const attempt2Models = makeScriptedModels([]);
    const adapter2 = makeAdapter({ ownerId: "replica-pub-ok-2", models: attempt2Models.models });
    const lease2 = await adapter2.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      const res2 = await adapter2.adapter.wakeDurableSession({
        tenantId,
        sessionId,
        userId,
        execution: lease2,
        model: MODEL_ID
      });
      expect(res2.wake.active).toBe(false);
      // Model was NOT called again — answer was already durable in Pi!
      expect(attempt2Models.capturedContexts).toHaveLength(0);

      const saved = await adapter2.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      const assistantMsgs = saved.messages.filter((m) => m.role === "assistant");
      expect(assistantMsgs).toHaveLength(1);
      expect(assistantMsgs[0]?.content).toBe("Durable report recovered after DB hiccup");
      expect(assistantMsgs[0]?.detail?.recoveredByWakeWorker).toBe(true);
      expect(typeof assistantMsgs[0]?.detail?.wakeLastEntryId).toBe("number");
      expect(assistantMsgs[0]?.tokenUsage?.totalTokens).toBe(95);

      const metaAfterOk = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(metaAfterOk?.wakeActive).toBe(false);
      expect(metaAfterOk?.wakeFailureCount).toBe(0);
    } finally {
      await adapter2.executions.release(lease2);
      await adapter2.adapter.close();
    }
  });

  test("wakeDurableSession records backoff when compileRuntimeConfig throws during session refresh", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // First run a normal wake so `this.sessions.get(sessionId)` caches an existing scheduled session.
    const seedExecStore = new SessionExecutionStore(appPool(), "replica-seed-refresh-fail");
    const seedExec = await seedExecStore.acquire(actor, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-seed-refresh-fail");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-refresh-fail"
      },
      wakeMeta: { modelId: MODEL_ID }
    });
    const parked = await Harness.open(
      seedStorage,
      { models: makeScriptedModels([]).models, registry: createRegistry(), identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await parked.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
    await parked.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "First background job", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await parked.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    let failConfig = false;
    const runtimePolicy = {
      id: "pol-pg-1",
      version: "1",
      hash: "pol-pg-hash",
      approvalPolicy: "never" as const,
      sandboxMode: "workspace-write" as const,
      sandboxEgressDomains: [],
      allowCommandExecution: false,
      autoApproveReadOnlyTools: true,
      webSearchMode: "disabled" as const,
      enabledToolIds: [],
      policyEnforcementMode: "enforce" as const,
      developerInstructions: "Be concise."
    };
    const { adapter, executions } = makeAdapter({
      ownerId: "replica-refresh-fail",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Job 1 done" }])]).models,
      compileRuntimeConfigOverride: async () => {
        if (failConfig) throw new Error("config store unavailable");
        return {
          hash: "pg-bundle-1",
          runtimePolicy,
          skills: [],
          mcpServers: [],
          sources: { mcpServers: [], integrationAccounts: {} }
        };
      }
    });

    const lease1 = await executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      await adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease1, model: MODEL_ID });
    } finally {
      await executions.release(lease1);
    }

    // Re-arm wake_active and make compileRuntimeConfig fail on session refresh!
    await superuserPool().query(
      "UPDATE pi_durable_sessions SET wake_active = true, wake_retry_after = NULL WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );
    failConfig = true;
    const lease2 = await executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      await expect(
        adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease2, model: MODEL_ID })
      ).rejects.toThrow("config store unavailable");
    } finally {
      await executions.release(lease2);
      await adapter.close();
    }

    const meta = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
    expect(meta?.wakeFailureCount).toBe(1);
    expect(meta?.wakeRetryAfter).not.toBeNull();
  });

  test("wakeDurableSession pauses cleanly on timeout after making durable progress without counting as a failure", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Seed parked durable work.
    const seedExecStore = new SessionExecutionStore(appPool(), "replica-seed-progress-timeout");
    const seedExec = await seedExecStore.acquire(actor, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-seed-progress-timeout");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-progress-timeout"
      },
      wakeMeta: { modelId: MODEL_ID }
    });
    const seedRegistry = createRegistry();
    const wsPlaceholder = defineExtension({ name: "cogniplane.workspace" });
    seedRegistry.install(wsPlaceholder);
    const parked = await Harness.open(
      seedStorage,
      { models: makeScriptedModels([]).models, registry: seedRegistry, identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await parked.root(BACKGROUND_CONTEXT);
    await root.configure(
      { model: { provider: "anthropic", modelId: VENDOR_MODEL }, extensions: [wsPlaceholder] },
      BACKGROUND_CONTEXT
    );
    await parked.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Long multi-step background job", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await parked.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    // Step 1 makes durable progress (calls write_file), then step 2 stalls past timeoutMs!
    const slowModels = makeScriptedModels([
      makeAssistant([
        {
          type: "toolCall",
          id: "step1-write",
          name: "write_file",
          arguments: { file_path: "/progress.txt", content: "step 1 done" }
        }
      ]),
      async (_ctx, _idx, signal) => {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) return resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return makeAssistant([], { stopReason: "aborted", errorMessage: "Aborted" });
      }
    ]);

    const slice1 = makeAdapter({ ownerId: "replica-slice-1", models: slowModels.models });
    const lease1 = await slice1.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      const res1 = await slice1.adapter.wakeDurableSession({
        tenantId,
        sessionId,
        userId,
        execution: lease1,
        model: MODEL_ID,
        timeoutMs: 350
      });
      // Must NOT throw or increment failure count — durable progress was made!
      expect(res1.wake.active).toBe(true);
    } finally {
      await slice1.executions.release(lease1);
      await slice1.adapter.close();
    }

    const metaAfterSlice1 = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
    expect(metaAfterSlice1?.wakeActive).toBe(true);
    expect(metaAfterSlice1?.wakeFailureCount).toBe(0);
    expect(metaAfterSlice1?.wakeRetryAfter).toBeNull();
  });

  test("wakeDurableSession clears wake and writes a user-visible error message when MAX_WAKE_FAILURES is reached", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // Seed parked work and pre-advance wake_failure_count to 7 (one away from MAX_WAKE_FAILURES = 8).
    const seedExecStore = new SessionExecutionStore(appPool(), "replica-seed-exhaust");
    const seedExec = await seedExecStore.acquire(actor, 60_000);
    await seedExecStore.bindRuntime(seedExec, "rt-seed-exhaust");
    const seedStorage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: seedExec.executionId,
        ownerId: seedExec.ownerId,
        runtimeId: "rt-seed-exhaust"
      },
      wakeMeta: { modelId: MODEL_ID }
    });
    const parked = await Harness.open(
      seedStorage,
      { models: makeScriptedModels([]).models, registry: createRegistry(), identity: { attribution: null } },
      BACKGROUND_CONTEXT
    );
    const root = await parked.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: "anthropic", modelId: VENDOR_MODEL } }, BACKGROUND_CONTEXT);
    await parked.commit(
      async (tx) => {
        await root.admit(tx, { type: "input", content: "Permanently failing job", whenBusy: "reject" });
      },
      BACKGROUND_CONTEXT
    );
    await parked.close(BACKGROUND_CONTEXT);
    await seedExecStore.release(seedExec);

    await superuserPool().query(
      "UPDATE pi_durable_sessions SET wake_failure_count = 7, wake_retry_after = NULL WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );

    const { adapter, executions, messages } = makeAdapter({
      ownerId: "replica-exhaust",
      models: makeScriptedModels([]).models,
      resolveWakeModel: vi.fn().mockResolvedValue({ ok: false as const, message: "model permanently removed" })
    });
    const lease = await executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      await expect(
        adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease })
      ).rejects.toThrow("model permanently removed");
    } finally {
      await executions.release(lease);
      await adapter.close();
    }

    const meta = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
    expect(meta?.wakeActive).toBe(false);
    expect(meta?.wakeAt).toBeNull();
    // Exhaustion resets the counter so later work starts with a full retry budget.
    expect(meta?.wakeFailureCount).toBe(0);
    expect(meta?.wakeRetryAfter).toBeNull();

    const saved = await messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
    const notice = saved.messages.find((m) => m.role === "assistant" && m.status === "error");
    expect(notice?.content).toContain("Background work stopped after repeated failures");
    expect(notice?.detail?.wakeExhausted).toBe(true);
    expect(notice?.detail?.failureCount).toBe(8);

    const audit = await superuserPool().query<{ user_id: string | null; payload: { failureCount: number } }>(
      "SELECT user_id, payload FROM audit_events WHERE tenant_id = $1 AND session_id = $2 AND event_type = 'runtime.wake.exhausted'",
      [tenantId, sessionId]
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.user_id).toBeNull();
    expect(audit.rows[0]?.payload.failureCount).toBe(8);
  });

  test("publication state commits with its message rows, needs the lease when fenced, and rolls back with them", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    const execStore = new SessionExecutionStore(appPool(), "replica-publication");
    const exec = await execStore.acquire(actor, 60_000);
    await execStore.bindRuntime(exec, "rt-publication");
    const storage = await PostgresDurableStorage.open({
      pool: appPool(),
      tenantId,
      sessionId,
      fence: {
        tenantId,
        sessionId,
        userId,
        executionId: exec.executionId,
        ownerId: exec.ownerId,
        runtimeId: "rt-publication"
      }
    });
    const reply = {
      tenantId,
      sessionId,
      userId,
      status: "completed" as const,
      content: "Recovered once",
      detail: { recoveredByWakeWorker: true },
      usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 15, reasoningOutputTokens: 0, totalTokens: 95 },
      modelName: VENDOR_MODEL,
      costUsd: 0.001
    };
    const countRows = async () =>
      (await superuserPool().query("SELECT 1 FROM messages WHERE tenant_id = $1 AND session_id = $2", [tenantId, sessionId]))
        .rows.length;
    try {
      // The session has no Pi Durable row yet: an unfenced write does nothing,
      // and a fenced write creates the row (a first turn records its open row).
      const missing = vi.fn();
      expect(await storage.publish({ fenced: false, executionId: exec.executionId }, missing)).toBeUndefined();
      expect(missing).not.toHaveBeenCalled();
      expect(await storage.readPublication()).toEqual({ kind: "none" });
      await storage.publish({ fenced: true }, async (client, stored) => {
        expect(stored).toEqual({ kind: "none" });
        await MessageStore.insertRecoveredAssistantInTransaction(client, reply);
        return { next: { lastEntryId: 7, usage: {} }, result: undefined };
      });
      expect(await storage.readPublication()).toEqual({ kind: "state", state: { lastEntryId: 7, usage: {} } });
      expect(await countRows()).toBe(1);

      // A failure after the insert rolls back the row and the state together.
      await expect(
        storage.publish({ fenced: true }, async (client) => {
          await MessageStore.insertRecoveredAssistantInTransaction(client, reply);
          throw new Error("crash before commit");
        })
      ).rejects.toThrow("crash before commit");
      expect(await countRows()).toBe(1);
      expect(await storage.readPublication()).toEqual({ kind: "state", state: { lastEntryId: 7, usage: {} } });

      // An unfenced write of the current execution is not superseded; a null state keeps the stored one.
      await storage.publish({ fenced: false, executionId: exec.executionId }, async (_client, _stored, lease) => {
        expect(lease.superseded).toBe(false);
        return { next: null, result: undefined };
      });
      expect(await storage.readPublication()).toEqual({ kind: "state", state: { lastEntryId: 7, usage: {} } });
    } finally {
      await execStore.release(exec);
    }

    // A worker that lost its lease cannot write recovered text.
    await expect(
      storage.publish({ fenced: true }, async (client) => {
        await MessageStore.insertRecoveredAssistantInTransaction(client, reply);
        return { next: { lastEntryId: 8, usage: {} }, result: undefined };
      })
    ).rejects.toThrow();
    expect(await countRows()).toBe(1);
    // A stopped turn can still settle usage after its lease ends.
    await storage.publish({ fenced: false, executionId: exec.executionId }, async (_client, _stored, lease) => {
      expect(lease.superseded).toBe(false);
      return { next: { lastEntryId: 9, usage: {} }, result: undefined };
    });
    expect(await storage.readPublication()).toEqual({ kind: "state", state: { lastEntryId: 9, usage: {} } });

    // A newer execution of the session supersedes the old one.
    const newer = await execStore.acquire(actor, 60_000);
    try {
      await storage.publish({ fenced: false, executionId: exec.executionId }, async (_client, _stored, lease) => {
        expect(lease.superseded).toBe(true);
        return { next: null, result: undefined };
      });
    } finally {
      await execStore.release(newer);
    }

    // The migration marker of an older session reads as a reset.
    await superuserPool().query(
      `UPDATE pi_durable_sessions SET publication = '{"baseline": "existing"}'::jsonb WHERE tenant_id = $1 AND session_id = $2`,
      [tenantId, sessionId]
    );
    expect(await storage.readPublication()).toEqual({ kind: "reset" });
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  });

  test("wakeDurableSession publishes a fixed notice once when the recovered run fails", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };
    await seedParkedWork(actor, "run-fail", "Summarise the quarter");

    // Not retryable for Pi and not a fatal 4xx: the run ends with model_error.
    const models = makeScriptedModels([
      makeAssistant([], { stopReason: "error", errorMessage: "internal secret diagnostic: model produced invalid output" })
    ]);
    const { adapter, executions, messages } = makeAdapter({ ownerId: "replica-run-fail", models: models.models });
    for (let attempt = 0; attempt < 2; attempt++) {
      // Make the second attempt due too, so it reaches the reported-failure check.
      await superuserPool().query(
        "UPDATE pi_durable_sessions SET wake_active = true WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, sessionId]
      );
      const lease = await executions.acquire(actor, 60_000, undefined, "scheduled");
      try {
        const res = await adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease, model: MODEL_ID });
        expect(res.wake.active).toBe(false);
      } finally {
        await executions.release(lease);
      }
    }
    await adapter.close();

    const saved = await messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
    const recovered = saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.status).toBe("error");
    expect(recovered[0]?.content).toBe(
      "Background work stopped before it finished. Send a new message to continue."
    );
    expect(recovered[0]?.content).not.toContain("secret diagnostic");
    expect(recovered[0]?.detail?.wakeRunFailure).toBe("model_error");
    // The failed call's usage is recorded: the provider charged it.
    expect(recovered[0]?.tokenUsage?.totalTokens).toBe(95);
  });

  test.each(["503 Service Unavailable", "429 rate limit exceeded"])(
    "wakeDurableSession keeps a transient provider error (%s) as a durable retry and publishes after the retry",
    async (providerError) => {
      const tenantId = await seedTenant();
      const userId = await seedUser();
      await seedMembership(tenantId, userId);
      const sessionId = await seedSession(tenantId, userId);
      const actor: ExecutionActor = { tenantId, sessionId, userId };
      await seedParkedWork(actor, `transient-${providerError.slice(0, 3)}`, "Build the weekly digest");

      // Slice 1: the provider fails; Pi sleeps for a retry. No failure is recorded.
      const first = makeAdapter({
        ownerId: "replica-transient-1",
        models: makeScriptedModels([makeAssistant([], { stopReason: "error", errorMessage: providerError })]).models
      });
      const lease1 = await first.executions.acquire(actor, 60_000, undefined, "scheduled");
      let retryAt = 0;
      try {
        const res = await first.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease1, model: MODEL_ID });
        expect(res.wake.active).toBe(false);
        retryAt = res.wake.at ?? 0;
        expect(retryAt).toBeGreaterThan(Date.now() - 1_000);
      } finally {
        await first.executions.release(lease1);
        await first.adapter.close();
      }
      const meta1 = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(meta1?.wakeAt).not.toBeNull();
      expect(meta1?.wakeFailureCount).toBe(0);
      const saved1 = await first.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      expect(saved1.messages.filter((m) => m.detail?.recoveredByWakeWorker === true)).toHaveLength(0);

      // Slice 2: the stored row says active, but Pi holds only a sleeping task that is
      // not due. The wake must return at once, not wait for the turn timeout.
      await superuserPool().query(
        "UPDATE pi_durable_sessions SET wake_active = true WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, sessionId]
      );
      const early = makeAdapter({ ownerId: "replica-transient-early", models: makeScriptedModels([]).models });
      const leaseEarly = await early.executions.acquire(actor, 60_000, undefined, "scheduled");
      const startedAt = Date.now();
      try {
        const res = await early.adapter.wakeDurableSession({
          tenantId,
          sessionId,
          userId,
          execution: leaseEarly,
          model: MODEL_ID,
          timeoutMs: 20_000
        });
        expect(Date.now() - startedAt).toBeLessThan(4_000);
        expect(res.wake.active).toBe(false);
        expect(res.wake.at).toBe(retryAt);
      } finally {
        await early.executions.release(leaseEarly);
        await early.adapter.close();
      }
      const metaEarly = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(metaEarly?.wakeActive).toBe(false);
      expect(metaEarly?.wakeFailureCount).toBe(0);

      // Slice 3: after the retry time, a wake continues the run and publishes.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, retryAt - Date.now()) + 250));
      const third = makeAdapter({
        ownerId: "replica-transient-3",
        models: makeScriptedModels([makeAssistant([{ type: "text", text: "Digest ready" }])]).models
      });
      const lease3 = await third.executions.acquire(actor, 60_000, undefined, "scheduled");
      try {
        const res = await third.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease3, model: MODEL_ID });
        expect(res.wake.active).toBe(false);
      } finally {
        await third.executions.release(lease3);
        await third.adapter.close();
      }
      const saved3 = await third.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      const recovered = saved3.messages.filter((m) => m.detail?.recoveredByWakeWorker === true);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.status).toBe("completed");
      expect(recovered[0]?.content).toBe("Digest ready");
      // Both model calls count: the failed one and the answer.
      expect(recovered[0]?.tokenUsage?.totalTokens).toBe(190);
    },
    30_000
  );

  test("a wake retry after the publication committed but the wake did not finish adds nothing", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };
    await seedParkedWork(actor, "commit-crash", "Write the release notes");

    // Attempt 1: the publication commits, then the process "crashes" before the
    // wake clears its row.
    const original = PostgresDurableStorage.prototype.publish;
    const publish = vi.spyOn(PostgresDurableStorage.prototype, "publish").mockImplementationOnce(async function (
      this: PostgresDurableStorage,
      ...args: Parameters<PostgresDurableStorage["publish"]>
    ) {
      await original.apply(this, args);
      throw new Error("crash after publication commit");
    });
    const first = makeAdapter({
      ownerId: "replica-commit-crash-1",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Release notes v2" }])]).models
    });
    const lease1 = await first.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      await expect(
        first.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease1, model: MODEL_ID })
      ).rejects.toThrow("crash after publication commit");
    } finally {
      publish.mockRestore();
      await first.executions.release(lease1);
      await first.adapter.close();
    }

    // Attempt 2: the stored state shows the reply as published.
    await superuserPool().query(
      "UPDATE pi_durable_sessions SET wake_retry_after = NULL WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );
    const second = makeAdapter({ ownerId: "replica-commit-crash-2", models: makeScriptedModels([]).models });
    const lease2 = await second.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      const res = await second.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease2, model: MODEL_ID });
      expect(res.wake.active).toBe(false);
    } finally {
      await second.executions.release(lease2);
      await second.adapter.close();
    }
    const saved = await second.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
    const recovered = saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true);
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.content).toBe("Release notes v2");
    expect(recovered[0]?.tokenUsage?.totalTokens).toBe(95);
    const meta = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
    expect(meta?.wakeActive).toBe(false);
  });

  test("a wake after a failed first turn never republishes seeded pre-cutover history", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const actor: ExecutionActor = { tenantId, sessionId, userId };

    // The first turn records no publication state, as when the replica dies
    // between the seed commit and any later publication.
    const reconcile = vi.spyOn(publicationMethods, "reconcilePublication").mockResolvedValue(undefined);
    const finish = vi.spyOn(publicationMethods, "finishInteractivePublication").mockResolvedValue(false);
    try {
      const turnModels = makeScriptedModels([
        makeAssistant([], { stopReason: "error", errorMessage: "model produced invalid output" })
      ]);
      const first = makeAdapter({
        ownerId: "replica-seed-crash",
        models: turnModels.models,
        savedMessages: [
          { messageId: "m-old-1", role: "user", content: "Remember PEGASUS-7", userId },
          { messageId: "m-old-2", role: "assistant", content: "OLD REPLY PEGASUS-7", userId },
          { messageId: "m-new-user", role: "user", content: "What did I ask?", userId }
        ]
      });
      const exec = await first.executions.acquire(actor, 60_000);
      try {
        const ref = await first.adapter.createSession({ ...actor, execution: exec });
        const events = await collect(
          first.adapter.runMessageAGUI(ref, {
            prompt: "What did I ask?",
            assistantMessageId: "m-new-asst",
            toolContextId: null,
            model: MODEL_ID
          })
        );
        expect(events).toContainEqual(expect.objectContaining({ type: EventType.RUN_ERROR }));
        expect(turnModels.capturedContexts).toHaveLength(1);
      } finally {
        await first.executions.release(exec);
        await first.adapter.close();
      }

      reconcile.mockRestore();
      finish.mockRestore();
      expect(await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId)).not.toBeNull();
      // A replica that dies during the turn leaves the wake active.
      await superuserPool().query(
        "UPDATE pi_durable_sessions SET wake_active = true WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, sessionId]
      );
      const second = makeAdapter({ ownerId: "replica-seed-wake", models: makeScriptedModels([]).models });
      const lease = await second.executions.acquire(actor, 60_000, undefined, "scheduled");
      try {
        await second.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease, model: MODEL_ID });
      } finally {
        await second.executions.release(lease);
        await second.adapter.close();
      }
      const saved = await second.messages.listBySession(tenantId, sessionId, userId, { limit: 20 });
      const recovered = saved.messages.filter((msg) => msg.detail?.recoveredByWakeWorker === true);
      // The wake reports the failed turn (no state recorded it), but not the seeded reply.
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.content).not.toContain("OLD REPLY PEGASUS-7");
    } finally {
      reconcile.mockRestore();
      finish.mockRestore();
    }
  });
});

type PublicationMethods = {
  reconcilePublication: (...args: unknown[]) => Promise<void>;
  finishInteractivePublication: (...args: unknown[]) => Promise<boolean>;
};
const publicationMethods = PiDurableRuntimeAdapter.prototype as unknown as PublicationMethods;

/** Runs one interactive turn with an assistant row, as the stream writer creates it. */
async function runTurnWithRow(
  harness: ReturnType<typeof makeAdapter>,
  actor: ExecutionActor,
  prompt: string
): Promise<{ messageId: string; events: BaseEvent[] }> {
  const row = await harness.messages.create({
    tenantId: actor.tenantId,
    sessionId: actor.sessionId,
    userId: actor.userId,
    role: "assistant",
    status: "pending",
    content: ""
  });
  const exec = await harness.executions.acquire(actor, 60_000);
  try {
    const ref = await harness.adapter.createSession({ ...actor, execution: exec });
    const events = await collect(
      harness.adapter.runMessageAGUI(ref, {
        prompt,
        assistantMessageId: row.messageId,
        toolContextId: null,
        model: MODEL_ID
      })
    );
    return { messageId: row.messageId, events };
  } finally {
    await harness.executions.release(exec);
  }
}

async function readPublicationColumn(tenantId: string, sessionId: string): Promise<Record<string, unknown> | null> {
  const { rows } = await superuserPool().query<{ publication: Record<string, unknown> | null }>(
    "SELECT publication FROM pi_durable_sessions WHERE tenant_id = $1 AND session_id = $2",
    [tenantId, sessionId]
  );
  return rows[0]?.publication ?? null;
}

async function latestRootEntry(tenantId: string, sessionId: string): Promise<number> {
  const { rows } = await superuserPool().query<{ id: string | null }>(
    "SELECT max(id) AS id FROM pi_durable_entries WHERE tenant_id = $1 AND session_id = $2 AND conversation_id = 1",
    [tenantId, sessionId]
  );
  return Number(rows[0]?.id ?? 0);
}

async function runWake(
  actor: ExecutionActor,
  ownerId: string,
  models: Models,
  options: { publicationScanEntries?: number } = {}
): Promise<void> {
  const wake = makeAdapter({ ownerId, models, ...options });
  const lease = await wake.executions.acquire(actor, 60_000, undefined, "scheduled");
  try {
    await wake.adapter.wakeDurableSession({ ...actor, execution: lease, model: MODEL_ID });
  } finally {
    await wake.executions.release(lease);
    await wake.adapter.close();
  }
}

async function makeWakeDue(tenantId: string, sessionId: string): Promise<void> {
  await superuserPool().query(
    "UPDATE pi_durable_sessions SET wake_active = true, wake_retry_after = NULL WHERE tenant_id = $1 AND session_id = $2",
    [tenantId, sessionId]
  );
}

describe.skipIf(!adminDatabaseUrl())("PiDurableRuntimeAdapter publication state", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await superuserPool().query("UPDATE pi_durable_sessions SET wake_active = false, wake_at = NULL");
  });

  async function seedActor(): Promise<ExecutionActor> {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const { sessionId } = await new SessionStore(appPool()).create(tenantId, userId, "Publication test");
    return { tenantId, sessionId, userId };
  }

  test.each(["write_file", "delete"])("a failed %s cannot overwrite another replica's file on the next lease", async (name) => {
    const actor = await seedActor();
    const file = { file_path: "/report.txt" };
    const write = (content: string) => makeAssistant([
      { type: "toolCall", id: content, name: "write_file", arguments: { ...file, content } }
    ]);
    const done = makeAssistant([{ type: "text", text: "Done" }]);
    const a = makeAdapter({
      ownerId: "a",
      models: makeScriptedModels([
        name === "delete" ? makeAssistant([{ type: "toolCall", id: "delete", name, arguments: file }]) : write("old A"),
        done
      ]).models
    });
    const b = makeAdapter({ ownerId: "b", models: makeScriptedModels([write("seed"), done, write("new B"), done]).models });
    const c = makeAdapter({ ownerId: "c", models: makeScriptedModels([]).models });
    const read = async () => {
      const execution = await c.executions.acquire(actor, 60_000);
      try {
        await c.adapter.createSession({ ...actor, execution });
        return new TextDecoder().decode(await c.adapter.readRuntimeFile(actor.sessionId, file.file_path));
      } finally {
        await c.executions.release(execution);
      }
    };
    try {
      expect(textOf((await runTurnWithRow(b, actor, "Seed file")).events)).toBe("Done");
      const original = PostgresDurableStorage.prototype.commit;
      let injected = false;
      const failure = vi.spyOn(PostgresDurableStorage.prototype, "commit").mockImplementation(async function (
        this: PostgresDurableStorage, batches, receive, context
      ) {
        if (!injected && batches.some((batch) => batch.some((change) =>
          change.type === "document.change" && JSON.stringify(change).includes(file.file_path)
        ))) {
          injected = true;
          throw new Error("Failed to commit report");
        }
        return original.call(this, batches, receive, context);
      });
      const failed = await runTurnWithRow(a, actor, "Change file");
      failure.mockRestore();
      expect(injected).toBe(true);
      expect(failed.events).toContainEqual(expect.objectContaining({ type: EventType.RUN_ERROR }));
      expect(textOf((await runTurnWithRow(b, actor, "Replace file")).events)).toBe("Done");
      expect(await read()).toBe("new B");
      expect(textOf((await runTurnWithRow(a, actor, "No file operation")).events)).toBe("Done");
      expect(await read()).toBe("new B");
    } finally {
      await Promise.all([a.adapter.close(), b.adapter.close(), c.adapter.close()]);
    }
  });

  test("an interactive turn shows background output that a crashed wake did not publish", async () => {
    const actor = await seedActor();
    const { tenantId, sessionId, userId } = actor;
    await seedParkedWork(actor, "turn-start", "Draft the plan");

    // The wake runs the work, then dies before it publishes.
    const reconcile = vi
      .spyOn(publicationMethods, "reconcilePublication")
      .mockRejectedValueOnce(new Error("worker died before publication"));
    const wake = makeAdapter({
      ownerId: "replica-turn-start-wake",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Plan drafted" }])]).models
    });
    const lease = await wake.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      await expect(
        wake.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease, model: MODEL_ID })
      ).rejects.toThrow("worker died before publication");
    } finally {
      reconcile.mockRestore();
      await wake.executions.release(lease);
      await wake.adapter.close();
    }

    // The user sends a message before the wake retries.
    const turn = makeAdapter({
      ownerId: "replica-turn-start",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Here is the next step" }])]).models
    });
    try {
      const { messageId, events } = await runTurnWithRow(turn, actor, "What next?");
      expect(textOf(events)).toBe("Here is the next step");
      const saved = await turn.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      const recovered = saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.content).toBe("Plan drafted");
      expect(recovered[0]?.tokenUsage?.totalTokens).toBe(95);
      expect(saved.messages.find((m) => m.messageId === messageId)?.tokenUsage?.totalTokens).toBe(95);
      expect((await readPublicationColumn(tenantId, sessionId))?.openMessageId).toBeUndefined();
    } finally {
      await turn.adapter.close();
    }

    // A later wake shows nothing again.
    await makeWakeDue(tenantId, sessionId);
    const later = makeAdapter({ ownerId: "replica-turn-start-later", models: makeScriptedModels([]).models });
    const laterLease = await later.executions.acquire(actor, 60_000, undefined, "scheduled");
    try {
      await later.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: laterLease, model: MODEL_ID });
    } finally {
      await later.executions.release(laterLease);
      await later.adapter.close();
    }
    const after = await later.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
    expect(after.messages.filter((m) => m.detail?.recoveredByWakeWorker === true)).toHaveLength(1);
    expect(after.messages.filter((m) => m.role === "assistant")).toHaveLength(2);
  });

  test("a turn that did not record its end gets its usage once and its saved text is not shown again", async () => {
    const actor = await seedActor();
    const { tenantId, sessionId, userId } = actor;

    // Turn 1 answers and the stream writer saves the reply, but the end record is lost.
    const finish = vi.spyOn(publicationMethods, "finishInteractivePublication").mockResolvedValueOnce(false);
    const first = makeAdapter({
      ownerId: "replica-open-1",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Answer A" }])]).models
    });
    let firstRow: string;
    try {
      firstRow = (await runTurnWithRow(first, actor, "Question A")).messageId;
      await first.messages.updateContent(tenantId, firstRow, userId, "completed", "Answer A");
    } finally {
      finish.mockRestore();
      await first.adapter.close();
    }
    expect((await readPublicationColumn(tenantId, sessionId))?.openMessageId).toBe(firstRow);

    // Turn 2 records turn 1's usage on turn 1's row and shows no text again.
    const second = makeAdapter({
      ownerId: "replica-open-2",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Answer B" }])]).models
    });
    try {
      const { messageId: secondRow } = await runTurnWithRow(second, actor, "Question B");
      const saved = await second.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      const assistants = saved.messages.filter((m) => m.role === "assistant");
      expect(assistants.map((m) => m.messageId)).toEqual([firstRow, secondRow]);
      expect(assistants[0]?.content).toBe("Answer A");
      expect(assistants[0]?.tokenUsage?.totalTokens).toBe(95);
      expect(assistants[1]?.tokenUsage?.totalTokens).toBe(95);
    } finally {
      await second.adapter.close();
    }
  });

  test.each(["pending", "swept", "published"] as const)(
    "recovery saves the answer and usage once when the writer stops with a %s reply",
    async (stage) => {
      const actor = await seedActor();
      const { tenantId, sessionId, userId } = actor;
      const { stores, send } = await buildMessageApp({
        tenantId, auth: { userId },
        models: makeScriptedModels([makeAssistant([{ type: "text", text: "Answer" }])]).models
      });
      // The writer cannot save checkpoints or final status after the initial insert.
      vi.spyOn(stores.messages, "updateContent").mockRejectedValue(new Error("writer offline"));
      if (stage !== "published") {
        // Fail after saving the text. The transaction must roll back the text and cursor together.
        vi.spyOn(MessageStore, "addTokenUsageInTransaction").mockRejectedValueOnce(new Error("usage write failed"));
      }
      const response = await send(sessionId, "Question");
      expect(response.body).toContain("Answer");
      expect(response.body).toContain("RUN_ERROR");
      const replies = async () => (await stores.messages.listBySession(tenantId, sessionId, userId, { limit: 10 }))
        .messages.filter((m) => m.role === "assistant");
      const rowId = (await replies())[0]!.messageId;
      if (stage === "published") {
        expect(await replies()).toMatchObject([{ status: "completed", content: "Answer" }]);
        await makeWakeDue(tenantId, sessionId);
      } else {
        expect(await replies()).toMatchObject([{ status: "pending", content: "" }]);
        expect((await readPublicationColumn(tenantId, sessionId))?.openMessageId).toBe(rowId);
        expect((await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId))?.wakeActive).toBe(true);
      }
      if (stage === "swept") {
        await superuserPool().query(
          "UPDATE messages SET updated_at = now() - interval '2 minutes' WHERE message_id = $1", [rowId]
        );
        await new SessionExecutionStore(maintenancePool()).sweepOrphanedReplies(60_000);
        const [swept] = await replies();
        expect(swept?.status).toBe("interrupted");
        expect(swept?.detail).not.toHaveProperty("interruptedBySweep");
      }
      await runWake(actor, "first-retry", makeScriptedModels([]).models, { publicationScanEntries: 1 });
      await makeWakeDue(tenantId, sessionId);
      await runWake(actor, "second-retry", makeScriptedModels([]).models);
      expect(await replies()).toMatchObject([{
        messageId: rowId, status: "completed", content: "Answer", tokenUsage: { totalTokens: 95 }
      }]);
      expect((await readPublicationColumn(tenantId, sessionId))?.openMessageId).toBeUndefined();
    }
  );

  test.each(["stop", "revocation"])("an orphan sweep cannot reopen a reply after %s", async (reason) => {
    const actor = await seedActor();
    const { tenantId, sessionId, userId } = actor;
    const first = makeAdapter({
      ownerId: "cancel-before-publication",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Cancelled answer" }])]).models
    });
    vi.spyOn(publicationMethods, "finishInteractivePublication").mockImplementationOnce(async () => {
      if (reason === "stop") {
        await first.executions.stopAndGetOwner(actor);
      } else {
        await withTenantScope(appPool(), tenantId, (db) => releaseAccountSandboxes(db, tenantId, [userId]));
      }
      return false;
    });
    let rowId: string;
    try {
      rowId = (await runTurnWithRow(first, actor, "Question")).messageId;
    } finally {
      await first.adapter.close();
    }
    expect((await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId))?.wakeActive).toBe(false);
    await superuserPool().query(
      "UPDATE messages SET updated_at = now() - interval '2 minutes' WHERE message_id = $1", [rowId]
    );
    await new SessionExecutionStore(maintenancePool()).sweepOrphanedReplies(60_000);
    const next = makeAdapter({
      ownerId: "after-cancellation", publicationScanEntries: 1,
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Next answer" }])]).models
    });
    try {
      await runTurnWithRow(next, actor, "Next question");
      const saved = await next.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      expect(saved.messages).toMatchObject([
        { messageId: rowId, status: "interrupted", content: "" },
        { status: "completed", content: "Next answer" }
      ]);
    } finally {
      await next.adapter.close();
    }
  });

  test("an interactive turn records the usage of a failed model call on its row", async () => {
    const actor = await seedActor();
    const turn = makeAdapter({
      ownerId: "replica-failed-usage",
      models: makeScriptedModels([
        makeAssistant([], { stopReason: "error", errorMessage: "model produced invalid output" })
      ]).models
    });
    try {
      const { messageId, events } = await runTurnWithRow(turn, actor, "Try this");
      expect(events.some((e) => e.type === EventType.RUN_ERROR)).toBe(true);
      const saved = await turn.messages.listBySession(actor.tenantId, actor.sessionId, actor.userId, { limit: 10 });
      expect(saved.messages.find((m) => m.messageId === messageId)?.tokenUsage?.totalTokens).toBe(95);
    } finally {
      await turn.adapter.close();
    }
  });

  test(
    "wakeDurableSession does not count a subagent's rate limit as a wake failure",
    async () => {
      const actor = await seedActor();
      const { tenantId, sessionId, userId } = actor;
      await seedParkedWork(actor, "subagent-429", "Research the topic");

      // Slice 1: the subagent gets a 429; Pi keeps the retry in the subagent's conversation.
      const first = makeAdapter({
        ownerId: "replica-subagent-429-1",
        models: makeScriptedModels([
          makeAssistant([
            {
              type: "toolCall",
              id: "tc-sub-research",
              name: "task",
              arguments: { description: "Research the topic", subagent_type: "general-purpose" }
            }
          ]),
          makeAssistant([], { stopReason: "error", errorMessage: "429 rate limit exceeded" })
        ]).models
      });
      const lease1 = await first.executions.acquire(actor, 60_000, undefined, "scheduled");
      let retryAt = 0;
      try {
        const res = await first.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease1, model: MODEL_ID });
        retryAt = res.wake.at ?? 0;
        expect(retryAt).toBeGreaterThan(Date.now() - 1_000);
      } finally {
        await first.executions.release(lease1);
        await first.adapter.close();
      }
      const meta1 = await PostgresDurableStorage.readWakeMetadata(appPool(), tenantId, sessionId);
      expect(meta1?.wakeFailureCount).toBe(0);
      expect(meta1?.wakeRetryAfter).toBeNull();

      // Slice 2: after the retry time, the subagent and the root finish.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, retryAt - Date.now()) + 250));
      const second = makeAdapter({
        ownerId: "replica-subagent-429-2",
        models: makeScriptedModels([
          makeAssistant([{ type: "text", text: "Findings" }]),
          makeAssistant([{ type: "text", text: "Summary ready" }])
        ]).models
      });
      const lease2 = await second.executions.acquire(actor, 60_000, undefined, "scheduled");
      try {
        await second.adapter.wakeDurableSession({ tenantId, sessionId, userId, execution: lease2, model: MODEL_ID });
      } finally {
        await second.executions.release(lease2);
        await second.adapter.close();
      }
      const saved = await second.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      const recovered = saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true);
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.content).toBe("Summary ready");
      // Root and subagent calls count, the failed call included.
      expect(recovered[0]?.tokenUsage?.totalTokens).toBe(380);
    },
    30_000
  );

  test("a turn does not run when its turn-start publication fails", async () => {
    const actor = await seedActor();
    const { tenantId, sessionId, userId } = actor;
    vi.spyOn(publicationMethods, "reconcilePublication").mockRejectedValueOnce(new Error("pool timeout at turn start"));
    const scripted = makeScriptedModels([makeAssistant([{ type: "text", text: "Must not run" }])]);
    const failing = makeAdapter({ ownerId: "replica-start-fail", models: scripted.models });
    try {
      const { events } = await runTurnWithRow(failing, actor, "Question");
      const runError = events.find((e) => e.type === EventType.RUN_ERROR) as { message?: string } | undefined;
      expect(runError).toBeDefined();
      expect(runError?.message).not.toContain("pool timeout");
      expect(textOf(events)).toBe("");
    } finally {
      await failing.adapter.close();
    }
    // No model call and no submission: the end record has nothing to move past.
    expect(scripted.capturedContexts).toHaveLength(0);
    const submissions = await superuserPool().query(
      "SELECT 1 FROM pi_durable_submissions WHERE tenant_id = $1 AND session_id = $2",
      [tenantId, sessionId]
    );
    expect(submissions.rows).toHaveLength(0);

    // The next turn runs normally.
    const next = makeAdapter({
      ownerId: "replica-start-fail-next",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Answer" }])]).models
    });
    try {
      const { messageId, events } = await runTurnWithRow(next, actor, "Question again");
      expect(textOf(events)).toBe("Answer");
      const saved = await next.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      expect(saved.messages.find((m) => m.messageId === messageId)?.tokenUsage?.totalTokens).toBe(95);
      expect(saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true)).toHaveLength(0);
    } finally {
      await next.adapter.close();
    }
  });

  test("a replaced lease leaves the answer and usage for the next publication", async () => {
    const actor = await seedActor();
    const { tenantId, sessionId, userId } = actor;
    // Before the turn end, a newer execution takes the session lease.
    const original = publicationMethods.finishInteractivePublication;
    vi.spyOn(publicationMethods, "finishInteractivePublication").mockImplementationOnce(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      await superuserPool().query(
        "UPDATE session_executions SET execution_id = $3, status = 'finished' WHERE tenant_id = $1 AND session_id = $2",
        [tenantId, sessionId, `replaced-${sessionId}`]
      );
      return original.apply(this, args);
    });
    const turn = makeAdapter({
      ownerId: "replica-superseded",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Answer A" }])]).models
    });
    let rowId: string;
    try {
      rowId = (await runTurnWithRow(turn, actor, "Question A")).messageId;
      await turn.messages.updateContent(tenantId, rowId, userId, "completed", "Answer A");
    } finally {
      await turn.adapter.close();
    }
    const state = await readPublicationColumn(tenantId, sessionId);
    expect(state?.openMessageId).toBe(rowId);
    expect(Number(state?.lastEntryId)).toBeLessThan(await latestRootEntry(tenantId, sessionId));
    // The usage waits for the next publication.
    expect(state?.usage).toEqual({});
    let saved = await turn.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
    expect(saved.messages.find((m) => m.messageId === rowId)?.tokenUsage).toBeFalsy();

    // The next wake records the usage once and shows no text again.
    await makeWakeDue(tenantId, sessionId);
    await runWake(actor, "replica-superseded-wake", makeScriptedModels([]).models);
    saved = await turn.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
    const assistants = saved.messages.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.content).toBe("Answer A");
    expect(assistants[0]?.tokenUsage?.totalTokens).toBe(95);
  });

  test("a publication larger than one transaction goes out in several and ends at the newest entry", async () => {
    const actor = await seedActor();
    const { tenantId, sessionId, userId } = actor;
    await seedParkedWork(actor, "scan-rounds", "Write the report");
    await runWake(
      actor,
      "replica-scan-rounds-wake",
      makeScriptedModels([makeAssistant([{ type: "text", text: "Report ready" }])]).models,
      { publicationScanEntries: 1 }
    );
    let saved = await new MessageStore(appPool()).listBySession(tenantId, sessionId, userId, { limit: 10 });
    let recovered = saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true);
    expect(recovered.map((m) => m.content)).toEqual(["Report ready"]);
    expect(recovered[0]?.tokenUsage?.totalTokens).toBe(95);
    expect((await readPublicationColumn(tenantId, sessionId))?.lastEntryId).toBe(await latestRootEntry(tenantId, sessionId));

    // A turn that reads one entry per transaction still opens and closes its own row.
    const turn = makeAdapter({
      ownerId: "replica-scan-rounds-turn",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Next answer" }])]).models,
      publicationScanEntries: 1
    });
    try {
      const { messageId } = await runTurnWithRow(turn, actor, "And then?");
      saved = await turn.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      recovered = saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true);
      expect(recovered).toHaveLength(1);
      expect(saved.messages.find((m) => m.messageId === messageId)?.tokenUsage?.totalTokens).toBe(95);
      const state = await readPublicationColumn(tenantId, sessionId);
      expect(state?.openMessageId).toBeUndefined();
      expect(state?.lastEntryId).toBe(await latestRootEntry(tenantId, sessionId));
    } finally {
      await turn.adapter.close();
    }
  });

  test("a session that migration 110 marked does not show its history again or count its usage twice", async () => {
    const actor = await seedActor();
    const { tenantId, sessionId, userId } = actor;
    const first = makeAdapter({
      ownerId: "replica-marked-1",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "Old answer" }])]).models
    });
    try {
      const { messageId } = await runTurnWithRow(first, actor, "Old question");
      await first.messages.updateContent(tenantId, messageId, userId, "completed", "Old answer");
    } finally {
      await first.adapter.close();
    }
    await superuserPool().query(
      `UPDATE pi_durable_sessions SET publication = '{"baseline": "existing"}'::jsonb WHERE tenant_id = $1 AND session_id = $2`,
      [tenantId, sessionId]
    );

    const second = makeAdapter({
      ownerId: "replica-marked-2",
      models: makeScriptedModels([makeAssistant([{ type: "text", text: "New answer" }])]).models
    });
    try {
      const { messageId } = await runTurnWithRow(second, actor, "New question");
      const saved = await second.messages.listBySession(tenantId, sessionId, userId, { limit: 10 });
      expect(saved.messages.filter((m) => m.detail?.recoveredByWakeWorker === true)).toHaveLength(0);
      expect(saved.messages.filter((m) => m.role === "assistant")).toHaveLength(2);
      expect(saved.messages.find((m) => m.messageId === messageId)?.tokenUsage?.totalTokens).toBe(95);
      expect((await readPublicationColumn(tenantId, sessionId))?.lastEntryId).toBe(await latestRootEntry(tenantId, sessionId));
    } finally {
      await second.adapter.close();
    }
  });
});

describe.skipIf(!adminDatabaseUrl())("PiDurableWakeWorker discovery query", () => {
  afterEach(async () => {
    await superuserPool().query("UPDATE pi_durable_sessions SET wake_active = false, wake_at = NULL");
  });

  test("leaves out capped users and running sessions before its row limit", async () => {
    const tenantId = await seedTenant();
    const capped = await seedUser();
    const other = await seedUser();
    await seedMembership(tenantId, capped);
    await seedMembership(tenantId, other);
    // The capped user's sessions are due first and fill the row limit (4 for one slot).
    const cappedSessions: string[] = [];
    for (let i = 0; i < 4; i++) cappedSessions.push(await seedSession(tenantId, capped));
    const otherSessions = [await seedSession(tenantId, other), await seedSession(tenantId, other)];
    const due = [...cappedSessions, ...otherSessions];
    for (const [i, sessionId] of due.entries()) {
      await superuserPool().query(
        "INSERT INTO pi_durable_sessions (tenant_id, session_id, wake_active, wake_at) VALUES ($1, $2, true, now() - make_interval(secs => $3))",
        [tenantId, sessionId, 600 - i]
      );
    }

    const woken: string[] = [];
    const worker = new PiDurableWakeWorker({
      privilegedDb: maintenancePool(),
      executions: new SessionExecutionStore(appPool(), "replica-discovery"),
      runtime: {
        wakeDurableSession: async (input) => {
          woken.push(input.sessionId);
          return { wake: { active: false } };
        }
      },
      logger: createSilentLogger(),
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxConcurrent: 1
    });
    const internals = worker as unknown as {
      cappedUsers: Map<string, number>;
      findDueSessions: (limit: number, users: string[], sessions: string[]) => Promise<Array<{ sessionId: string }>>;
    };
    try {
      internals.cappedUsers.set(`${tenantId}:${capped}`, Date.now() + 60_000);
      expect(await worker.tick()).toBe(1);
      await worker.waitForInFlight();
      expect(woken).toEqual([otherSessions[0]]);

      // A session that runs on this worker is left out before the limit too.
      const rows = await internals.findDueSessions(1, [`${tenantId}:${capped}`], [`${tenantId}:${otherSessions[0]}`]);
      expect(rows.map((r) => r.sessionId)).toEqual([otherSessions[1]]);
    } finally {
      await worker.stop();
    }
  });
});
