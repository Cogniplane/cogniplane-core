import { describe, expect, test } from "vitest";

import { runAgentLoop } from "../services/agent-runtime/agent-loop.js";
import { streamGoogle } from "../services/agent-runtime/providers/google.js";
import type { AgentMessage, ProviderCallRequest } from "../services/agent-runtime/providers/types.js";
import { SpendingMeter } from "../services/agent-runtime/spending-meter.js";
import { PostgresAgentThreadStore } from "../services/agent-runtime/thread-store.js";
import { StateWorkspace } from "../services/agent-runtime/workspace/state-workspace.js";
import { ModelSpendingError, ModelSpendingStore } from "../services/model-spending-store.js";
import {
  SessionExecutionError,
  SessionExecutionStore,
  type CheckpointWriteFence
} from "../services/session-execution-store.js";

import { adminDatabaseUrl, appPool } from "./support/database.js";
import { seedMembership, seedSession, seedTenant, seedUser } from "./support/fixtures.js";

async function leasedSession(ownerId: string, runtimeId = "rt-native-1") {
  const tenantId = await seedTenant();
  const userId = await seedUser();
  await seedMembership(tenantId, userId);
  const sessionId = await seedSession(tenantId, userId);
  const executions = new SessionExecutionStore(appPool(), ownerId);
  const execution = await executions.acquire({ tenantId, sessionId, userId }, 60_000);
  await executions.bindRuntime(execution, runtimeId);
  const fence: CheckpointWriteFence = {
    tenantId,
    sessionId,
    userId,
    executionId: execution.executionId,
    ownerId: execution.ownerId,
    runtimeId
  };
  return { tenantId, userId, sessionId, executions, execution, fence };
}

describe.skipIf(!adminDatabaseUrl())("native agent runtime acceptance cases against PostgreSQL (app_user + RLS)", () => {
  test("Acceptance Case 2 (Postgres): pre-dispatch persistence survives interrupted/stopped execution and avoids duplicate user prompt on step-0 fatal error", async () => {
    const threadStore = new PostgresAgentThreadStore(appPool());
    const { tenantId, sessionId, executions, execution, fence } = await leasedSession("ac2-owner-1", "rt-ac2-1");

    let writeDone!: () => void;
    const writeCompleted = new Promise<void>((r) => {
      writeDone = r;
    });
    const abort = new AbortController();

    const turn1 = runAgentLoop({
      tenantId,
      sessionId,
      assistantMessageId: "m-pg-1",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 200_000,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport: async function* () {
        yield {
          type: "message_complete",
          content: [
            { type: "tool_use", id: "ext-write-1", name: "crm_update", args: { dealId: "D-9" } },
            { type: "tool_use", id: "ext-slow-2", name: "crm_fetch", args: { dealId: "D-9" } }
          ],
          stopReason: "tool_use",
          usage: null
        };
      },
      systemPrompt: null,
      promptText: "Update deal D-9 and fetch details",
      workspace: new StateWorkspace(),
      mcpClient: {
        callTool: async (req: { name: string }) => {
          if (req.name === "crm_update") {
            writeDone();
            return { content: [{ type: "text", text: "Deal D-9 updated" }], isError: false };
          }
          return new Promise(() => {});
        }
      } as never,
      mcpTools: [
        { serverId: "crm", name: "crm_update", description: "Update", inputSchema: { type: "object" }, readOnlyHint: false },
        { serverId: "crm", name: "crm_fetch", description: "Fetch", inputSchema: { type: "object" }, readOnlyHint: true }
      ],
      mcpToolNames: new Set(["crm_update", "crm_fetch"]),
      mcpToolServers: new Map([
        ["crm_update", "crm"],
        ["crm_fetch", "crm"]
      ]),
      mcpToolFacts: new Map(),
      threadStore,
      checkpointFence: fence,
      signal: abort.signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: () => {}
    });

    await writeCompleted;
    // Revoke execution lease right before interrupting so post-dispatch persistence fails the fence;
    // only the pre-dispatch rows committed before dispatch survive in Postgres!
    await executions.release(execution);
    abort.abort();
    await expect(turn1).rejects.toThrow();

    // Reload from real Postgres as app_user: prompt saved once, assistant call saved, repair marks both indeterminate.
    const reloaded = await threadStore.loadThread(tenantId, sessionId);
    expect(reloaded.messages.filter((m) => m.role === "user")).toEqual([
      { role: "user", content: "Update deal D-9 and fetch details" }
    ]);
    expect(reloaded.messages.filter((m) => m.role === "tool")).toEqual([
      {
        role: "tool",
        toolCallId: "ext-write-1",
        toolName: "crm_update",
        content: expect.stringContaining("outcome is unknown"),
        isError: true
      },
      {
        role: "tool",
        toolCallId: "ext-slow-2",
        toolName: "crm_fetch",
        content: expect.stringContaining("outcome is unknown"),
        isError: true
      }
    ]);

    // Separate session: step-0 fatal sibling must persist the user prompt exactly once.
    const s2 = await leasedSession("ac2-owner-2", "rt-ac2-2");
    await expect(
      runAgentLoop({
        tenantId: s2.tenantId,
        sessionId: s2.sessionId,
        assistantMessageId: "m-pg-fatal",
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        contextWindow: 200_000,
        apiKey: "test",
        baseUrl: null,
        effort: null,
        transport: async function* () {
          yield {
            type: "message_complete",
            content: [
              { type: "tool_use", id: "ok-ls", name: "ls", args: { path: "/" } },
              { type: "tool_use", id: "bad-fatal", name: "boom_mcp", args: {} }
            ],
            stopReason: "tool_use",
            usage: null
          };
        },
        systemPrompt: null,
        promptText: "Single prompt on fatal step zero",
        workspace: new StateWorkspace(),
        mcpClient: {
          callTool: async () => {
            throw new SessionExecutionError("execution_stopped", 403);
          }
        } as never,
        mcpTools: [{ serverId: "s", name: "boom_mcp", description: "Boom", inputSchema: { type: "object" }, readOnlyHint: false }],
        mcpToolNames: new Set(["boom_mcp"]),
        mcpToolServers: new Map([["boom_mcp", "s"]]),
        mcpToolFacts: new Map(),
        threadStore,
        checkpointFence: s2.fence,
        signal: new AbortController().signal,
        policyContext: null,
        toolContextId: null,
        onUsage: () => {},
        awaitDecisions: async () => [],
        emit: () => {}
      })
    ).rejects.toBeInstanceOf(SessionExecutionError);

    const loaded2 = await threadStore.loadThread(s2.tenantId, s2.sessionId);
    expect(loaded2.messages.filter((m) => m.role === "user")).toEqual([
      { role: "user", content: "Single prompt on fatal step zero" }
    ]);
    await s2.executions.release(s2.execution);
  });

  test("Acceptance Case 3 (Postgres): failed max_tokens summary leaves DB watermark and prior summary intact across reload", async () => {
    const threadStore = new PostgresAgentThreadStore(appPool());
    const { tenantId, sessionId, executions, execution, fence } = await leasedSession("ac3-owner", "rt-ac3");

    await threadStore.appendStep(fence, sessionId, {
      messages: [
        { role: "user", content: "Ancient Q" },
        { role: "assistant", content: [{ type: "text", text: "Ancient A" }] }
      ]
    });
    expect(
      await threadStore.compactSummary(fence, sessionId, {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 2,
        summary: "Saved baseline summary."
      })
    ).toBe(true);

    const msgs: AgentMessage[] = [];
    for (let i = 1; i <= 4; i++) {
      msgs.push({ role: "user", content: `Original message ${i}: ${"x".repeat(1200)}` });
      msgs.push({ role: "assistant", content: [{ type: "text", text: `Reply ${i}: ${"y".repeat(1200)}` }] });
    }
    await threadStore.appendStep(fence, sessionId, { messages: msgs });

    const seen: ProviderCallRequest[] = [];
    await runAgentLoop({
      tenantId,
      sessionId,
      assistantMessageId: "m-c3",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 2_500,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport: async function* (req) {
        if (req.systemPrompt?.includes("summarize")) {
          yield { type: "message_complete", content: [], stopReason: "max_tokens", usage: null };
          return;
        }
        seen.push(req);
        yield { type: "message_complete", content: [{ type: "text", text: "OK" }], stopReason: "end_turn", usage: null };
      },
      systemPrompt: "Main",
      promptText: "Recall message 1",
      workspace: new StateWorkspace(),
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      threadStore,
      checkpointFence: fence,
      signal: new AbortController().signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: () => {}
    });

    const reloaded = await threadStore.loadThread(tenantId, sessionId);
    expect(reloaded.summary).toBe("Saved baseline summary.");
    expect(reloaded.summaryThroughSeq).toBe(2);
    expect(reloaded.messages.some((m) => m.role === "user" && String(m.content).startsWith("Original message 1:"))).toBe(true);
    expect(JSON.stringify(seen[0]!.messages)).toContain("Original message 1:");
    await executions.release(execution);
  });

  test("Acceptance Case 4 (Postgres): Gemini missing candidatesTokenCount charges full reservation as unknown and blocks subsequent turns", async () => {
    const tenantId = await seedTenant();
    const userId = await seedUser();
    await seedMembership(tenantId, userId);
    const sessionId = await seedSession(tenantId, userId);
    const spendingStore = new ModelSpendingStore(appPool(), { monthlyLimitUsd: 5.0, turnReservationUsd: 1.0 });

    const reservation = await spendingStore.reserve({
      tenantId,
      reservationId: "turn-gem-1",
      sessionId,
      userId,
      turnContext: "interactive",
      modelName: "gemini-4-neon"
    });
    expect(reservation).not.toBeNull();
    expect(reservation!.reservedMicroUsd).toBe(1_000_000);

    const meter = new SpendingMeter(spendingStore, reservation!, "gemini-4-neon", new AbortController().signal);
    const encoder = new TextEncoder();
    const fetchFn: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  candidates: [{ content: { role: "model", parts: [{ text: "Gemini text output" }] }, finishReason: "STOP" }],
                  usageMetadata: { promptTokenCount: 100, totalTokenCount: 123 }
                })}\n\n`
              )
            );
            controller.close();
          }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );

    await expect(
      runAgentLoop({
        tenantId,
        sessionId,
        assistantMessageId: "turn-gem-1",
        provider: "google",
        modelId: "google/gemini-4-neon",
        vendorModel: "gemini-4-neon",
        contextWindow: 1_000_000,
        apiKey: "gm-key",
        baseUrl: "https://mock.google.local",
        effort: null,
        transport: streamGoogle,
        fetchFn,
        systemPrompt: null,
        promptText: "Generate text",
        workspace: new StateWorkspace(),
        mcpClient: null,
        mcpTools: [],
        mcpToolNames: new Set(),
        mcpToolServers: new Map(),
        mcpToolFacts: new Map(),
        signal: new AbortController().signal,
        policyContext: null,
        toolContextId: null,
        spendingMeter: meter,
        onUsage: () => {},
        awaitDecisions: async () => [],
        emit: () => {}
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof ModelSpendingError && err.code === "model_usage_unknown");

    // Same-turn next call is blocked by the DB ledger too.
    await expect(meter.beginCall("gemini-4-neon")).rejects.toSatisfy(
      (err: unknown) => err instanceof ModelSpendingError && err.code === "model_turn_allowance"
    );

    await meter.finish();

    // Stored reservation is settled as 'unknown' with full $1.00 reservation charged (1,000,000 micro-USD).
    const summary = await spendingStore.get(tenantId);
    expect(summary.unknownReservations).toBe(1);
    expect(summary.chargedUsd).toBe(1.0);
    expect(summary.unresolved).toEqual([
      expect.objectContaining({
        reservationId: "turn-gem-1",
        status: "unknown",
        chargedMicroUsd: "1000000"
      })
    ]);

    // A new turn for the tenant is blocked until an administrator reconciles the unknown reservation.
    await expect(
      spendingStore.reserve({
        tenantId,
        reservationId: "turn-gem-2",
        sessionId,
        userId,
        turnContext: "interactive",
        modelName: "gemini-4-neon"
      })
    ).rejects.toSatisfy((err: unknown) => err instanceof ModelSpendingError && err.code === "model_usage_unknown");
  });
});
