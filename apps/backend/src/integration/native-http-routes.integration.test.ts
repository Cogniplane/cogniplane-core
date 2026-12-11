// End-to-end HTTP route integration suite for the opt-in native runtime
// (`AGENT_RUNTIME=native`) over real Fastify routes and real PostgreSQL (`app_user` + RLS):
// - POST /messages SSE streaming -> native approval_required -> POST /approvals/:id -> RUN_FINISHED
// - Multi-turn persistence in `agent_threads*` (native_owned = true) + `public.messages`
// - Session purge cleaning BOTH `agent_threads*` and residual `deep_agents.*` rows without touching siblings.

import Fastify from "fastify";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { AVAILABLE_MODELS } from "../domain/models.js";
import { registerApprovalRoutes } from "../routes/approvals.js";
import { registerMessageRoutes, type MessageRouteStores } from "../routes/messages.js";
import { registerSessionRoutes } from "../routes/sessions.js";
import { ActiveTurnsRegistry } from "../services/active-turns-registry.js";
import type { ModelTransport, ProviderCallRequest } from "../services/agent-runtime/providers/types.js";
import { NativeRuntimeAdapter } from "../services/agent-runtime/runtime-adapter.js";
import { createNativeSessionRuntime } from "../services/agent-runtime/session-runtime.js";
import { PostgresAgentThreadStore, purgeLegacyDeepAgentsThread } from "../services/agent-runtime/thread-store.js";
import { AuditEventStore } from "../services/audit-event-store.js";
import { ApprovalStore } from "../services/auth/approval-store.js";
import { ToolExecutionContextStore } from "../services/auth/tool-execution-context-store.js";
import { MessageStore } from "../services/message-store.js";
import { ModelSpendingStore } from "../services/model-spending-store.js";
import { ProjectStore } from "../services/project-store.js";
import { RuntimeSessionStore } from "../services/runtime/runtime-session-store.js";
import { SessionExecutionStore } from "../services/session-execution-store.js";
import { SessionStore } from "../services/session-store.js";
import type { TenantSettingsRecord } from "../services/tenant-settings-store.js";
import { testTurnControls } from "../test-helpers/composition-stubs.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { testRuntimePolicy } from "../test-helpers/test-runtime-policy.js";
import { adminDatabaseUrl, appPool, superuserPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

describe.skipIf(!adminDatabaseUrl())("native agent runtime over HTTP routes (PostgreSQL app_user + RLS)", () => {
  test("POST /messages + POST /approvals streams AG-UI, persists native thread state, and continues on turn 2", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);

    const config = createTestConfig({ AGENT_RUNTIME: "native" });
    const stores = {
      sessions: new SessionStore(appPool()),
      messages: new MessageStore(appPool()),
      executions: new SessionExecutionStore(appPool(), "native-http-test"),
      projects: new ProjectStore(appPool()),
      approvals: new ApprovalStore(appPool()),
      auditEvents: new AuditEventStore(appPool()),
      toolContexts: new ToolExecutionContextStore(appPool()),
      modelSpending: new ModelSpendingStore(appPool(), {
        monthlyLimitUsd: 100,
        turnReservationUsd: config.MODEL_SPENDING_TURN_RESERVATION_USD
      })
    };
    const { sessionId } = await stores.sessions.create(tenantId, userId, "Native HTTP test");
    const threadStore = new PostgresAgentThreadStore(appPool());
    const seenRequests: ProviderCallRequest[] = [];
    let callNum = 0;
    const transport: ModelTransport = async function* (req) {
      seenRequests.push(req);
      callNum++;
      if (callNum === 1) {
        yield {
          type: "message_complete",
          content: [
            { type: "tool_use", id: "wf-1", name: "write_file", args: { file_path: "/summary.txt", content: "Native HTTP ok" } }
          ],
          stopReason: "tool_use",
          usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 25, reasoningOutputTokens: 0, totalTokens: 105 }
        };
        return;
      }
      if (callNum === 2) {
        yield { type: "text_delta", text: "Saved /summary.txt." };
        yield {
          type: "message_complete",
          content: [{ type: "text", text: "Saved /summary.txt." }],
          stopReason: "end_turn",
          usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 15, reasoningOutputTokens: 0, totalTokens: 135 }
        };
        return;
      }
      // Turn 2: read back the file written in turn 1 from durable agent_thread_files!
      if (callNum === 3) {
        yield {
          type: "message_complete",
          content: [{ type: "tool_use", id: "rf-1", name: "read_file", args: { file_path: "/summary.txt" } }],
          stopReason: "tool_use",
          usage: { inputTokens: 150, cachedInputTokens: 0, outputTokens: 12, reasoningOutputTokens: 0, totalTokens: 162 }
        };
        return;
      }
      const toolResultMsg = req.messages.at(-1);
      const toolText = toolResultMsg?.role === "tool" ? String(toolResultMsg.content) : "";
      const reply = `Read back: ${toolText.includes("Native HTTP ok") ? "verified" : "missing"}`;
      yield { type: "text_delta", text: reply };
      yield {
        type: "message_complete",
        content: [{ type: "text", text: reply }],
        stopReason: "end_turn",
        usage: { inputTokens: 180, cachedInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 190 }
      };
    };

    const dynamicConfig = {
      compileRuntimeConfig: async () => ({
        runtimePolicy: { ...testRuntimePolicy, approvalPolicy: "on-request" as const, autoApproveReadOnlyTools: true },
        skills: [],
        mcpServers: [],
        hash: "native-http-v1",
        sources: { runtimePolicy: { id: "default", version: 1, hash: "native-http-v1" }, skills: [], mcpServers: [] }
      }),
      getOrCreateTenantSettings: async () =>
        ({
          enabledProviders: ["anthropic"],
          enabledModelIds: null,
          modelDefaultEfforts: {}
        }) as unknown as TenantSettingsRecord,
      getRuntimePolicy: async () => ({
        ...testRuntimePolicy,
        approvalPolicy: "on-request" as const,
        autoApproveReadOnlyTools: true
      })
    };

    const app = Fastify();
    app.decorate("config", config);
    app.decorate("db", appPool());
    app.addHook("preHandler", async (request) => {
      request.auth = { tenantId, userId, role: "owner", isAdmin: true };
    });

    const activeTurns = new ActiveTurnsRegistry();
    const runtimeAdapter = new NativeRuntimeAdapter(
      config,
      dynamicConfig,
      app.log,
      {
        ...stores,
        activeTurns,
        conversationMessages: stores.messages,
        runtimeSessions: new RuntimeSessionStore(appPool()),
        policyService: testTurnControls.policyService,
        threadStore,
        purgeLegacyThread: (t, s) => purgeLegacyDeepAgentsThread(appPool(), t, s),
        tenantMembers: { isUserBetaTester: async () => false }
      },
      {
        hasKey: async () => true,
        resolveKey: async () => "test-provider-key",
        platformProviders: new Set(["anthropic"])
      },
      (init) => createNativeSessionRuntime({ ...init, transport })
    );

    const unusedStores = {} as Pick<
      MessageRouteStores,
      "artifactProcessor" | "storage" | "getTenantAnthropicApiKey" | "piiScanRuns"
    >;
    const limits = {
      consumeRateLimit: async () => null,
      consumeTurnQuota: vi.fn(async () => null),
      sweepExpired: () => {}
    };
    await registerMessageRoutes(app, {
      ...unusedStores,
      ...stores,
      dynamicConfig,
      hasProviderKey: async () => true,
      limits,
      customModels: { list: async () => [] },
      artifacts: { listBySession: async () => [] },
      piiProtection: {
        evaluateTextWithPolicy: async () => ({
          decision: { action: "allow" as const, reason: "no_findings" as const },
          appliedPolicy: { mode: "detect" as const, revision: 1 }
        })
      },
      runtimeAdapter,
      activeTurns
    });
    await registerApprovalRoutes(app, { approvals: stores.approvals, sessions: stores.sessions, runtimeAdapter });
    await registerSessionRoutes(app, { ...stores, limits, activeTurns, runtimeAdapter });

    onTestFinished(async () => {
      await runtimeAdapter.close();
      await app.close();
    });

    const model = AVAILABLE_MODELS.find((m) => m.provider === "anthropic")!.id;

    // Turn 1: triggers native approval for write_file; approve concurrently via HTTP.
    let turn1Settled: { statusCode: number; body: string } | undefined;
    const turn1Promise = app
      .inject({
        method: "POST",
        url: "/messages",
        payload: { sessionId, text: "Write /summary.txt", model }
      })
      .then((res) => {
        turn1Settled = { statusCode: res.statusCode, body: res.body };
        return res;
      });

    // Wait for the pending approval row in real PostgreSQL (also exercise GET /sessions/:id/approvals).
    let approvalId: string | undefined;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !turn1Settled) {
      const listRes = await app.inject({ method: "GET", url: `/sessions/${sessionId}/approvals` });
      expect(listRes.statusCode, listRes.body).toBe(200);
      const parsed = JSON.parse(listRes.body) as { approvals: Array<{ approvalId: string }> };
      if (parsed.approvals[0]) {
        approvalId = parsed.approvals[0].approvalId;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(
      approvalId,
      turn1Settled ? `Turn 1 ended before approval (${turn1Settled.statusCode}): ${turn1Settled.body}` : "Timed out"
    ).toBeDefined();

    const decideRes = await app.inject({
      method: "POST",
      url: `/approvals/${approvalId}/decision`,
      payload: { decision: "approve" }
    });
    expect(decideRes.statusCode, decideRes.body).toBe(200);

    const turn1 = await turn1Promise;
    expect(turn1.statusCode, turn1.body).toBe(200);
    expect(turn1.body).toContain('"type":"RUN_STARTED"');
    expect(turn1.body).toContain('"name":"approval_required"');
    expect(turn1.body).toContain("Saved /summary.txt.");
    expect(turn1.body).toContain('"type":"RUN_FINISHED"');
    expect(turn1.body).not.toContain('"type":"RUN_ERROR"');

    // Verify durable state in Postgres `agent_threads*` and `public.messages`.
    const loaded1 = await threadStore.loadThread(tenantId, sessionId, { includeFiles: true });
    expect(loaded1.nativeOwned).toBe(true);
    expect(loaded1.files.has("/summary.txt")).toBe(true);
    const savedHistory1 = await stores.messages.listBySession(tenantId, sessionId, userId);
    expect(savedHistory1.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(savedHistory1.messages[1]?.status).toBe("completed");
    expect(savedHistory1.messages[1]?.content).toBe("Saved /summary.txt.");

    // Abort in-memory runtime so Turn 2 MUST reload history + virtual files from PostgreSQL.
    await runtimeAdapter.abortSession({ tenantId, sessionId, userId });

    const turn2 = await app.inject({
      method: "POST",
      url: "/messages",
      payload: { sessionId, text: "Read /summary.txt back", model }
    });
    expect(turn2.statusCode, turn2.body).toBe(200);
    expect(turn2.body).toContain("Read back: verified");
    expect(turn2.body).toContain('"type":"RUN_FINISHED"');
    expect(seenRequests[2]?.messages.some((m) => m.role === "user" && m.content === "Write /summary.txt")).toBe(true);
  });

  test("purgeSessionData under native runtime removes both agent_threads and residual deep_agents rows without touching other sessions", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionA = await seedSession(tenantId, userId);
    const sessionB = await seedSession(tenantId, userId);

    const threadStore = new PostgresAgentThreadStore(appPool());
    const executions = new SessionExecutionStore(appPool(), "purge-test");
    const execA = await executions.acquire({ tenantId, sessionId: sessionA, userId }, 30_000);
    await executions.bindRuntime(execA, "rt-a");
    await threadStore.appendStep(
      { tenantId, sessionId: sessionA, userId, executionId: execA.executionId, ownerId: execA.ownerId, runtimeId: "rt-a" },
      sessionA,
      { messages: [{ role: "user", content: "session A" }] }
    );

    // Seed residual legacy rows in deep_agents.* for both sessionA and sessionB.
    for (const sid of [sessionA, sessionB]) {
      await superuserPool().query(
        `INSERT INTO deep_agents.checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
         VALUES ($1, '', 'cp-1', NULL, 'json', '{}'::jsonb, '{}'::jsonb)`,
        [sid]
      );
      await superuserPool().query(
        `INSERT INTO deep_agents.checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob)
         VALUES ($1, '', 'messages', '1', 'json', '\\x7b7d'::bytea)`,
        [sid]
      );
      await superuserPool().query(
        `INSERT INTO deep_agents.checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, blob)
         VALUES ($1, '', 'cp-1', 't-1', 0, 'messages', 'json', '\\x7b7d'::bytea)`,
        [sid]
      );
    }

    await threadStore.deleteThread(tenantId, sessionA);
    await purgeLegacyDeepAgentsThread(appPool(), tenantId, sessionA);

    const remainingNativeA = await superuserPool().query("SELECT 1 FROM agent_threads WHERE session_id = $1", [sessionA]);
    expect(remainingNativeA.rows).toHaveLength(0);

    for (const table of ["checkpoints", "checkpoint_blobs", "checkpoint_writes"] as const) {
      const remA = await superuserPool().query(`SELECT 1 FROM deep_agents.${table} WHERE thread_id = $1`, [sessionA]);
      const remB = await superuserPool().query(`SELECT 1 FROM deep_agents.${table} WHERE thread_id = $1`, [sessionB]);
      expect(remA.rows).toHaveLength(0);
      expect(remB.rows).toHaveLength(1);
    }
  });
});
