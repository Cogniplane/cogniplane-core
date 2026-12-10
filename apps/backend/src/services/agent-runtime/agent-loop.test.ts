import { EventType, verifyEvents, type BaseEvent } from "@ag-ui/client";
import { firstValueFrom, from as rxFrom, toArray } from "rxjs";
import { describe, expect, test, vi } from "vitest";

import { ModelSpendingError } from "../model-spending-store.js";
import { SessionExecutionError } from "../session-execution-store.js";
import { runAgentLoop } from "./agent-loop.js";
import type { ApprovalDecision, PendingApprovalAction } from "./approval-gate.js";
import { estimateMessageTokens, maybeCompactHistory } from "./compaction.js";
import { streamGoogle } from "./providers/google.js";
import {
  GraphRecursionError,
  ModelRefusalError,
  type AgentMessage,
  type ModelTransport,
  type ProviderCallRequest
} from "./providers/types.js";
import { SpendingMeter } from "./spending-meter.js";
import { InMemoryAgentThreadStore } from "./thread-store.js";
import type { ThreadStore } from "./thread-types.js";
import { StateWorkspace } from "./workspace/state-workspace.js";

const FENCE = {
  tenantId: "t1",
  sessionId: "s1",
  userId: "u1",
  executionId: "e1",
  ownerId: "o1",
  runtimeId: "r1"
};

async function assertValidAguiStream(events: BaseEvent[]): Promise<void> {
  const full: BaseEvent[] = [
    { type: EventType.RUN_STARTED, threadId: "s1", runId: "m1" } as BaseEvent,
    ...events,
    { type: EventType.RUN_FINISHED, threadId: "s1", runId: "m1" } as BaseEvent
  ];
  const verified = await firstValueFrom(rxFrom(full).pipe(verifyEvents(false), toArray()));
  expect(verified.length).toBe(full.length);
}

describe("native runAgentLoop", () => {
  test("executes tools, updates plan via STATE_DELTA, guards parallel writes, and emits valid AG-UI", async () => {
    const store = new InMemoryAgentThreadStore();
    const ws = new StateWorkspace();
    const events: BaseEvent[] = [];
    let step = 0;

    const transport: ModelTransport = async function* () {
      step += 1;
      if (step === 1) {
        yield { type: "thinking_delta", text: "Planning..." };
        yield {
          type: "message_complete",
          content: [
            { type: "thinking", text: "Planning..." },
            {
              type: "tool_use",
              id: "todo-1",
              name: "write_todos",
              args: { todos: [{ content: "Write file", status: "in_progress" }] }
            },
            { type: "tool_use", id: "w-1", name: "write_file", args: { file_path: "/dup.txt", content: "a" } },
            { type: "tool_use", id: "w-2", name: "write_file", args: { file_path: "/dup.txt", content: "b" } },
            { type: "tool_use", id: "w-3", name: "write_file", args: { file_path: "/ok.txt", content: "hello" } }
          ],
          stopReason: "tool_use",
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15 }
        };
        return;
      }
      yield { type: "text_delta", text: "All done." };
      yield {
        type: "message_complete",
        content: [{ type: "text", text: "All done." }],
        stopReason: "end_turn",
        usage: { inputTokens: 20, cachedInputTokens: 0, outputTokens: 3, reasoningOutputTokens: 0, totalTokens: 23 }
      };
    };

    const result = await runAgentLoop({
      tenantId: "t1",
      sessionId: "s1",
      assistantMessageId: "m1",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 200_000,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport,
      systemPrompt: "System",
      promptText: "Run tasks",
      workspace: ws,
      stateWorkspace: ws,
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      threadStore: store,
      checkpointFence: FENCE,
      signal: new AbortController().signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: (ev) => events.push(ev)
    });

    expect(result).toBe("All done.");
    await assertValidAguiStream(events);
    expect(events.some((e) => e.type === EventType.STATE_DELTA)).toBe(true);
    expect(
      events.some((e) => e.type === EventType.TOOL_CALL_START && (e as { toolCallName?: string }).toolCallName === "write_todos")
    ).toBe(false);

    const loaded = await store.loadThread("t1", "s1", { includeFiles: true });
    expect(loaded.files.has("/dup.txt")).toBe(false);
    expect(new TextDecoder().decode(loaded.files.get("/ok.txt")!.content)).toBe("hello");
    expect(loaded.todos).toEqual([{ content: "Write file", status: "in_progress" }]);
  });

  test("Acceptance Case 1: rejects omitted content on write_file and omitted new_string on edit_file before dispatch, preserving original bytes and intentional empty strings", async () => {
    const ws = new StateWorkspace();
    await ws.write("/doc.txt", "original-payload");
    const writeSpy = vi.spyOn(ws, "write");
    const editSpy = vi.spyOn(ws, "edit");
    const awaitDecisions = vi.fn(async (actions: PendingApprovalAction[]): Promise<ApprovalDecision[]> =>
      actions.map(() => ({ type: "approve" as const }))
    );

    let step = 0;
    const seenToolErrors: AgentMessage[] = [];
    const transport: ModelTransport = async function* (req) {
      step += 1;
      if (step === 1) {
        yield {
          type: "message_complete",
          content: [
            { type: "tool_use", id: "bad-write", name: "write_file", args: { file_path: "/doc.txt" } },
            { type: "tool_use", id: "bad-edit", name: "edit_file", args: { file_path: "/doc.txt", old_string: "original" } }
          ],
          stopReason: "tool_use",
          usage: null
        };
        return;
      }
      if (step === 2) {
        seenToolErrors.push(...req.messages.filter((m) => m.role === "tool"));
        // Now issue intentional empty strings: edit removes "-payload" and write creates empty file.
        yield {
          type: "message_complete",
          content: [
            { type: "tool_use", id: "good-edit", name: "edit_file", args: { file_path: "/doc.txt", old_string: "-payload", new_string: "" } },
            { type: "tool_use", id: "good-empty", name: "write_file", args: { file_path: "/blank.txt", content: "" } }
          ],
          stopReason: "tool_use",
          usage: null
        };
        return;
      }
      yield {
        type: "message_complete",
        content: [{ type: "text", text: "Corrected." }],
        stopReason: "end_turn",
        usage: null
      };
    };

    const reply = await runAgentLoop({
      tenantId: "t1",
      sessionId: "s-args",
      assistantMessageId: "m-args",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 200_000,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport,
      systemPrompt: null,
      promptText: "Update doc",
      workspace: ws,
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      approvals: { gate: true, autoApproveReadOnly: true, readOnlyToolNames: [] },
      signal: new AbortController().signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions,
      emit: () => {}
    });

    expect(reply).toBe("Corrected.");
    // Step 1 invalid calls were rejected before approval prompting or workspace dispatch.
    expect(awaitDecisions).toHaveBeenCalledTimes(1); // Only step 2's valid calls prompted for approval!
    expect(seenToolErrors).toHaveLength(2);
    expect(seenToolErrors.every((m) => m.role === "tool" && m.isError === true)).toBe(true);
    // Only the valid step-2 mutations touched the workspace.
    expect(editSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const docRead = await ws.read("/doc.txt");
    expect("content" in docRead && String(docRead.content)).toContain("1\toriginal");
    expect("content" in docRead && String(docRead.content)).not.toContain("-payload");
    const blankRead = await ws.read("/blank.txt");
    expect("content" in blankRead && String(blankRead.content)).toContain("empty contents");
  });

  test("Acceptance Case 2a & 2b: records pre-dispatch state before running connector writes so crash or mid-sibling interrupt preserves indeterminate recovery", async () => {
    // 2a: Graceful interrupt while sibling is pending after connector write already finished.
    const store = new InMemoryAgentThreadStore();
    const fence = { ...FENCE, sessionId: "s-sideeffect" };
    const abort = new AbortController();
    let connectorWrites = 0;
    let writeDone!: () => void;
    const writeCompleted = new Promise<void>((r) => {
      writeDone = r;
    });
    let releaseSlow!: () => void;
    const slowPending = new Promise<void>((r) => {
      releaseSlow = r;
    });

    const events: BaseEvent[] = [];
    const mcpClient = {
      callTool: async (req: { name: string }) => {
        if (req.name === "create_ticket") {
          connectorWrites += 1;
          return { content: [{ type: "text", text: "Created TICKET-42" }], isError: false };
        }
        await slowPending;
        return { content: [{ type: "text", text: "Slow result" }], isError: false };
      }
    };

    const turn1 = runAgentLoop({
      tenantId: "t1",
      sessionId: "s-sideeffect",
      assistantMessageId: "m-se1",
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
            { type: "tool_use", id: "c-write", name: "create_ticket", args: { title: "Alert" } },
            { type: "tool_use", id: "c-slow", name: "slow_lookup", args: { id: "1" } }
          ],
          stopReason: "tool_use",
          usage: null
        };
      },
      systemPrompt: null,
      promptText: "Create a ticket and look up details",
      workspace: new StateWorkspace(),
      mcpClient: mcpClient as never,
      mcpTools: [
        { serverId: "jira", name: "create_ticket", description: "Create", inputSchema: { type: "object" }, readOnlyHint: false },
        { serverId: "jira", name: "slow_lookup", description: "Lookup", inputSchema: { type: "object" }, readOnlyHint: true }
      ],
      mcpToolNames: new Set(["create_ticket", "slow_lookup"]),
      mcpToolServers: new Map([
        ["create_ticket", "jira"],
        ["slow_lookup", "jira"]
      ]),
      mcpToolFacts: new Map(),
      threadStore: store,
      checkpointFence: fence,
      signal: abort.signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: (ev) => {
        events.push(ev);
        if (ev.type === EventType.TOOL_CALL_RESULT && (ev as { content?: string }).content === "Created TICKET-42") {
          writeDone();
        }
      }
    });

    await writeCompleted;
    abort.abort();
    await expect(turn1).rejects.toThrow();
    releaseSlow();

    expect(connectorWrites).toBe(1);
    // AG-UI stream emitted result for the completed ticket write, and left the interrupted sibling unfinished.
    const toolResultEvents = events.filter((e) => e.type === EventType.TOOL_CALL_RESULT) as Array<{ content?: string }>;
    expect(toolResultEvents).toHaveLength(1);
    expect(toolResultEvents[0]!.content).toBe("Created TICKET-42");

    // Next-turn reload sees prompt once, assistant step once, completed ticket result, and indeterminate sibling.
    const reloaded = await store.loadThread("t1", "s-sideeffect");
    expect(reloaded.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(reloaded.messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(reloaded.messages.filter((m) => m.role === "tool")).toEqual([
      { role: "tool", toolCallId: "c-write", toolName: "create_ticket", content: "Created TICKET-42", isError: false },
      {
        role: "tool",
        toolCallId: "c-slow",
        toolName: "slow_lookup",
        content: expect.stringContaining("outcome is unknown"),
        isError: true
      }
    ]);

    // 2b: Hard worker kill (post-dispatch write never lands because fence is lost/worker died).
    // Pre-dispatch write already persisted [user, assistant] BEFORE dispatch!
    const rawStore = new InMemoryAgentThreadStore();
    let appendCount = 0;
    const crashAfterPreDispatchStore: ThreadStore = {
      loadThread: (t, s, o) => rawStore.loadThread(t, s, o),
      compactSummary: (f, s, i) => rawStore.compactSummary(f, s, i),
      deleteThread: (t, s) => rawStore.deleteThread(t, s),
      appendStep: async (f, s, i) => {
        appendCount += 1;
        if (appendCount === 2) {
          throw new SessionExecutionError("execution_stopped", 403);
        }
        return rawStore.appendStep(f, s, i);
      }
    };
    const abort2 = new AbortController();
    let writeDone2!: () => void;
    const writeCompleted2 = new Promise<void>((r) => {
      writeDone2 = r;
    });
    const turnCrash = runAgentLoop({
      tenantId: "t1",
      sessionId: "s-crash",
      assistantMessageId: "m-crash",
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
            { type: "tool_use", id: "c-pay", name: "charge_card", args: { amount: 50 } },
            { type: "tool_use", id: "c-hang", name: "slow_audit", args: {} }
          ],
          stopReason: "tool_use",
          usage: null
        };
      },
      systemPrompt: null,
      promptText: "Charge customer once",
      workspace: new StateWorkspace(),
      mcpClient: {
        callTool: async (req: { name: string }) => {
          if (req.name === "charge_card") {
            writeDone2();
            return { content: [{ type: "text", text: "Charged" }], isError: false };
          }
          return new Promise(() => {});
        }
      } as never,
      mcpTools: [
        { serverId: "pay", name: "charge_card", description: "Charge", inputSchema: { type: "object" }, readOnlyHint: false },
        { serverId: "pay", name: "slow_audit", description: "Audit", inputSchema: { type: "object" }, readOnlyHint: true }
      ],
      mcpToolNames: new Set(["charge_card", "slow_audit"]),
      mcpToolServers: new Map([
        ["charge_card", "pay"],
        ["slow_audit", "pay"]
      ]),
      mcpToolFacts: new Map(),
      threadStore: crashAfterPreDispatchStore,
      checkpointFence: { ...FENCE, sessionId: "s-crash" },
      signal: abort2.signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: () => {}
    });

    await writeCompleted2;
    abort2.abort();
    await expect(turnCrash).rejects.toThrow();

    // Even though post-dispatch persistence failed, pre-dispatch saved [user, assistant]
    // and loadThread repairs both dispatched calls with explicit unknown-outcome results.
    const recovered = await rawStore.loadThread("t1", "s-crash");
    expect(recovered.messages.filter((m) => m.role === "user")).toEqual([
      { role: "user", content: "Charge customer once" }
    ]);
    expect(recovered.messages.filter((m) => m.role === "tool")).toEqual([
      { role: "tool", toolCallId: "c-pay", toolName: "charge_card", content: expect.stringContaining("outcome is unknown"), isError: true },
      { role: "tool", toolCallId: "c-hang", toolName: "slow_audit", content: expect.stringContaining("outcome is unknown"), isError: true }
    ]);
  });

  test("Acceptance Case 2c: fatal sibling on step 0 persists the user prompt exactly once in next-turn history", async () => {
    const store = new InMemoryAgentThreadStore();
    const fence = { ...FENCE, sessionId: "s-fatal0" };
    const ws = new StateWorkspace();

    await expect(
      runAgentLoop({
        tenantId: "t1",
        sessionId: "s-fatal0",
        assistantMessageId: "m-fatal0",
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
              { type: "tool_use", id: "ok-1", name: "ls", args: { path: "/" } },
              { type: "tool_use", id: "fatal-1", name: "fatal_mcp", args: {} }
            ],
            stopReason: "tool_use",
            usage: null
          };
        },
        systemPrompt: null,
        promptText: "First turn prompt must appear once",
        workspace: ws,
        mcpClient: {
          callTool: async () => {
            throw new SessionExecutionError("execution_stopped", 403);
          }
        } as never,
        mcpTools: [
          { serverId: "srv", name: "fatal_mcp", description: "Fatal", inputSchema: { type: "object" }, readOnlyHint: false }
        ],
        mcpToolNames: new Set(["fatal_mcp"]),
        mcpToolServers: new Map([["fatal_mcp", "srv"]]),
        mcpToolFacts: new Map(),
        threadStore: store,
        checkpointFence: fence,
        signal: new AbortController().signal,
        policyContext: null,
        toolContextId: null,
        onUsage: () => {},
        awaitDecisions: async () => [],
        emit: () => {}
      })
    ).rejects.toBeInstanceOf(SessionExecutionError);

    // Run a second turn and verify the model receives the original user prompt exactly once.
    const nextTurnRequests: ProviderCallRequest[] = [];
    await runAgentLoop({
      tenantId: "t1",
      sessionId: "s-fatal0",
      assistantMessageId: "m-fatal1",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 200_000,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport: async function* (req) {
        nextTurnRequests.push(req);
        yield {
          type: "message_complete",
          content: [{ type: "text", text: "Recovered." }],
          stopReason: "end_turn",
          usage: null
        };
      },
      systemPrompt: null,
      promptText: "Follow up",
      workspace: ws,
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      threadStore: store,
      checkpointFence: fence,
      signal: new AbortController().signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: () => {}
    });

    const userPromptsSent = nextTurnRequests[0]!.messages
      .filter((m) => m.role === "user")
      .map((m) => m.content);
    expect(userPromptsSent).toEqual(["First turn prompt must appear once", "Follow up"]);
  });

  test("Acceptance Case 3: keeps prior summary and watermark unchanged when summarizer hits max_tokens with no text; reload feeds original messages", async () => {
    const store = new InMemoryAgentThreadStore();
    const fence = { ...FENCE, sessionId: "s-compact-fail" };

    // Seed an initial summary covering seq 1..2, plus 8 messages (seq 3..10) exceeding a small context window.
    await store.appendStep(fence, "s-compact-fail", {
      messages: [
        { role: "user", content: "Old Q0" },
        { role: "assistant", content: [{ type: "text", text: "Old A0" }] }
      ]
    });
    expect(
      await store.compactSummary(fence, "s-compact-fail", {
        expectedSummaryThroughSeq: 0,
        newSummaryThroughSeq: 2,
        summary: "Prior trusted summary."
      })
    ).toBe(true);

    const originalMessages: AgentMessage[] = [];
    for (let i = 1; i <= 4; i++) {
      originalMessages.push({ role: "user", content: `Question ${i}: ${"q".repeat(1200)}` });
      originalMessages.push({ role: "assistant", content: [{ type: "text", text: `Answer ${i}: ${"a".repeat(1200)}` }] });
    }
    await store.appendStep(fence, "s-compact-fail", { messages: originalMessages });

    const seenModelCalls: ProviderCallRequest[] = [];
    let summaryCalled = false;
    await runAgentLoop({
      tenantId: "t1",
      sessionId: "s-compact-fail",
      assistantMessageId: "m-cf1",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 2_500,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport: async function* (req) {
        if (req.systemPrompt?.includes("summarize")) {
          summaryCalled = true;
          // Summarizer stops at max_tokens with zero text!
          yield { type: "message_complete", content: [], stopReason: "max_tokens", usage: null };
          return;
        }
        seenModelCalls.push(req);
        yield { type: "message_complete", content: [{ type: "text", text: "Kept full history." }], stopReason: "end_turn", usage: null };
      },
      systemPrompt: "Main system",
      promptText: "What was Question 1?",
      workspace: new StateWorkspace(),
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      threadStore: store,
      checkpointFence: fence,
      signal: new AbortController().signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: () => {}
    });

    expect(summaryCalled).toBe(true);
    // Reload thread from store: prior summary & watermark MUST be unchanged.
    const reloaded = await store.loadThread("t1", "s-compact-fail");
    expect(reloaded.summary).toBe("Prior trusted summary.");
    expect(reloaded.summaryThroughSeq).toBe(2);
    expect(reloaded.messages.some((m) => m.role === "user" && String(m.content).startsWith("Question 1:"))).toBe(true);

    // The main model call AND a subsequent turn after reloading both receive Question 1 intact.
    expect(JSON.stringify(seenModelCalls[0]!.messages)).toContain("Prior trusted summary.");
    expect(JSON.stringify(seenModelCalls[0]!.messages)).toContain("Question 1:");
    expect(JSON.stringify(seenModelCalls[0]!.messages)).not.toContain("Earlier conversation compacted.");
  });

  test("Acceptance Case 4: Gemini incomplete usage (missing candidatesTokenCount) triggers model_usage_unknown and blocks the next call", async () => {
    const encoder = new TextEncoder();
    const fetchFn: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  candidates: [
                    { content: { role: "model", parts: [{ text: "Answer from Gemini." }] }, finishReason: "STOP" }
                  ],
                  usageMetadata: { promptTokenCount: 100, totalTokenCount: 123 }
                })}\n\n`
              )
            );
            controller.close();
          }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );

    const store = {
      startCall: vi.fn(async () => {}),
      completeCall: vi.fn(async () => {}),
      failCall: vi.fn(async () => {}),
      finish: vi.fn(async () => {})
    };
    const reservation = { tenantId: "t1", reservationId: "res-gem-1", reservedMicroUsd: 500_000 };
    const meter = new SpendingMeter(store, reservation, "gemini-4-neon", new AbortController().signal);

    await expect(
      runAgentLoop({
        tenantId: "t1",
        sessionId: "s-gem",
        assistantMessageId: "m-gem",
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
        promptText: "Say hello",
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

    expect(store.startCall).toHaveBeenCalledTimes(1);
    expect(store.completeCall).toHaveBeenCalledWith(reservation, expect.any(String), null);
    expect(store.failCall).not.toHaveBeenCalled();

    // Next call MUST be blocked.
    await expect(meter.beginCall("gemini-4-neon")).rejects.toSatisfy(
      (err: unknown) => err instanceof ModelSpendingError && err.code === "model_turn_allowance"
    );
    await meter.finish();
    expect(store.finish).toHaveBeenCalledWith(reservation);
  });

  test("handles inline approval (open card before prompt, reject settles declined, approve runs inline)", async () => {
    const ws = new StateWorkspace();
    const events: BaseEvent[] = [];
    const seenActions: PendingApprovalAction[] = [];
    let step = 0;

    const transport: ModelTransport = async function* () {
      step += 1;
      if (step === 1) {
        yield {
          type: "message_complete",
          content: [
            { type: "tool_use", id: "c1", name: "write_file", args: { file_path: "/keep.txt", content: "yes" } },
            { type: "tool_use", id: "c2", name: "write_file", args: { file_path: "/deny.txt", content: "no" } }
          ],
          stopReason: "tool_use",
          usage: null
        };
        return;
      }
      yield { type: "text_delta", text: "Finished." };
      yield {
        type: "message_complete",
        content: [{ type: "text", text: "Finished." }],
        stopReason: "end_turn",
        usage: null
      };
    };

    const onApprovalRound = vi.fn(async () => {});
    await runAgentLoop({
      tenantId: "t1",
      sessionId: "s1",
      assistantMessageId: "m1",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 200_000,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport,
      systemPrompt: null,
      promptText: "Write two files",
      workspace: ws,
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      signal: new AbortController().signal,
      approvals: { gate: true, autoApproveReadOnly: true, readOnlyToolNames: [] },
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      onApprovalRound,
      awaitDecisions: async (actions): Promise<ApprovalDecision[]> => {
        seenActions.push(...actions);
        const startedIds = events
          .filter((e) => e.type === EventType.TOOL_CALL_START)
          .map((e) => (e as unknown as { toolCallId: string }).toolCallId);
        expect(actions.map((a) => a.toolCallId)).toEqual(startedIds);
        expect(actions.map((a) => a.modelCallId)).toEqual(["c1", "c2"]);
        return [{ type: "approve" }, { type: "reject", message: "User denied permission." }];
      },
      emit: (ev) => events.push(ev)
    });

    expect(seenActions).toHaveLength(2);
    expect(onApprovalRound).toHaveBeenCalledTimes(1);
    expect(await ws.read("/keep.txt")).not.toHaveProperty("error");
    expect(await ws.read("/deny.txt")).toHaveProperty("error");
    const declinedStatus = events.find(
      (e) =>
        e.type === EventType.CUSTOM &&
        (e as { name?: string }).name === "tool_status" &&
        (e as { value?: { status?: string } }).value?.status === "declined"
    );
    expect(declinedStatus).toBeDefined();
    await assertValidAguiStream(events);
  });

  test("injects transient context (instructions, memory, ui guide, turn images) without persisting them and keeps subagent isolated", async () => {
    const store = new InMemoryAgentThreadStore();
    const calls: ProviderCallRequest[] = [];
    let callIdx = 0;

    const transport: ModelTransport = async function* (req) {
      calls.push(req);
      callIdx += 1;
      if (callIdx === 1) {
        yield {
          type: "message_complete",
          content: [{ type: "tool_use", id: "sub-1", name: "task", args: { description: "Analyze sub-item", subagent_type: "general-purpose" } }],
          stopReason: "tool_use",
          usage: null
        };
        return;
      }
      if (callIdx === 2) {
        throw new ModelRefusalError("safety", "Blocked in subagent");
      }
      yield { type: "text_delta", text: "Recovered after subagent refusal." };
      yield {
        type: "message_complete",
        content: [{ type: "text", text: "Recovered after subagent refusal." }],
        stopReason: "end_turn",
        usage: null
      };
    };

    const reply = await runAgentLoop({
      tenantId: "t1",
      sessionId: "s1",
      assistantMessageId: "m1",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 200_000,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport,
      systemPrompt: "Base system",
      promptText: "Main prompt",
      projectInstructions: { projectId: "p1", revision: 1, instructions: "Always use bullet points." },
      memoryContext: "User prefers metric units.",
      generativeUiContext: "Use side-panel target.",
      generativeUiTransport: "tool",
      turnImages: [{ name: "chart.png", mimeType: "image/png", data: "IMGBASE64" }],
      workspace: new StateWorkspace(),
      mcpClient: null,
      mcpTools: [],
      mcpToolNames: new Set(),
      mcpToolServers: new Map(),
      mcpToolFacts: new Map(),
      threadStore: store,
      checkpointFence: FENCE,
      signal: new AbortController().signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: () => {}
    });

    expect(reply).toBe("Recovered after subagent refusal.");
    expect(JSON.stringify(calls[0]!.messages)).toContain("Always use bullet points.");
    expect(JSON.stringify(calls[0]!.messages)).toContain("User prefers metric units.");
    expect(JSON.stringify(calls[0]!.messages)).toContain("IMGBASE64");
    expect(JSON.stringify(calls[1]!.messages)).not.toContain("IMGBASE64");
    expect(JSON.stringify(calls[1]!.messages)).not.toContain("Use side-panel target.");
    const persisted = await store.loadThread("t1", "s1");
    expect(JSON.stringify(persisted.messages)).not.toContain("IMGBASE64");
    expect(JSON.stringify(persisted.messages)).not.toContain("Always use bullet points.");
    expect(JSON.stringify(persisted.messages)).not.toContain("User prefers metric units.");
  });

  test("throws GraphRecursionError when step limit is exceeded", async () => {
    const transport: ModelTransport = async function* () {
      yield {
        type: "message_complete",
        content: [{ type: "tool_use", id: "loop", name: "ls", args: { path: "/" } }],
        stopReason: "tool_use",
        usage: null
      };
    };

    await expect(
      runAgentLoop({
        tenantId: "t1",
        sessionId: "s1",
        assistantMessageId: "m1",
        maxSteps: 2,
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        contextWindow: 200_000,
        apiKey: "test",
        baseUrl: null,
        effort: null,
        transport,
        systemPrompt: null,
        promptText: "Loop forever",
        workspace: new StateWorkspace(),
        mcpClient: null,
        mcpTools: [],
        mcpToolNames: new Set(),
        mcpToolServers: new Map(),
        mcpToolFacts: new Map(),
        signal: new AbortController().signal,
        policyContext: null,
        toolContextId: null,
        onUsage: () => {},
        awaitDecisions: async () => [],
        emit: () => {}
      })
    ).rejects.toBeInstanceOf(GraphRecursionError);
  });

  test("does not stream render_ui preview when render_ui is disabled and refuses truncated max_tokens tool calls", async () => {
    const events: BaseEvent[] = [];
    const transport: ModelTransport = async function* () {
      yield {
        type: "tool_call_delta",
        index: 0,
        id: "call_trunc",
        name: "render_ui",
        argsDelta: '{"surfaceId":"s1","components":[]}'
      };
      yield {
        type: "message_complete",
        content: [{ type: "tool_use", id: "call_trunc", name: "render_ui", args: { surfaceId: "s1" } }],
        stopReason: "max_tokens",
        usage: null
      };
    };

    await expect(
      runAgentLoop({
        tenantId: "t1",
        sessionId: "s1",
        assistantMessageId: "m-trunc",
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        contextWindow: 200_000,
        apiKey: "test",
        baseUrl: null,
        effort: null,
        transport,
        systemPrompt: null,
        promptText: "Try render",
        workspace: new StateWorkspace(),
        mcpClient: null,
        mcpTools: [],
        mcpToolNames: new Set(),
        mcpToolServers: new Map(),
        mcpToolFacts: new Map(),
        signal: new AbortController().signal,
        policyContext: null,
        toolContextId: null,
        onUsage: () => {},
        awaitDecisions: async () => [],
        emit: (ev) => events.push(ev)
      })
    ).rejects.toThrow(/truncated|before completing tool calls/i);
    expect(events.some((e) => e.type === EventType.ACTIVITY_SNAPSHOT)).toBe(false);
  });

  test("converts non-fatal tool errors to isError results so the model recovers, and persists user prompt on step-0 error", async () => {
    const events: BaseEvent[] = [];
    let step = 0;
    const seenToolResults: AgentMessage[] = [];
    const recoverTransport: ModelTransport = async function* (req) {
      step++;
      if (step === 1) {
        yield {
          type: "message_complete",
          content: [{ type: "tool_use", id: "c1", name: "mcp_broken", args: {} }],
          stopReason: "tool_use",
          usage: null
        };
        return;
      }
      seenToolResults.push(...req.messages.filter((m) => m.role === "tool"));
      yield {
        type: "message_complete",
        content: [{ type: "text", text: "Recovered after tool failure." }],
        stopReason: "end_turn",
        usage: null
      };
    };

    const reply = await runAgentLoop({
      tenantId: "t1",
      sessionId: "s-recover",
      assistantMessageId: "m-rec",
      provider: "anthropic",
      modelId: "deepagents/claude-sonnet-5",
      vendorModel: "claude-sonnet-5",
      contextWindow: 200_000,
      apiKey: "test",
      baseUrl: null,
      effort: null,
      transport: recoverTransport,
      systemPrompt: null,
      promptText: "Try calling broken MCP tool",
      workspace: new StateWorkspace(),
      mcpClient: {
        callTool: async () => {
          throw new Error("MCP gateway HTTP 502");
        }
      } as never,
      mcpTools: [{ serverId: "srv1", name: "mcp_broken", description: "Broken", inputSchema: { type: "object" }, readOnlyHint: false }],
      mcpToolNames: new Set(["mcp_broken"]),
      mcpToolServers: new Map([["mcp_broken", "srv1"]]),
      mcpToolFacts: new Map(),
      signal: new AbortController().signal,
      policyContext: null,
      toolContextId: null,
      onUsage: () => {},
      awaitDecisions: async () => [],
      emit: (ev) => events.push(ev)
    });
    expect(reply).toBe("Recovered after tool failure.");
    expect(seenToolResults).toHaveLength(1);
    expect(seenToolResults[0]).toMatchObject({ role: "tool", isError: true });
    expect(String(seenToolResults[0]!.content)).toContain("MCP gateway HTTP 502");

    const store = new InMemoryAgentThreadStore();
    const fence = { ...FENCE, sessionId: "s-fail0" };
    await expect(
      runAgentLoop({
        tenantId: "t1",
        sessionId: "s-fail0",
        assistantMessageId: "m-fail0",
        provider: "anthropic",
        modelId: "deepagents/claude-sonnet-5",
        vendorModel: "claude-sonnet-5",
        contextWindow: 200_000,
        apiKey: "test",
        baseUrl: null,
        effort: null,
        transport: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => Promise.reject(new Error("upstream 503"))
          })
        }),
        systemPrompt: null,
        promptText: "Remember this prompt even if step 0 fails",
        workspace: new StateWorkspace(),
        mcpClient: null,
        mcpTools: [],
        mcpToolNames: new Set(),
        mcpToolServers: new Map(),
        mcpToolFacts: new Map(),
        threadStore: store,
        checkpointFence: fence,
        signal: new AbortController().signal,
        policyContext: null,
        toolContextId: null,
        onUsage: () => {},
        awaitDecisions: async () => [],
        emit: () => {}
      })
    ).rejects.toThrow("upstream 503");
    const loaded = await store.loadThread("t1", "s-fail0");
    expect(loaded.messages).toEqual([{ role: "user", content: "Remember this prompt even if step 0 fails" }]);
  });

  test("compacts inside a single long multi-tool turn and counts image tool results at fixed token weight", async () => {
    const imgToolMsg: AgentMessage = {
      role: "tool",
      toolCallId: "img1",
      toolName: "read_file",
      content: [{ type: "image", mimeType: "image/png", data: "A".repeat(400_000) }]
    };
    expect(estimateMessageTokens([imgToolMsg])).toBe(400);

    const longTurn: AgentMessage[] = [{ role: "user", content: "Analyze many files" }];
    const seqs: number[] = [1];
    for (let i = 0; i < 8; i++) {
      longTurn.push({ role: "assistant", content: [{ type: "tool_use", id: `c${i}`, name: "read_file", args: {} }] });
      seqs.push(seqs.length + 1);
      longTurn.push({ role: "tool", toolCallId: `c${i}`, toolName: "read_file", content: "x".repeat(4_000) });
      seqs.push(seqs.length + 1);
    }

    const res = await maybeCompactHistory({
      contextWindow: 4_000,
      existingSummary: null,
      summaryThroughSeq: 0,
      messages: longTurn,
      messageSeqs: seqs,
      callSummaryModel: async function* () {
        yield { type: "text_delta", text: "Compacted earlier tool outputs." };
        yield { type: "message_complete", content: [{ type: "text", text: "Compacted earlier tool outputs." }], stopReason: "end_turn", usage: null };
      },
      onUsage: () => {},
      sessionId: "s-compact"
    });
    expect(res.compacted).toBe(true);
    expect(res.messages.length).toBeLessThan(longTurn.length);
    expect(res.messages[0]?.role).toBe("assistant");
  });
});
