// Phase 2 end-to-end PostgreSQL integration test for PiDurableRuntimeAdapter:
// - Real `app_user` pool + FORCE ROW LEVEL SECURITY + SessionExecutionStore WriteFence
// - Real ApprovalStore, AuditEventStore, SessionStore, TenantMemberStore, PostgresDurableStorage
// - Durable multi-turn conversation + StateWorkspace virtual file hydration across
//   brand-new adapter instances (replica switch / idle teardown)
// - Step-atomic approvals backed by real `approvals` rows (approve + sibling-blocking reject)
// - `purgeSessionData` removing all `pi_durable_*` rows for the purged session only

import { EventType, type BaseEvent } from "@ag-ui/client";
import type { AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, test, vi } from "vitest";

import { ActiveTurnsRegistry } from "../services/active-turns-registry.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { ApprovalStore } from "../services/auth/approval-store.js";
import type { DynamicConfigService } from "../services/dynamic-config-service.js";
import type { ModelSpendingStore } from "../services/model-spending-store.js";
import { PiDurableRuntimeAdapter } from "../services/pi-durable/pi-durable-runtime-adapter.js";
import { RuntimeSessionStore } from "../services/runtime/runtime-session-store.js";
import { SessionExecutionStore, type ExecutionActor } from "../services/session-execution-store.js";
import { SessionStore } from "../services/session-store.js";
import { TenantMemberStore } from "../services/tenant-member-store.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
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
    AGENT_RUNTIME: "pi-durable",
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
});
