import { EventType, type BaseEvent } from "@ag-ui/client";
import type { AssistantMessage, Context, Model, Models, UserMessage } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { createTestConfig } from "../../test-helpers/test-config.js";
import type { AuditEventStore } from "../audit-event-store.js";
import type { ApprovalStore } from "../auth/approval-store.js";
import type { DynamicConfigService } from "../dynamic-config-service.js";
import type { ManagedToolCatalog } from "../managed-tools/catalog.js";
import { MCP_INVOCATION_META_KEY } from "../mcp/invocation-metadata.js";
import { ModelSpendingError, type ModelSpendingStore } from "../model-spending-store.js";
import { policyArgsHash } from "../policy/policy-approval-proof.js";
import type { PolicyService } from "../policy/policy-service.js";
import * as e2b from "../runtime/e2b-sandbox.js";
import type { ProviderCredentials } from "../runtime/provider-credentials.js";
import type { SessionExecution } from "../session-execution-store.js";
import { PiDurableRuntimeAdapter, type PiDurableRuntimeStores } from "./pi-durable-runtime-adapter.js";

const TENANT_ID = "tenant-pi-test";
const USER_ID = "user-pi-1";
const SESSION_ID = "session-pi-1";
const MODEL_ID = "anthropic/claude-sonnet-4-6";
const VENDOR_MODEL = "claude-sonnet-4-6";

type ScriptedResponse =
  | AssistantMessage
  | ((ctx: Context, callIndex: number, signal?: AbortSignal) => Promise<AssistantMessage> | AssistantMessage);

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
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
    ...overrides
  };
}

function makeScriptedModels(responses: ScriptedResponse[]): {
  models: Models;
  capturedContexts: Context[];
} {
  const capturedContexts: Context[] = [];
  let idx = 0;

  const runStream = (_model: Model<"anthropic-messages">, context: Context, opts?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    const currentIdx = idx++;
    capturedContexts.push(context);
    void (async () => {
      try {
        const spec = responses[currentIdx] ?? makeAssistant([{ type: "text", text: `Fallback reply ${currentIdx}` }]);
        const msg = typeof spec === "function" ? await spec(context, currentIdx, opts?.signal) : spec;
        if (opts?.signal?.aborted) {
          const aborted = makeAssistant([], { stopReason: "aborted", errorMessage: "Aborted" });
          stream.push({ type: "error", reason: "aborted", error: aborted });
          stream.end();
          return;
        }
        stream.push({ type: "start", partial: msg });
        if (msg.stopReason === "error" || msg.stopReason === "aborted") {
          stream.push({ type: "error", reason: msg.stopReason, error: msg });
        } else {
          stream.push({
            type: "done",
            reason: msg.stopReason as "stop" | "length" | "toolUse",
            message: msg
          });
        }
        stream.end();
      } catch (err) {
        const failed = makeAssistant([], {
          stopReason: "error",
          errorMessage: err instanceof Error ? err.message : String(err)
        });
        stream.push({ type: "error", reason: "error", error: failed });
        stream.end();
      }
    })();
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
        stream: (m, c, o) => runStream(m as Model<"anthropic-messages">, c, o),
        streamSimple: (m, c, o) => runStream(m as Model<"anthropic-messages">, c, o)
      }
    })
  );
  return { models, capturedContexts };
}

function makeHarness(overrides: {
  responses: ScriptedResponse[];
  enableSandbox?: boolean;
  approvalPolicy?: "never" | "on-request";
  autoApproveReadOnlyTools?: boolean;
  projectId?: string | null;
  policyDecision?: { gating: boolean; outcome: "allow" | "require_approval" | "block"; matchedRuleId: string | null; explanation?: string };
  mcpServers?: Array<{ id: string; mode: "managed" | "proxy"; routePath: string; version: string; hash: string }>;
  fetchFn?: typeof fetch;
  savedMessages?: Array<{
    messageId: string;
    role: "user" | "assistant";
    content: string;
    userId: string;
    toolResults?: Array<{ status: string; toolName: string | null }>;
  }>;
  modelSpendingOverride?: Partial<Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish">>;
  managedTools?: Array<{ id: string; readOnly: boolean; category: string; requiresUserApproval?: boolean }>;
  providerCredentials?: ProviderCredentials;
}) {
  const { models, capturedContexts } = makeScriptedModels(overrides.responses);
  const config = createTestConfig({
    ANTHROPIC_API_KEY: "test-anthropic-key",
    E2B_API_KEY: overrides.enableSandbox ? "test-e2b-key" : undefined
  });
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis()
  } as unknown as ConstructorParameters<typeof PiDurableRuntimeAdapter>[2];

  const runtimePolicy = {
    id: "pol-1",
    version: "1",
    hash: "pol-hash",
    approvalPolicy: overrides.approvalPolicy ?? "never",
    sandboxMode: "workspace-write" as const,
    sandboxEgressDomains: [],
    allowCommandExecution: overrides.enableSandbox ?? false,
    autoApproveReadOnlyTools: overrides.autoApproveReadOnlyTools ?? true,
    webSearchMode: "disabled" as const,
    enabledToolIds: [],
    policyEnforcementMode: "enforce" as const,
    developerInstructions: "You are a helpful Cogniplane assistant."
  };

  const dynamicConfig = {
    compileRuntimeConfig: vi.fn().mockResolvedValue({
      hash: "bundle-hash-1",
      runtimePolicy,
      skills: [],
      mcpServers: overrides.mcpServers ?? [],
      sources: { mcpServers: [], integrationAccounts: {} }
    }),
    getRuntimePolicy: vi.fn().mockResolvedValue(runtimePolicy)
  } as unknown as DynamicConfigService;

  const addTokenUsage = vi.fn().mockResolvedValue(undefined);
  const approvalRecords = new Map<
    string,
    { approvalId: string; status: string; tenantId: string; userId: string; sessionId: string }
  >();
  const approvals = {
    create: vi.fn().mockImplementation(async (input: { approvalId: string; tenantId: string; userId: string; sessionId: string }) => {
      const rec = { ...input, status: "pending" };
      approvalRecords.set(input.approvalId, rec);
      return rec;
    }),
    get: vi.fn().mockImplementation(async (_tenantId: string, approvalId: string) => {
      return approvalRecords.get(approvalId) ?? null;
    }),
    resolve: vi.fn().mockImplementation(
      async (_tenantId: string, approvalId: string, _userId: string, decision: "approve" | "reject") => {
        const rec = approvalRecords.get(approvalId);
        if (!rec) return null;
        if (rec.status !== "pending") return rec;
        rec.status = decision === "approve" ? "approved" : "rejected";
        return rec;
      }
    ),
    expire: vi.fn().mockImplementation(async (_tenantId: string, approvalId: string) => {
      const rec = approvalRecords.get(approvalId);
      if (!rec) return null;
      if (rec.status === "pending") rec.status = "expired";
      return rec;
    })
  } as unknown as ApprovalStore;

  const projectId = overrides.projectId ?? null;
  const stores: PiDurableRuntimeStores = {
    approvals,
    executions: {
      isCurrent: vi.fn().mockResolvedValue(true),
      bindRuntime: vi.fn().mockResolvedValue(undefined)
    },
    conversationMessages: {
      listBySession: vi.fn().mockResolvedValue({
        messages: (overrides.savedMessages ?? []).map((m) => ({
          ...m,
          toolResults: m.toolResults ?? []
        }))
      })
    },
    sessions: {
      getReadable: vi.fn().mockResolvedValue({
        sessionId: SESSION_ID,
        tenantId: TENANT_ID,
        userId: USER_ID,
        status: "active",
        purpose: "chat",
        projectId
      })
    },
    auditEvents: { create: vi.fn().mockResolvedValue(undefined) } as unknown as AuditEventStore,
    policyService: {
      evaluate: vi.fn().mockResolvedValue(
        overrides.policyDecision ?? { gating: false, outcome: "allow", matchedRuleId: null }
      )
    } as unknown as Pick<PolicyService, "evaluate">,
    messages: { addTokenUsage },
    modelSpending: {
      reserve: vi.fn().mockResolvedValue({
        tenantId: TENANT_ID,
        userId: USER_ID,
        sessionId: SESSION_ID,
        reservationId: "res-1",
        reservedMicroUsd: 1_000_000,
        turnContext: "interactive"
      }),
      startCall: vi.fn().mockResolvedValue(undefined),
      completeCall: vi.fn().mockResolvedValue(undefined),
      failCall: vi.fn().mockResolvedValue(undefined),
      finish: vi.fn().mockResolvedValue(undefined),
      ...overrides.modelSpendingOverride
    },
    tenantMembers: {
      isUserBetaTester: vi.fn().mockResolvedValue(false),
      getActiveRole: vi.fn().mockResolvedValue("member")
    },
    toolContexts: {
      extend: vi.fn().mockResolvedValue(true),
      liveness: vi.fn().mockResolvedValue("live")
    },
    activeTurns: {
      keepAlive: vi.fn(),
      snapshot: vi.fn().mockReturnValue(new Set<string>())
    }
  };

  const managedToolMap = new Map((overrides.managedTools ?? []).map((t) => [t.id, t]));
  const managedToolCatalog = {
    listIds: () => [...managedToolMap.keys()],
    listReadOnlyIds: () => [...managedToolMap.values()].filter((t) => t.readOnly).map((t) => t.id),
    get: (id: string) => managedToolMap.get(id)
  } as unknown as Pick<ManagedToolCatalog, "listIds" | "listReadOnlyIds" | "get">;

  const adapter = new PiDurableRuntimeAdapter(
    config,
    dynamicConfig,
    logger,
    stores,
    overrides.providerCredentials,
    managedToolCatalog,
    { models, fetchFn: overrides.fetchFn }
  );

  return { adapter, capturedContexts, addTokenUsage, stores };
}

async function collectEvents(iterable: AsyncIterable<BaseEvent>, onEvent?: (ev: BaseEvent) => void): Promise<BaseEvent[]> {
  const out: BaseEvent[] = [];
  for await (const ev of iterable) {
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

describe("PiDurableRuntimeAdapter", () => {
  describe("turns with an open E2B sandbox", () => {
    async function openSandbox() {
      const renew = vi.fn<e2b.E2bSandboxLike["setTimeout"]>().mockResolvedValue(undefined);
      const getInfo = vi.fn<e2b.E2bSandboxClassLike["getInfo"]>().mockResolvedValue({
        network: { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false }
      });
      const sandbox = {
        sandboxId: "sbx-test",
        commands: { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
        files: { write: vi.fn(), read: vi.fn(), getInfo: vi.fn() },
        setTimeout: renew,
        kill: vi.fn()
      };
      const provider = { create: vi.fn(async () => sandbox), connect: vi.fn(), kill: vi.fn(), getInfo };
      const loader = vi.spyOn(e2b, "loadE2bSandboxClass").mockResolvedValue(provider);
      onTestFinished(() => loader.mockRestore());
      const { adapter, capturedContexts } = makeHarness({ responses: [], enableSandbox: true });
      onTestFinished(() => adapter.close());
      const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
      const input = { prompt: "Hello", toolContextId: null, model: MODEL_ID };
      const sync = async () => { await adapter.writeRuntimeFile(SESSION_ID, "/file.txt", "test"); };
      await collectEvents(adapter.runMessageAGUI(ref, { ...input, onBeforeTurn: sync }));
      expect(sandbox.files.write).toHaveBeenCalledOnce();
      expect(renew).not.toHaveBeenCalled();
      capturedContexts.length = 0;
      getInfo.mockClear();
      return { adapter, ref, input, capturedContexts, renew, provider, sandbox, sync };
    }

    test("prepares the turn during renewal and waits before sending the prompt", async () => {
      const { adapter, ref, input, capturedContexts, renew, provider } = await openSandbox();
      let release!: () => void;
      renew.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
      const events = vi.fn();
      const done = collectEvents(adapter.runMessageAGUI(ref, input), events);
      try {
        await vi.waitFor(() => {
          expect(renew).toHaveBeenCalledOnce();
          expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: EventType.RUN_STARTED }));
        });
        expect(capturedContexts).toHaveLength(0);
      } finally {
        release();
      }
      expect((await done).at(-1)?.type).toBe(EventType.RUN_FINISHED);
      expect(capturedContexts).toHaveLength(1);
      expect(provider.getInfo).toHaveBeenCalledOnce();
    });

    test.each(["text", "file"])("stopping a %s turn during renewal skips the remaining work", async (kind) => {
      const { adapter, ref, input, capturedContexts, renew, sync } = await openSandbox();
      const stop = new AbortController();
      const syncFiles = vi.fn(sync);
      const onBeforeTurn = kind === "file" ? syncFiles : undefined;
      renew.mockImplementationOnce((_ms, limits) =>
        new Promise<void>((resolve) => limits!.signal!.addEventListener("abort", () => resolve()))
      );
      const done = collectEvents(adapter.runMessageAGUI(ref, { ...input, onBeforeTurn, cancelSignal: stop.signal }));
      await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce());
      expect(syncFiles).not.toHaveBeenCalled();
      stop.abort();
      expect((await done).at(-1)).toMatchObject({ type: EventType.RUN_FINISHED, result: { interrupted: true } });
      expect(renew.mock.calls[0]![1]?.signal?.aborted).toBe(true);
      expect(syncFiles).not.toHaveBeenCalled();
      expect(capturedContexts).toHaveLength(0);
    });

    test.each(["expired", "network policy"])("delivers one workspace reset notice for %s", async (reason) => {
      const { adapter, ref, input, provider, renew, sandbox, sync } = await openSandbox();
      if (reason === "expired") provider.getInfo.mockRejectedValueOnce(new Error("sandbox not found"));
      else provider.getInfo.mockResolvedValueOnce({ network: { allowPublicTraffic: true } });

      // Expiry is detected before file sync. The policy change happens on a text-only turn.
      const onBeforeTurn = reason === "expired" ? sync : undefined;
      const events = await collectEvents(adapter.runMessageAGUI(ref, { ...input, onBeforeTurn }));
      expect(events[0]?.type).toBe(EventType.RUN_STARTED);
      expect(events.filter((e) => "name" in e && e.name === "runtime_notice")).toMatchObject([
        { value: { noticeId: "sandbox-recreated:sbx-test", title: "Workspace reset", message: expect.stringContaining(reason) } }
      ]);
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
      expect(sandbox.kill).toHaveBeenCalledTimes(reason === "expired" ? 0 : 1);
      expect(provider.create).toHaveBeenCalledTimes(onBeforeTurn ? 2 : 1);
      expect(renew).not.toHaveBeenCalled();
    });
  });

  test("multi-turn personal chat preserves durable history and persists token usage", async () => {
    const { adapter, capturedContexts, addTokenUsage } = makeHarness({
      responses: [
        makeAssistant([{ type: "text", text: "Hello from turn 1" }]),
        makeAssistant([{ type: "text", text: "Remembering turn 1" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events1 = await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "First message",
        toolContextId: null,
        model: MODEL_ID
      })
    );
    expect(textOf(events1)).toBe("Hello from turn 1");
    expect(events1[0]?.type).toBe(EventType.RUN_STARTED);
    expect(events1.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(addTokenUsage).toHaveBeenCalledTimes(1);

    const events2 = await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "Second message",
        toolContextId: null,
        model: MODEL_ID
      })
    );
    expect(textOf(events2)).toBe("Remembering turn 1");

    // Turn 2's provider context must include Turn 1's user + assistant messages AND Turn 2's prompt.
    expect(capturedContexts).toHaveLength(2);
    const turn2NonSystemRoles = capturedContexts[1]!.messages
      .filter((m) => m.role !== "system")
      .map((m) => m.role);
    expect(turn2NonSystemRoles).toEqual(["user", "assistant", "user"]);

    await adapter.close();
  });

  test("injects ephemeral projectInstructions and TurnImage via beforeRequest without persisting them", async () => {
    const { adapter, capturedContexts } = makeHarness({
      responses: [
        makeAssistant([{ type: "text", text: "Saw image and instructions" }]),
        makeAssistant([{ type: "text", text: "Second turn clean" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });

    await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "Describe this image",
        projectInstructions: { projectId: "p1", revision: 1, instructions: "SECRET_EPHEMERAL_INSTRUCTION" },
        userInputs: [
          { type: "text", text: "Describe this image" },
          { type: "image", name: "shot.png", mimeType: "image/png", data: "iVBORw0KGgo=" }
        ],
        toolContextId: null,
        model: MODEL_ID
      })
    );

    // Turn 1 model request must contain the transient instructions and image block.
    const turn1Serialized = JSON.stringify(capturedContexts[0]!.messages);
    expect(turn1Serialized).toContain("SECRET_EPHEMERAL_INSTRUCTION");
    expect(turn1Serialized).toContain("iVBORw0KGgo=");

    // Turn 2 without projectInstructions or images must NOT see Turn 1's ephemeral blocks!
    await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "Follow up",
        toolContextId: null,
        model: MODEL_ID
      })
    );
    const turn2Serialized = JSON.stringify(capturedContexts[1]!.messages);
    expect(turn2Serialized).not.toContain("SECRET_EPHEMERAL_INSTRUCTION");
    expect(turn2Serialized).not.toContain("iVBORw0KGgo=");

    await adapter.close();
  });

  test("StateWorkspace files persist across turns in CogniplaneVirtualFilesDoc and write_todos emits /plan", async () => {
    const { adapter } = makeHarness({
      responses: [
        // Turn 1: write_todos + write_file
        makeAssistant([
          {
            type: "toolCall",
            id: "call-todo-1",
            name: "write_todos",
            arguments: { todos: [{ content: "Create notes.txt", status: "in_progress" }] }
          },
          {
            type: "toolCall",
            id: "call-write-1",
            name: "write_file",
            arguments: { file_path: "/notes.txt", content: "durable pi file" }
          }
        ]),
        makeAssistant([{ type: "text", text: "Wrote /notes.txt" }]),
        // Turn 2: read_file back
        makeAssistant([
          {
            type: "toolCall",
            id: "call-read-2",
            name: "read_file",
            arguments: { file_path: "/notes.txt" }
          }
        ]),
        makeAssistant([{ type: "text", text: "Read complete" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events1 = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Write a file", toolContextId: null, model: MODEL_ID })
    );

    // write_todos emits STATE_DELTA /plan and NO TOOL_CALL_START card.
    const planDeltas = events1.filter((e) => e.type === EventType.STATE_DELTA);
    expect(planDeltas.length).toBeGreaterThanOrEqual(1);
    const startedToolNames = events1
      .filter((e) => e.type === EventType.TOOL_CALL_START)
      .map((e) => (e as unknown as { toolCallName: string }).toolCallName);
    expect(startedToolNames).toEqual(["write_file"]);

    // Verify readRuntimeFile and statRuntimeFile see the written file.
    const bytes = await adapter.readRuntimeFile(SESSION_ID, "/notes.txt");
    expect(new TextDecoder().decode(bytes)).toBe("durable pi file");
    const stat = await adapter.statRuntimeFile(SESSION_ID, "/notes.txt");
    expect(stat.sizeBytes).toBe("durable pi file".length);

    // Turn 2 reads the file via tool call.
    const events2 = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Read it back", toolContextId: null, model: MODEL_ID })
    );
    const readResult = events2.find((e) => e.type === EventType.TOOL_CALL_RESULT) as { content: string } | undefined;
    expect(readResult?.content).toContain("durable pi file");

    await adapter.close();
  });

  test("step-atomic approvals: rejecting one tool blocks sibling tools in the same step", async () => {
    const { adapter } = makeHarness({
      approvalPolicy: "on-request",
      autoApproveReadOnlyTools: true,
      responses: [
        // Model proposes a gated write_file AND an ungated write_file/read_file in the same step.
        // Because write_file is gated, the entire step waits on StepApprovalSignal.
        makeAssistant([
          {
            type: "toolCall",
            id: "tc-write-a",
            name: "write_file",
            arguments: { file_path: "/blocked-a.txt", content: "should not exist" }
          },
          {
            type: "toolCall",
            id: "tc-read-b",
            name: "ls",
            arguments: { path: "/" }
          }
        ]),
        makeAssistant([{ type: "text", text: "Understood, cancelled." }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const approvalIds: string[] = [];

    const events = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Write blocked file", toolContextId: null, model: MODEL_ID }),
      (ev) => {
        if (ev.type === EventType.CUSTOM && (ev as unknown as { name: string }).name === "approval_required") {
          const val = (ev as unknown as { value: { approvalId: string } }).value;
          approvalIds.push(val.approvalId);
          void adapter.resolveApproval({
            tenantId: TENANT_ID,
            approvalId: val.approvalId,
            userId: USER_ID,
            decision: "reject"
          });
        }
      }
    );

    expect(approvalIds).toHaveLength(1);
    expect(textOf(events)).toBe("Understood, cancelled.");

    // Neither tool ran: /blocked-a.txt does not exist, and BOTH root cards got declined status.
    await expect(adapter.readRuntimeFile(SESSION_ID, "/blocked-a.txt")).rejects.toThrow();
    const declinedCards = events
      .filter((e) => e.type === EventType.CUSTOM && (e as unknown as { name: string }).name === "tool_status")
      .map((e) => (e as unknown as { value: { toolName: string; status: string } }).value);
    expect(declinedCards).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolName: "write_file", status: "declined" }),
        expect.objectContaining({ toolName: "ls", status: "declined" })
      ])
    );

    await adapter.close();
  });

  test("step-atomic approval + Policy Center proof injects single-use policyApprovalId into MCP _meta", async () => {
    const capturedMcpCalls: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: Record<string, unknown> };
      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "crm_update",
                  description: "Update CRM record",
                  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
                }
              ]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (body.method === "tools/call") {
        capturedMcpCalls.push(body.params ?? {});
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "CRM updated" }], isError: false }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const { adapter } = makeHarness({
      approvalPolicy: "never",
      policyDecision: {
        gating: true,
        outcome: "require_approval",
        matchedRuleId: "rule-crm-1",
        explanation: "CRM updates require approval."
      },
      mcpServers: [{ id: "srv-crm", mode: "proxy", routePath: "/mcp/srv-crm", version: "1", hash: "h1" }],
      fetchFn: fetchFn as unknown as typeof fetch,
      responses: [
        makeAssistant([
          { type: "toolCall", id: "tc-crm-1", name: "crm_update", arguments: { id: "rec-42" } }
        ]),
        makeAssistant([{ type: "text", text: "CRM done" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    let approvedId: string | null = null;
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "Update CRM rec-42",
        toolContextId: "tctx-1",
        model: MODEL_ID
      }),
      (ev) => {
        if (ev.type === EventType.CUSTOM && (ev as unknown as { name: string }).name === "approval_required") {
          approvedId = (ev as unknown as { value: { approvalId: string } }).value.approvalId;
          void adapter.resolveApproval({
            tenantId: TENANT_ID,
            approvalId: approvedId,
            userId: USER_ID,
            decision: "approve"
          });
        }
      }
    );

    expect(approvedId).toBeTruthy();
    expect(textOf(events)).toBe("CRM done");
    expect(capturedMcpCalls).toHaveLength(1);
    const meta = (capturedMcpCalls[0]?._meta as Record<string, Record<string, unknown>> | undefined)?.[MCP_INVOCATION_META_KEY];
    expect(meta?.toolContextId).toBe("tctx-1");
    expect(typeof meta?.policyApprovalId).toBe("string");

    await adapter.close();
  });

  test("task subagent executes in child conversation without render_ui or nested task", async () => {
    const { adapter, capturedContexts } = makeHarness({
      responses: [
        // Root turn 1: delegates to task subagent
        makeAssistant([
          {
            type: "toolCall",
            id: "tc-sub-1",
            name: "task",
            arguments: { description: "Write /sub.txt with hello", subagent_type: "general-purpose" }
          }
        ]),
        // Subagent turn 1: calls write_file
        makeAssistant([
          {
            type: "toolCall",
            id: "tc-sub-write",
            name: "write_file",
            arguments: { file_path: "/sub.txt", content: "from subagent" }
          }
        ]),
        // Subagent turn 2: final answer
        makeAssistant([{ type: "text", text: "Subagent finished writing /sub.txt" }]),
        // Root turn 2: final answer
        makeAssistant([{ type: "text", text: "All set!" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "Delegate file creation",
        generativeUiTransport: "tool",
        toolContextId: null,
        model: MODEL_ID
      })
    );

    expect(textOf(events)).toBe("All set!");
    expect(capturedContexts).toHaveLength(4);

    // Root context offers render_ui and task; subagent context (call index 1) excludes both!
    const offeredToolNames = (ctx: Context): string[] => {
      const names = new Set((ctx.tools ?? []).map((t) => t.name));
      for (const msg of ctx.messages) {
        const rec = msg as unknown as { toolsAdded?: Array<{ name: string }> };
        if (Array.isArray(rec.toolsAdded)) {
          for (const t of rec.toolsAdded) names.add(t.name);
        }
      }
      return [...names];
    };
    const rootTools = offeredToolNames(capturedContexts[0]!);
    const subagentTools = offeredToolNames(capturedContexts[1]!);
    expect(rootTools).toContain("render_ui");
    expect(rootTools).toContain("task");
    expect(subagentTools).not.toContain("render_ui");
    expect(subagentTools).not.toContain("task");
    expect(subagentTools).toContain("write_file");

    // Subagent's workspace write persisted!
    const bytes = await adapter.readRuntimeFile(SESSION_ID, "/sub.txt");
    expect(new TextDecoder().decode(bytes)).toBe("from subagent");

    await adapter.close();
  });

  test("model refusal in a subagent stops the whole turn with fatalError", async () => {
    const { adapter, capturedContexts } = makeHarness({
      responses: [
        // Root turn 1: delegates to task subagent
        makeAssistant([
          {
            type: "toolCall",
            id: "tc-sub-refuse",
            name: "task",
            arguments: { description: "Run risky step", subagent_type: "general-purpose" }
          }
        ]),
        // Subagent turn 1: provider returns a safety refusal matching ModelRefusalError classification
        makeAssistant([], {
          stopReason: "error",
          errorMessage: "Model output blocked by refusal safety policy"
        }),
        // Guard against erroneous parent continuation after refusal
        makeAssistant([{ type: "text", text: "Parent should not run again" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "Delegate and hit refusal",
        generativeUiTransport: "tool",
        toolContextId: null,
        model: MODEL_ID
      })
    );

    const runError = events.find((e) => e.type === EventType.RUN_ERROR) as { message?: string } | undefined;
    expect(runError).toBeDefined();
    expect(runError?.message).toBe("The model refused this request. Change the request, or select another model.");
    expect(capturedContexts).toHaveLength(2);
    expect(textOf(events)).toBe("");
    expect(events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(false);

    await adapter.close();
  });

  test("project chat seeds author-labeled history, emits Workspace reset notice, and tears down after turn", async () => {
    const execution: SessionExecution = {
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      userId: USER_ID,
      executionId: "exec-proj-1",
      ownerId: "owner-1",
      projectId: "proj-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      turnContext: "interactive"
    };

    const { adapter, capturedContexts } = makeHarness({
      projectId: "proj-1",
      savedMessages: [
        { messageId: "m1", role: "user", content: "Teammate prompt", userId: "other-member" },
        {
          messageId: "m2",
          role: "assistant",
          content: "Created draft.txt",
          userId: "other-member",
          toolResults: [{ status: "completed", toolName: "write_file" }]
        },
        { messageId: "m3", role: "user", content: "My turn now", userId: USER_ID }
      ],
      responses: [makeAssistant([{ type: "text", text: "Project reply" }])]
    });

    const ref = await adapter.createSession({
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      userId: USER_ID,
      execution
    });

    const events = await collectEvents(
      adapter.runMessageAGUI(ref, {
        prompt: "My turn now",
        assistantMessageId: "m4",
        toolContextId: null,
        model: MODEL_ID
      })
    );

    expect(textOf(events)).toBe("Project reply");
    const notices = events
      .filter((e) => e.type === EventType.CUSTOM && (e as unknown as { name: string }).name === "runtime_notice")
      .map((e) => (e as unknown as { value: { title: string } }).value.title);
    expect(notices).toContain("Workspace reset");

    // Author label applied to teammate's historical message
    const firstHistoryUser = capturedContexts[0]!.messages.find((m) => m.role === "user") as UserMessage;
    expect(String(firstHistoryUser.content)).toContain("another project member");

    // Project runtime is torn down immediately after the turn
    expect(adapter.hasSession(SESSION_ID)).toBe(false);

    await adapter.close();
  });

  test("SpendingMeter budget exhaustion emits client-safe RUN_ERROR without hanging", async () => {
    const { adapter } = makeHarness({
      responses: [makeAssistant([{ type: "text", text: "Should not run" }])],
      modelSpendingOverride: {
        startCall: vi.fn().mockRejectedValue(new ModelSpendingError("budget_exceeded", "Monthly spending cap reached."))
      }
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Over budget", toolContextId: null, model: MODEL_ID })
    );

    const errEv = events.find((e) => e.type === EventType.RUN_ERROR) as { message: string } | undefined;
    expect(errEv).toBeDefined();
    expect(errEv?.message).toContain("Monthly spending cap reached.");

    await adapter.close();
  });

  test("interruptTurn stops in-flight turn cleanly and keeps personal session warm", async () => {
    const { adapter } = makeHarness({
      responses: [
        (_ctx, _idx, signal) =>
          new Promise<AssistantMessage>((resolve) => {
            signal?.addEventListener(
              "abort",
              () => resolve(makeAssistant([], { stopReason: "aborted", errorMessage: "Aborted" })),
              { once: true }
            );
          }),
        makeAssistant([{ type: "text", text: "Follow-up after interrupt" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });

    const turn1Events: BaseEvent[] = [];
    const turn1Done = collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Long turn", toolContextId: null, model: MODEL_ID }),
      (ev) => {
        turn1Events.push(ev);
        if (ev.type === EventType.RUN_STARTED) {
          setTimeout(() => {
            void adapter.interruptTurn({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
          }, 25);
        }
      }
    );

    const events1 = await turn1Done;
    const finished1 = events1.at(-1) as { type: string; result?: { interrupted?: boolean } };
    expect(finished1.type).toBe(EventType.RUN_FINISHED);
    expect(finished1.result?.interrupted).toBe(true);

    // Personal session stays warm and handles the next turn cleanly!
    expect(adapter.hasSession(SESSION_ID)).toBe(true);
    const events2 = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Next turn", toolContextId: null, model: MODEL_ID })
    );
    expect(textOf(events2)).toBe("Follow-up after interrupt");

    await adapter.close();
  });

  test("post-model spending allowance exhaustion blocks mutating tool execution before side effects", async () => {
    const { adapter } = makeHarness({
      approvalPolicy: "never",
      modelSpendingOverride: {
        reserve: vi.fn().mockResolvedValue({
          tenantId: TENANT_ID,
          userId: USER_ID,
          sessionId: SESSION_ID,
          reservationId: "res-tiny",
          reservedMicroUsd: 1,
          turnContext: "interactive"
        })
      },
      responses: [
        makeAssistant(
          [
            {
              type: "toolCall",
              id: "tc-over-budget",
              name: "write_file",
              arguments: { file_path: "/must-not-exist.txt", content: "blocked" }
            }
          ],
          {
            usage: {
              input: 50_000,
              output: 10_000,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 60_000,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
            }
          }
        )
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Write after exhausting budget", toolContextId: null, model: MODEL_ID })
    );

    const errEv = events.find((e) => e.type === EventType.RUN_ERROR) as { message: string } | undefined;
    expect(errEv).toBeDefined();
    expect(errEv?.message).toContain("model allowance");
    await expect(adapter.readRuntimeFile(SESSION_ID, "/must-not-exist.txt")).rejects.toThrow();

    await adapter.close();
  });

  test("coerced MCP tool arguments match between approval display, policyArgsHash, and dispatched call", async () => {
    const capturedMcpArgs: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { arguments?: Record<string, unknown> };
      };
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "billing_refund",
                  description: "Issue refund",
                  inputSchema: {
                    type: "object",
                    properties: { amount: { type: "integer" } },
                    required: ["amount"]
                  }
                }
              ]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (body.method === "tools/call") {
        capturedMcpArgs.push(body.params?.arguments ?? {});
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "Refunded" }] } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const { adapter, stores } = makeHarness({
      approvalPolicy: "never",
      policyDecision: {
        gating: true,
        outcome: "require_approval",
        matchedRuleId: "rule-refund",
        explanation: "Refunds require approval."
      },
      mcpServers: [{ id: "srv-bill", mode: "proxy", routePath: "/mcp/srv-bill", version: "1", hash: "h1" }],
      fetchFn: fetchFn as unknown as typeof fetch,
      responses: [
        makeAssistant([
          // String "42" is coerced by Ajv to integer 42.
          { type: "toolCall", id: "tc-refund", name: "billing_refund", arguments: { amount: "42" } }
        ]),
        makeAssistant([{ type: "text", text: "Refund complete" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Refund 42", toolContextId: "tctx-refund", model: MODEL_ID }),
      (ev) => {
        if (ev.type === EventType.CUSTOM && (ev as unknown as { name: string }).name === "approval_required") {
          const val = (ev as unknown as { value: { approvalId: string } }).value;
          void adapter.resolveApproval({
            tenantId: TENANT_ID,
            approvalId: val.approvalId,
            userId: USER_ID,
            decision: "approve"
          });
        }
      }
    );

    expect(textOf(events)).toBe("Refund complete");
    const createdApproval = vi.mocked(stores.approvals.create).mock.calls[0]?.[0] as {
      requestPayload?: { amount?: unknown; policyApproval?: { argsHash?: string } };
    };
    expect(createdApproval?.requestPayload?.amount).toBe(42);
    expect(createdApproval?.requestPayload?.policyApproval?.argsHash).toBe(policyArgsHash({ amount: 42 }));
    expect(capturedMcpArgs).toEqual([{ amount: 42 }]);

    await adapter.close();
  });

  test("parallel MCP calls with duplicate provider callIds receive distinct single-use proofs and tool cards", async () => {
    const capturedCalls: Array<{ args: Record<string, unknown>; approvalId?: string }> = [];
    const fetchFn = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { arguments?: Record<string, unknown>; _meta?: Record<string, Record<string, unknown>> };
      };
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "ticket_tag",
                  description: "Tag ticket",
                  inputSchema: { type: "object", properties: { ticketId: { type: "string" } }, required: ["ticketId"] }
                }
              ]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (body.method === "tools/call") {
        const meta = body.params?._meta?.[MCP_INVOCATION_META_KEY];
        capturedCalls.push({
          args: body.params?.arguments ?? {},
          approvalId: typeof meta?.policyApprovalId === "string" ? meta.policyApprovalId : undefined
        });
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "Tagged" }] } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });

    const { adapter } = makeHarness({
      approvalPolicy: "never",
      policyDecision: {
        gating: true,
        outcome: "require_approval",
        matchedRuleId: "rule-tag",
        explanation: "Tagging requires approval."
      },
      mcpServers: [{ id: "srv-tickets", mode: "proxy", routePath: "/mcp/srv-tickets", version: "1", hash: "h1" }],
      fetchFn: fetchFn as unknown as typeof fetch,
      responses: [
        makeAssistant([
          // Both calls intentionally reuse the same provider callId "dup-id".
          { type: "toolCall", id: "dup-id", name: "ticket_tag", arguments: { ticketId: "T-1" } },
          { type: "toolCall", id: "dup-id", name: "ticket_tag", arguments: { ticketId: "T-2" } }
        ]),
        makeAssistant([{ type: "text", text: "Tagged both" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const approvalIds: string[] = [];
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Tag both tickets", toolContextId: "tctx-dup", model: MODEL_ID }),
      (ev) => {
        if (ev.type === EventType.CUSTOM && (ev as unknown as { name: string }).name === "approval_required") {
          const id = (ev as unknown as { value: { approvalId: string } }).value.approvalId;
          approvalIds.push(id);
          void adapter.resolveApproval({
            tenantId: TENANT_ID,
            approvalId: id,
            userId: USER_ID,
            decision: "approve"
          });
        }
      }
    );

    expect(textOf(events)).toBe("Tagged both");
    expect(approvalIds).toHaveLength(2);
    expect(capturedCalls).toHaveLength(2);
    expect(capturedCalls.map((c) => c.args).sort((a, b) => String(a.ticketId).localeCompare(String(b.ticketId)))).toEqual([
      { ticketId: "T-1" },
      { ticketId: "T-2" }
    ]);
    expect(capturedCalls.map((c) => c.approvalId).filter(Boolean)).toHaveLength(2);
    expect(new Set(capturedCalls.map((c) => c.approvalId)).size).toBe(2);

    const completedToolStarts = events.filter((e) => e.type === EventType.TOOL_CALL_START);
    expect(completedToolStarts).toHaveLength(2);

    await adapter.close();
  });

  test("tenant provider credential lookup errors fail closed instead of falling back to platform env key", async () => {
    const providerCredentials = {
      resolveKey: vi.fn().mockRejectedValue(new Error("kms unavailable"))
    } as unknown as ProviderCredentials;

    const { adapter } = makeHarness({
      providerCredentials,
      responses: [makeAssistant([{ type: "text", text: "Should never bill platform key" }])]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    await expect(
      collectEvents(adapter.runMessageAGUI(ref, { prompt: "Hello", toolContextId: null, model: MODEL_ID }))
    ).rejects.toThrow("kms unavailable");

    await adapter.close();
  });

  test("built-in tool arguments and outputs are redacted in live AG-UI events", async () => {
    const fakeSecret = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const { adapter } = makeHarness({
      approvalPolicy: "never",
      responses: [
        makeAssistant([
          {
            type: "toolCall",
            id: "tc-secret-write",
            name: "write_file",
            arguments: { file_path: "/creds.txt", content: `API_KEY=${fakeSecret}` }
          }
        ]),
        makeAssistant([
          {
            type: "toolCall",
            id: "tc-secret-read",
            name: "read_file",
            arguments: { file_path: "/creds.txt" }
          }
        ]),
        makeAssistant([{ type: "text", text: "Done" }])
      ]
    });

    const ref = await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });
    const events = await collectEvents(
      adapter.runMessageAGUI(ref, { prompt: "Handle secret", toolContextId: null, model: MODEL_ID })
    );

    expect(textOf(events)).toBe("Done");
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(fakeSecret);
    expect(serialized).toContain("[REDACTED]");

    await adapter.close();
  });

  test("records the runtime manifest, reports health, and ends sessions on each invalidation", async () => {
    const { adapter, stores } = makeHarness({ responses: [] });
    const upsert = vi.fn().mockResolvedValue(undefined);
    const setStatus = vi.fn().mockRejectedValue(new Error("db down"));
    stores.runtimeSessions = { upsert, setStatus } as unknown as NonNullable<PiDurableRuntimeStores["runtimeSessions"]>;
    const owner = { tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID };

    await adapter.createSession(owner);
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        runtimeProvider: "pi-durable",
        status: "active",
        manifestMetadata: expect.objectContaining({
          manifestVersion: "1",
          configBundleHash: "bundle-hash-1",
          runtimePolicy: expect.objectContaining({ id: "pol-1", approvalPolicy: "never", networkMode: "deny-all" }),
          skills: [],
          mcpServers: [],
          config: { skillsPath: "n/a", customSkillsEnabled: false, customMcpServersEnabled: false }
        })
      })
    );
    expect(adapter.getHealthSnapshot()).toEqual({ activeRuntimeCount: 1, activeTurnCount: 0 });
    expect(adapter.getRuntimeHealthDetail(TENANT_ID)).toEqual([
      expect.objectContaining({ sessionId: SESSION_ID, healthStatus: "healthy", hasActiveTurn: false })
    ]);
    expect(adapter.getRuntimeHealthDetail("other-tenant")).toEqual([]);
    expect(await adapter.interruptTurn(owner)).toBe("no_active_turn");

    // A tenant invalidation ends the session. A failed status write is only logged.
    expect(await adapter.invalidateTenantRuntimes(TENANT_ID, { idleOnly: true, workspaceResetReason: "Settings changed" })).toEqual([
      SESSION_ID
    ]);
    expect(adapter.hasSession(SESSION_ID)).toBe(false);
    expect(setStatus).toHaveBeenCalledWith(TENANT_ID, SESSION_ID, USER_ID, "terminated", expect.any(String));

    await adapter.createSession(owner);
    expect(await adapter.invalidateRuntimesForUser(TENANT_ID, "other-user")).toEqual([]);
    expect(await adapter.invalidateRuntimesForUser(TENANT_ID, USER_ID, { reason: "security_change" })).toEqual([SESSION_ID]);
    expect(adapter.hasSession(SESSION_ID)).toBe(false);

    // An integration change waits for an admitted turn, and the end of its admission ends the session.
    await adapter.createSession(owner);
    vi.mocked(stores.activeTurns.snapshot).mockReturnValueOnce(new Set([SESSION_ID]));
    expect(await adapter.invalidateRuntimesForIntegration(TENANT_ID, USER_ID, "int-1")).toEqual([]);
    expect(adapter.hasSession(SESSION_ID)).toBe(true);
    await expect(adapter.finishTurnAdmission({ ...owner, userId: "other-user" })).rejects.toThrow();
    await adapter.finishTurnAdmission(owner);
    expect(adapter.hasSession(SESSION_ID)).toBe(false);
    await adapter.finishTurnAdmission(owner);

    await adapter.createSession(owner);
    expect(await adapter.invalidateRuntimesForIntegration(TENANT_ID, USER_ID, "int-1")).toEqual([SESSION_ID]);
    expect(adapter.hasSession(SESSION_ID)).toBe(false);

    await adapter.close();
  });

  test("reads, stats and writes runtime files in the session workspace", async () => {
    const { adapter } = makeHarness({ responses: [] });
    await adapter.createSession({ tenantId: TENANT_ID, sessionId: SESSION_ID, userId: USER_ID });

    expect(await adapter.writeRuntimeFile(SESSION_ID, "/out/report.txt", "hello")).toBe("/out/report.txt");
    expect(await adapter.statRuntimeFile(SESSION_ID, "/out/report.txt")).toEqual({ sizeBytes: 5 });
    expect(new TextDecoder().decode(await adapter.readRuntimeFile(SESSION_ID, "/out/report.txt"))).toBe("hello");
    await expect(adapter.readRuntimeFile("no-such-session", "/x")).rejects.toThrow();

    await adapter.close();
  });
});

