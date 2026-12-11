// Dual-runtime behavioral parity suite: runs the same behavioral contracts
// (AG-UI event order, approvals & Policy Center proofs, cancellation &
// revocation, tool outcomes, E2B sandbox writes & confinement, and turn image
// isolation) through BOTH DeepAgentsRuntimeAdapter and NativeRuntimeAdapter.

import { EventType, verifyEvents, type BaseEvent } from "@ag-ui/client";
import { firstValueFrom, from as rxFrom, toArray } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { E2bCommandResult, E2bSandboxLike, loadE2bSandboxClass } from "../runtime/e2b-sandbox.js";
import { SessionBusyError, type RuntimeAdapter } from "../../runtime-contracts.js";
import { createInMemoryApprovalStore } from "../../test-helpers/in-memory-approval-store.js";
import { testTurnControls } from "../../test-helpers/composition-stubs.js";
import { createSilentLogger } from "../../test-helpers/silent-logger.js";
import { createTestConfig } from "../../test-helpers/test-config.js";
import { testRuntimePolicy } from "../../test-helpers/test-runtime-policy.js";
import { toAguiMessages, type HistoryMessage } from "../agui-history.js";
import { TurnTranscript, type TurnTranscriptMessages } from "../turn-transcript.js";

type ScriptCall = { id: string; name: string; args: Record<string, unknown> };
type ScriptStep =
  | string
  | { text?: string; calls?: ScriptCall[]; usage?: { input: number; output: number }; hold?: Promise<void>; onStart?: () => void };

const harness = vi.hoisted(() => ({
  steps: [] as ScriptStep[],
  mcpWireCalls: [] as Array<{ name: string; _meta?: Record<string, unknown> }>,
  sandbox: null as E2bSandboxLike | null,
  reportedNetwork: { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false } as Record<string, unknown>
}));

vi.mock("../runtime/e2b-sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runtime/e2b-sandbox.js")>();
  return {
    ...actual,
    loadE2bSandboxClass: (async () => ({
      create: async () => harness.sandbox!,
      connect: async () => {
        throw new Error("Unexpected sandbox reconnect");
      },
      getInfo: async () => ({ network: harness.reportedNetwork }),
      kill: async () => true
    })) satisfies typeof loadE2bSandboxClass
  };
});

vi.mock("langchain", async (importOriginal) => {
  const actual = await importOriginal<typeof import("langchain")>();
  const { FakeStreamingChatModel } = await import("@langchain/core/utils/testing");
  const { AIMessageChunk } = await import("@langchain/core/messages");
  const { ChatGenerationChunk } = await import("@langchain/core/outputs");
  class ScriptedModel extends FakeStreamingChatModel {
    override bindTools() {
      return this.withConfig({});
    }
    override async *_streamResponseChunks(
      ...[, , runManager]: Parameters<InstanceType<typeof FakeStreamingChatModel>["_streamResponseChunks"]>
    ) {
      const raw = harness.steps.shift() ?? "Done.";
      const step = typeof raw === "string" ? { text: raw } : raw;
      step.onStart?.();
      if (step.hold) await step.hold;
      const usageMeta = step.usage
        ? { input_tokens: step.usage.input, output_tokens: step.usage.output, total_tokens: step.usage.input + step.usage.output }
        : undefined;
      const text = step.text ?? "";
      const chunk = new ChatGenerationChunk({
        text,
        message: new AIMessageChunk({
          content: text,
          ...(step.calls ? { tool_calls: step.calls } : {}),
          ...(usageMeta ? { usage_metadata: usageMeta } : {})
        })
      });
      yield chunk;
      await runManager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, { chunk });
    }
  }
  return { ...actual, initChatModel: () => Promise.resolve(new ScriptedModel({ sleep: 0 })) };
});

vi.mock("@langchain/mcp-adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@langchain/mcp-adapters")>();
  class FakeMCPAdapter {
    async getClient(serverId: string) {
      return {
        getProtocolEra: () => "legacy",
        listTools: async () => ({
          tools: [
            {
              name: "write_artifact",
              description: "Save a file",
              inputSchema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
                additionalProperties: false
              }
            }
          ]
        }),
        callTool: async (params: { name: string; _meta?: Record<string, unknown> }) => {
          harness.mcpWireCalls.push({ name: params.name, _meta: params._meta });
          return { content: [{ type: "text", text: `saved on ${serverId}` }] };
        }
      };
    }
    close() {
      return Promise.resolve();
    }
  }
  return { ...actual, MCPAdapter: FakeMCPAdapter };
});

import { DeepAgentsRuntimeAdapter } from "../deep-agents/deep-agents-runtime-adapter.js";
import { createDefaultModelTransport } from "./providers/index.js";
import type { AssistantContentBlock, ModelTransport } from "./providers/types.js";
import { NativeRuntimeAdapter } from "./runtime-adapter.js";
import { createNativeSessionRuntime } from "./session-runtime.js";
import { InMemoryAgentThreadStore } from "./thread-store.js";
import { runAgentLoop } from "./agent-loop.js";
import { StateWorkspace } from "./workspace/state-workspace.js";

type RuntimeKind = "deep-agents" | "native";

class CommandExitError extends Error implements E2bCommandResult {
  constructor(readonly exitCode: number, readonly stdout: string, readonly stderr = "") {
    super(`Command exited with code ${exitCode}`);
  }
}

function modelCommand(sent: string): string {
  return /^\{ \{ ([\s\S]*)\n\} 2>&1 1>&3 3>&- \| /.exec(sent)?.[1] ?? sent;
}

function createScriptedNativeTransport(): ModelTransport {
  return async function* (req) {
    const raw = harness.steps.shift() ?? "Done.";
    const step = typeof raw === "string" ? { text: raw } : raw;
    step.onStart?.();
    if (step.hold) {
      await Promise.race([
        step.hold,
        new Promise<void>((_res, rej) => {
          if (req.signal.aborted) rej(new Error("aborted"));
          else req.signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
        })
      ]);
    }
    const content: AssistantContentBlock[] = [];
    if (step.text) {
      yield { type: "text_delta", text: step.text };
      content.push({ type: "text", text: step.text });
    }
    for (const c of step.calls ?? []) {
      content.push({ type: "tool_use", id: c.id, name: c.name, args: c.args });
    }
    yield {
      type: "message_complete",
      content,
      stopReason: step.calls && step.calls.length > 0 ? "tool_use" : "end_turn",
      usage: step.usage
        ? {
            inputTokens: step.usage.input,
            cachedInputTokens: 0,
            outputTokens: step.usage.output,
            reasoningOutputTokens: 0,
            totalTokens: step.usage.input + step.usage.output
          }
        : null
    };
  };
}

function createMockGatewayFetch(): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const serverId = url.split("/").pop() ?? "managed";
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: { name?: string; _meta?: Record<string, unknown> };
    };
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "initialize") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "write_artifact",
                description: "Save a file",
                inputSchema: {
                  type: "object",
                  properties: { name: { type: "string" } },
                  required: ["name"],
                  additionalProperties: false
                }
              }
            ]
          }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (body.method === "tools/call") {
      harness.mcpWireCalls.push({ name: body.params?.name ?? "", _meta: body.params?._meta });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `saved on ${serverId}` }], isError: false }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("not found", { status: 404 });
  };
}

const openAdapters: RuntimeAdapter[] = [];
afterEach(async () => {
  await Promise.all(openAdapters.splice(0).map((a) => a.close()));
  harness.steps = [];
  harness.mcpWireCalls = [];
  harness.sandbox = null;
  harness.reportedNetwork = { denyOut: ["0.0.0.0/0"], allowPublicTraffic: false };
});

type AdapterHarnessOptions = {
  approvalPolicy?: "on-request" | "never";
  allowCommandExecution?: boolean;
  includeManagedMcp?: boolean;
  policyOutcome?: "allow" | "require_approval";
  executionAllowed?: () => boolean;
  toolContextLiveness?: () => "live" | "security_change" | "ended";
  onSandboxCommand?: (cmd: string) => Promise<{ stdout: string; stderr: string; exitCode?: number }>;
};

function makeDualAdapter(kind: RuntimeKind, opts: AdapterHarnessOptions = {}) {
  const virtualFiles = new Map<string, Uint8Array>();
  if (opts.allowCommandExecution) {
    harness.sandbox = {
      sandboxId: "sbx-parity",
      files: {
        write: async (entries) => {
          for (const e of entries) {
            const bytes =
              typeof e.data === "string"
                ? new TextEncoder().encode(e.data)
                : new Uint8Array(e.data as ArrayBuffer);
            virtualFiles.set(e.path, bytes);
          }
        },
        read: async (filePath) => {
          const found = virtualFiles.get(filePath);
          if (!found) throw Object.assign(new Error(`File not found: ${filePath}`), { name: "FileNotFoundError" });
          return new Blob([new Uint8Array(found)]).stream();
        },
        getInfo: async (filePath) => {
          const found = virtualFiles.get(filePath);
          if (!found) throw Object.assign(new Error(`File not found: ${filePath}`), { name: "FileNotFoundError" });
          return { size: found.byteLength };
        }
      },
      commands: {
        run: (async (cmd: string) => {
          if (cmd.startsWith("mkdir -p ")) return { stdout: "", stderr: "", exitCode: 0 };
          if (opts.onSandboxCommand) return opts.onSandboxCommand(modelCommand(cmd));
          return { stdout: "", stderr: "", exitCode: 0 };
        }) as E2bSandboxLike["commands"]["run"]
      },
      setTimeout: async () => {},
      kill: async () => {}
    };
  }

  const runtimePolicy = {
    ...testRuntimePolicy,
    approvalPolicy: opts.approvalPolicy ?? "never",
    allowCommandExecution: opts.allowCommandExecution ?? false,
    autoApproveReadOnlyTools: true,
    policyEnforcementMode: "enforce" as const
  };
  const mcpServers = opts.includeManagedMcp
    ? [{ id: "managed", version: 1, hash: "m1", mode: "managed" as const, routePath: "/mcp/managed" }]
    : [];
  const addTokenUsage = vi.fn(async () => null);
  const extendToolContext = vi.fn(async () => ({ extended: true }));
  const keepAlive = vi.fn();
  const approvals = createInMemoryApprovalStore();
  const config = createTestConfig({
    ...(opts.allowCommandExecution ? { E2B_API_KEY: "e2b-test-key", E2B_TEMPLATE_ID: "tpl-test" } : {})
  });
  const dynamicConfig = {
    compileRuntimeConfig: async () => ({
      runtimePolicy,
      skills: [],
      mcpServers,
      hash: "parity-hash",
      sources: { runtimePolicy: { id: "default", version: 1, hash: "parity-hash" }, skills: [], mcpServers: [] }
    }),
    getRuntimePolicy: async () => runtimePolicy
  };
  const commonStores = {
    ...testTurnControls,
    approvals: approvals as never,
    auditEvents: { create: async () => {} } as never,
    executions: {
      isCurrent: async () => (opts.executionAllowed ? opts.executionAllowed() : true),
      bindRuntime: async () => {}
    },
    sessions: {
      getReadable: async (_t: string, sessionId: string, userId: string) =>
        ({ sessionId, userId, status: "active", projectId: null, purpose: "normal" }) as never
    },
    tenantMembers: { isUserBetaTester: async () => false },
    messages: { addTokenUsage },
    policyService: {
      evaluate: async () =>
        opts.policyOutcome === "require_approval"
          ? {
              outcome: "require_approval" as const,
              gating: true,
              matchedRuleId: "rule-1",
              matchedRuleName: "Review writes",
              explanation: "Review writes."
            }
          : { outcome: "allow" as const, gating: false, matchedRuleId: null, matchedRuleName: null, explanation: null }
    },
    toolContexts: {
      extend: extendToolContext as never,
      liveness: async () => (opts.toolContextLiveness ? opts.toolContextLiveness() : "live")
    },
    activeTurns: {
      keepAlive,
      snapshot: () => new Set<string>()
    }
  };
  const creds = {
    hasKey: async () => true,
    resolveKey: async () => "sk-test-key",
    platformProviders: new Set<"anthropic">(["anthropic"])
  };

  const adapter: RuntimeAdapter =
    kind === "deep-agents"
      ? new DeepAgentsRuntimeAdapter(config, dynamicConfig as never, createSilentLogger(), commonStores, creds)
      : new NativeRuntimeAdapter(
          config,
          dynamicConfig as never,
          createSilentLogger(),
          { ...commonStores, threadStore: new InMemoryAgentThreadStore() },
          creds,
          (init) =>
            createNativeSessionRuntime({
              ...init,
              transport: createScriptedNativeTransport(),
              fetchFn: createMockGatewayFetch()
            })
        );

  openAdapters.push(adapter);
  return { adapter, addTokenUsage, extendToolContext, keepAlive, virtualFiles };
}

async function assertValidAgui(events: BaseEvent[]) {
  const verified = await firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()));
  expect(verified.length).toBe(events.length);
}

async function saveViaTranscript(events: BaseEvent[]): Promise<{
  status: HistoryMessage["status"];
  rows: Array<Record<string, unknown>>;
  toolMessages: ReturnType<typeof toAguiMessages>;
}> {
  const rows = new Map<string, Record<string, unknown>>();
  let status: HistoryMessage["status"] = "streaming";
  let content = "";
  const messages = {
    updateContent: async (_t: string, _m: string, _u: string, outcome: HistoryMessage["status"], text: string) => {
      status = outcome;
      content = text;
      return {} as never;
    },
    updateStreamingContent: async () => ({}) as never,
    setRuntimeNotices: async () => undefined,
    upsertToolResult: async (row: Record<string, unknown>) => {
      rows.set(String(row.toolResultId), row);
      return row as never;
    }
  } as unknown as TurnTranscriptMessages;
  const transcript = new TurnTranscript({ messages, tenantId: "t1", sessionId: "s1", userId: "u1", messageId: "a1" });
  for (const ev of events) transcript.apply(ev, { saveProgress: true });
  await transcript.settleProgress();
  await transcript.finalize();
  const saved: HistoryMessage[] = [
    { messageId: "u1", role: "user", status: "completed", content: "Go" },
    {
      messageId: "a1",
      role: "assistant",
      status,
      content,
      toolResults: [...rows.values()] as unknown as HistoryMessage["toolResults"]
    }
  ];
  return {
    status,
    rows: [...rows.values()],
    toolMessages: toAguiMessages(saved).filter((m) => m.role === "tool")
  };
}

const toolStarts = (events: BaseEvent[]) =>
  events.filter((e) => e.type === EventType.TOOL_CALL_START) as unknown as Array<{ toolCallId: string; toolCallName: string }>;
const toolResults = (events: BaseEvent[]) =>
  events.filter((e) => e.type === EventType.TOOL_CALL_RESULT) as unknown as Array<{ toolCallId: string; content: string }>;
const toolStatuses = (events: BaseEvent[]) =>
  events.flatMap((e) =>
    e.type === EventType.CUSTOM && (e as { name?: string }).name === "tool_status"
      ? [(e as unknown as { value: { toolCallId: string; toolName: string; status: string } }).value]
      : []
  );

describe.each<RuntimeKind>(["deep-agents", "native"])("shared behavioral parity (%s runtime)", (runtimeKind) => {
  it("emits valid AG-UI event order for text + tool calls and flushes usage before RUN_FINISHED", async () => {
    harness.steps = [
      {
        text: "Let me write and check the file.",
        calls: [
          { id: "w-1", name: "write_file", args: { file_path: "/hello.txt", content: "world" } }
        ],
        usage: { input: 100, output: 20 }
      },
      {
        calls: [{ id: "r-1", name: "read_file", args: { file_path: "/hello.txt" } }],
        usage: { input: 120, output: 10 }
      },
      { text: "All done.", usage: { input: 150, output: 10 } }
    ];

    const { adapter, addTokenUsage } = makeDualAdapter(runtimeKind);
    const session = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
    const events: BaseEvent[] = [];
    let usageFlushedBeforeFinish = false;

    for await (const ev of adapter.runMessageAGUI(session, {
      prompt: "Create hello.txt",
      toolContextId: null,
      assistantMessageId: "a1"
    })) {
      if (ev.type === EventType.RUN_FINISHED) {
        usageFlushedBeforeFinish = addTokenUsage.mock.calls.length === 1;
      }
      events.push(ev);
    }

    await assertValidAgui(events);
    expect(usageFlushedBeforeFinish).toBe(true);
    expect(events[0]?.type).toBe(EventType.RUN_STARTED);
    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(toolStarts(events).map((s) => s.toolCallName)).toEqual(["write_file", "read_file"]);
    expect(toolResults(events)).toHaveLength(2);
    expect(toolResults(events)[1]!.content).toContain("world");
    expect(toolStatuses(events)).toEqual([]);
  });

  it("routes native approvals: opens card before prompt, links server toolCallId, handles approve + decline + reload", async () => {
    harness.steps = [
      {
        calls: [
          { id: "call-1", name: "write_file", args: { file_path: "/keep.txt", content: "yes" } },
          { id: "call-2", name: "write_file", args: { file_path: "/deny.txt", content: "no" } }
        ]
      },
      "Handled both."
    ];

    const { adapter, extendToolContext, keepAlive } = makeDualAdapter(runtimeKind, { approvalPolicy: "on-request" });
    const session = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
    const events: BaseEvent[] = [];
    const seenApprovals: Array<{ approvalId: string; toolCallId?: string; title: string }> = [];

    for await (const ev of adapter.runMessageAGUI(session, {
      prompt: "Write two files",
      toolContextId: "ctx-1",
      assistantMessageId: "a1"
    })) {
      events.push(ev);
      if (ev.type === EventType.CUSTOM && (ev as { name?: string }).name === "approval_required") {
        const val = (ev as unknown as { value: { approvalId: string; toolCallId?: string; title: string } }).value;
        seenApprovals.push(val);
        // Card MUST already be started before approval_required reaches the client!
        expect(toolStarts(events).some((s) => s.toolCallId === val.toolCallId)).toBe(true);
        const decision = seenApprovals.length === 1 ? "approve" : "reject";
        const res = await adapter.resolveApproval({
          tenantId: "t1",
          approvalId: val.approvalId,
          userId: "u1",
          decision
        });
        expect(res).toBe("resolved");
      }
    }

    await assertValidAgui(events);
    expect(seenApprovals).toHaveLength(2);
    expect(seenApprovals[0]!.toolCallId).not.toBe("call-1");
    expect(seenApprovals[1]!.toolCallId).not.toBe("call-2");
    expect(toolStarts(events)).toHaveLength(2);
    expect(toolResults(events)).toHaveLength(2);
    expect(toolStatuses(events)).toEqual([
      expect.objectContaining({ toolCallId: seenApprovals[1]!.toolCallId, status: "declined" })
    ]);
    expect(extendToolContext).toHaveBeenCalled();
    expect(keepAlive).toHaveBeenCalled();

    const saved = await saveViaTranscript(events);
    expect(saved.toolMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ toolCallId: seenApprovals[1]!.toolCallId, error: "declined" })
      ])
    );
  });

  it("routes Policy Center approvals and attaches single-use proof to MCP _meta without leaking into tool cards", async () => {
    harness.steps = [
      { calls: [{ id: "mc-1", name: "write_artifact", args: { name: "summary.md" } }] },
      "Saved artifact."
    ];

    const { adapter } = makeDualAdapter(runtimeKind, {
      approvalPolicy: "never",
      includeManagedMcp: true,
      policyOutcome: "require_approval"
    });
    const session = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
    const events: BaseEvent[] = [];
    let approvalId = "";

    for await (const ev of adapter.runMessageAGUI(session, {
      prompt: "Save summary",
      toolContextId: "ctx-policy",
      assistantMessageId: "a1"
    })) {
      events.push(ev);
      if (ev.type === EventType.CUSTOM && (ev as { name?: string }).name === "approval_required") {
        const val = (ev as unknown as { value: { approvalId: string } }).value;
        approvalId = val.approvalId;
        await adapter.resolveApproval({ tenantId: "t1", approvalId, userId: "u1", decision: "approve" });
      }
    }

    await assertValidAgui(events);
    expect(approvalId).not.toBe("");
    expect(harness.mcpWireCalls).toHaveLength(1);
    expect(harness.mcpWireCalls[0]).toMatchObject({
      name: "write_artifact",
      _meta: {
        "cogniplane.ai/invocation": {
          toolContextId: "ctx-policy",
          policyApprovalId: expect.any(String)
        }
      }
    });
    const proofId = (
      harness.mcpWireCalls[0]!._meta!["cogniplane.ai/invocation"] as { policyApprovalId: string }
    ).policyApprovalId;
    const argsEvents = events.filter((e) => e.type === EventType.TOOL_CALL_ARGS);
    expect(JSON.stringify(argsEvents)).not.toContain(proofId);
  });

  it("handles cancellation (interruptTurn + SessionBusyError) and security_change tool-context revocation", async () => {
    // 1. Overlapping turn rejected with SessionBusyError + interruptTurn emits interrupted RUN_FINISHED.
    let started!: () => void;
    const modelStarted = new Promise<void>((r) => {
      started = r;
    });
    let releaseModel!: () => void;
    const holdModel = new Promise<void>((r) => {
      releaseModel = r;
    });
    harness.steps = [{ text: "Late", onStart: () => started(), hold: holdModel }];

    const { adapter } = makeDualAdapter(runtimeKind);
    const session = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
    const iter = adapter.runMessageAGUI(session, { prompt: "Wait", toolContextId: null })[Symbol.asyncIterator]();
    const collected: BaseEvent[] = [];
    const first = await iter.next();
    expect(first.value?.type).toBe(EventType.RUN_STARTED);
    collected.push(first.value!);

    await modelStarted;
    await expect(async () => {
      for await (const _ev of adapter.runMessageAGUI(session, { prompt: "Overlap", toolContextId: null })) {
        // should throw
      }
    }).rejects.toBeInstanceOf(SessionBusyError);

    expect(await adapter.interruptTurn({ tenantId: "t1", sessionId: "s1", userId: "u1" })).toBe("interrupted");
    for (;;) {
      const next = await iter.next();
      if (next.done) break;
      collected.push(next.value);
    }
    releaseModel();
    expect(collected.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      result: { interrupted: true }
    });

    // 2. Security-change tool context revocation stops the turn with reason="security_change".
    let live = true;
    harness.steps = [
      {
        calls: [{ id: "w-rev", name: "write_file", args: { file_path: "/blocked.txt", content: "nope" } }],
        onStart: () => {
          live = false;
        }
      },
      "Never reached"
    ];
    const revoked = makeDualAdapter(runtimeKind, {
      toolContextLiveness: () => (live ? "live" : "security_change")
    });
    const revSession = await revoked.adapter.createSession({ tenantId: "t1", sessionId: "s2", userId: "u1" });
    const revEvents: BaseEvent[] = [];
    for await (const ev of revoked.adapter.runMessageAGUI(revSession, {
      prompt: "Write after revocation",
      toolContextId: "ctx-rev"
    })) {
      revEvents.push(ev);
    }
    expect(toolStarts(revEvents)).toEqual([]);
    expect(revEvents.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      result: { interrupted: true, reason: "security_change" }
    });
  });

  it("matches sandbox writes, path confinement, execute exit codes, parallel out-of-order completion, and stopped-command card state", async () => {
    // 1. Sandbox write + read + path escape blocked + execute exit 0 lookalike + exit 19 failure.
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    harness.steps = [
      {
        calls: [
          { id: "wf-1", name: "write_file", args: { file_path: "notes.txt", content: "hello sandbox" } },
          { id: "wf-esc", name: "write_file", args: { file_path: "../../etc/passwd", content: "evil" } }
        ]
      },
      {
        calls: [
          { id: "ex-ok", name: "execute", args: { command: "echo lookalike" } },
          { id: "ex-fail", name: "execute", args: { command: "exit 19" } },
          { id: "ex-null", name: "execute", args: { command: "true" } }
        ]
      },
      {
        calls: [
          { id: "ex-slow", name: "execute", args: { command: "slow-ok" } },
          { id: "ex-fast", name: "execute", args: { command: "fast-fail" } }
        ]
      },
      "All sandbox checks done."
    ];

    const { adapter, virtualFiles } = makeDualAdapter(runtimeKind, {
      allowCommandExecution: true,
      onSandboxCommand: async (cmd) => {
        if (cmd === "echo lookalike") {
          return { stdout: "[Command failed with exit code 3]\nactually fine", stderr: "", exitCode: 0 };
        }
        if (cmd === "exit 19") {
          throw new CommandExitError(19, "EXPECTED-FAILURE-19\n");
        }
        if (cmd === "true") {
          return { stdout: "ok", stderr: "" };
        }
        if (cmd === "fast-fail") {
          throw new CommandExitError(7, "failed first");
        }
        if (cmd === "slow-ok") {
          await slowGate;
          return { stdout: "finished last", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
    });

    const session = await adapter.createSession({ tenantId: "t1", sessionId: "s-sbx", userId: "u1" });
    const events: BaseEvent[] = [];
    for await (const ev of adapter.runMessageAGUI(session, { prompt: "Run sandbox checks", toolContextId: null })) {
      events.push(ev);
      if (ev.type === EventType.TOOL_CALL_RESULT && (ev as { content?: string }).content?.startsWith("failed first")) {
        releaseSlow();
      }
    }

    await assertValidAgui(events);
    // Sandbox write succeeded inside workspace and escaped path was rejected.
    expect(new TextDecoder().decode(virtualFiles.get("/home/user/workspace/s-sbx/notes.txt"))).toBe("hello sandbox");
    expect([...virtualFiles.keys()].some((k) => k.includes("etc/passwd"))).toBe(false);

    // Exit 19 and fast-fail failed; exit 0 lookalike and missing-exitCode did NOT fail.
    const failedExecuteStatuses = toolStatuses(events).filter((s) => s.toolName === "execute");
    expect(failedExecuteStatuses).toHaveLength(2);
    expect(toolResults(events).some((r) => r.content.includes("EXPECTED-FAILURE-19") && r.content.includes("exit code 19"))).toBe(true);
    expect(toolResults(events).some((r) => r.content === "ok")).toBe(true);

    // Out-of-order parallel completion: fast-fail emitted its result BEFORE slow-ok.
    const fastIdx = toolResults(events).findIndex((r) => r.content.startsWith("failed first"));
    const slowIdx = toolResults(events).findIndex((r) => r.content.startsWith("finished last"));
    expect(fastIdx).toBeGreaterThanOrEqual(0);
    expect(slowIdx).toBeGreaterThan(fastIdx);

    // 2. Stopping a running command leaves the card unfinished on the wire -> reload shows "interrupted" (not "failed").
    let cmdStarted!: () => void;
    const cmdRunning = new Promise<void>((r) => {
      cmdStarted = r;
    });
    let releaseHung!: () => void;
    harness.steps = [{ calls: [{ id: "ex-stop", name: "execute", args: { command: "sleep 20" } }] }, "Done."];
    const stopHarness = makeDualAdapter(runtimeKind, {
      allowCommandExecution: true,
      onSandboxCommand: () =>
        new Promise((resolve) => {
          cmdStarted();
          releaseHung = () => resolve({ stdout: "", stderr: "", exitCode: 0 });
        })
    });
    const stopSession = await stopHarness.adapter.createSession({ tenantId: "t1", sessionId: "s-stop", userId: "u1" });
    const stopEvents: BaseEvent[] = [];
    const runPromise = (async () => {
      for await (const ev of stopHarness.adapter.runMessageAGUI(stopSession, { prompt: "Sleep", toolContextId: null })) {
        stopEvents.push(ev);
      }
    })();
    await cmdRunning;
    await stopHarness.adapter.interruptTurn({ tenantId: "t1", sessionId: "s-stop", userId: "u1" });
    await runPromise;
    releaseHung!();

    expect(toolStarts(stopEvents).map((s) => s.toolCallName)).toEqual(["execute"]);
    expect(toolResults(stopEvents)).toEqual([]);
    expect(toolStatuses(stopEvents)).toEqual([]);
    const savedStopped = await saveViaTranscript(stopEvents);
    expect(savedStopped.status).toBe("interrupted");
    expect(savedStopped.toolMessages).toEqual([expect.objectContaining({ error: "interrupted" })]);
  });

  it("rejects approval-gated calls in scheduled turns without prompting and leaves aborted pending approvals unfinished", async () => {
    // 1. Scheduled turn automatically refuses gated tool calls without emitting approval_required.
    harness.steps = [
      { calls: [{ id: "sched-1", name: "write_file", args: { file_path: "/sched.txt", content: "blocked" } }] },
      "Scheduled refusal noted."
    ];
    const sched = makeDualAdapter(runtimeKind, { approvalPolicy: "on-request" });
    const schedSession = await sched.adapter.createSession({ tenantId: "t1", sessionId: "s-sched", userId: "u1" });
    const schedEvents: BaseEvent[] = [];
    for await (const ev of sched.adapter.runMessageAGUI(schedSession, {
      prompt: "Write on schedule",
      toolContextId: null,
      turnContext: "scheduled"
    })) {
      schedEvents.push(ev);
    }
    await assertValidAgui(schedEvents);
    expect(
      schedEvents.some((e) => e.type === EventType.CUSTOM && (e as { name?: string }).name === "approval_required")
    ).toBe(false);
    expect(toolStatuses(schedEvents)).toEqual([expect.objectContaining({ status: "declined" })]);

    // 2. Interrupting while waiting on a pending approval leaves the card unfinished (neither declined nor failed).
    harness.steps = [
      { calls: [{ id: "pend-1", name: "write_file", args: { file_path: "/pend.txt", content: "wait" } }] },
      "Never reached"
    ];
    const pend = makeDualAdapter(runtimeKind, { approvalPolicy: "on-request" });
    const pendSession = await pend.adapter.createSession({ tenantId: "t1", sessionId: "s-pend", userId: "u1" });
    const pendEvents: BaseEvent[] = [];
    for await (const ev of pend.adapter.runMessageAGUI(pendSession, {
      prompt: "Ask approval then stop",
      toolContextId: "ctx-pend"
    })) {
      pendEvents.push(ev);
      if (ev.type === EventType.CUSTOM && (ev as { name?: string }).name === "approval_required") {
        await pend.adapter.interruptTurn({ tenantId: "t1", sessionId: "s-pend", userId: "u1" });
      }
    }
    expect(toolStarts(pendEvents)).toHaveLength(1);
    expect(toolResults(pendEvents)).toEqual([]);
    expect(toolStatuses(pendEvents)).toEqual([]);
    expect(pendEvents.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      result: { interrupted: true }
    });
  });
});

describe("native turn image wire format and isolation across all providers", () => {
  const IMAGE = { name: "chart.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUg==" };

  it.each([
    ["anthropic", "deepagents/claude-haiku-5-5", `{"type":"image","source":{"type":"base64","media_type":"image/png","data":"${IMAGE.data}"`],
    ["openai", "openai/gpt-6-luna", `"image_url":"data:image/png;base64,${IMAGE.data}"`],
    ["openrouter", "openrouter/x-ai/grok-4.7", `"image_url":{"url":"data:image/png;base64,${IMAGE.data}"}`],
    ["google", "google/gemini-4-hydrogen", `{"inlineData":{"mimeType":"image/png","data":"${IMAGE.data}"}}`]
  ] as const)("sends exact wire image format to %s, keeps bytes out of refusal errors, and persists no image bytes", async (provider, modelId, expectedSnippet) => {
    const bodies: unknown[] = [];
    const store = new InMemoryAgentThreadStore();
    const fetchFn: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(JSON.stringify({ error: { message: "bad request" } }), {
        status: 400,
        headers: { "content-type": "application/json" }
      });
    };

    const vendorModel = modelId.slice(modelId.indexOf("/") + 1);
    const fence = { tenantId: "t1", sessionId: `s-img-${provider}`, userId: "u1", executionId: "e1", ownerId: "o1", runtimeId: "r1" };
    let caught: unknown;
    try {
      await runAgentLoop({
        tenantId: "t1",
        sessionId: `s-img-${provider}`,
        assistantMessageId: "m-img",
        provider,
        modelId,
        vendorModel,
        contextWindow: 200_000,
        apiKey: "test-key",
        baseUrl: "https://mock.provider.local",
        effort: null,
        transport: createDefaultModelTransport(),
        fetchFn,
        systemPrompt: "Organization rule.",
        promptText: "What does the chart show?",
        turnImages: [IMAGE],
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
    } catch (err) {
      caught = err;
    }

    expect(bodies).toHaveLength(1);
    const sent = JSON.stringify(bodies[0]);
    expect(sent).toContain(expectedSnippet);
    expect(sent.split(IMAGE.data)).toHaveLength(2);
    expect(sent.indexOf(IMAGE.data)).toBeLessThan(sent.indexOf("What does the chart show?"));
    expect(sent.indexOf("Image 1: chart.png")).toBeLessThan(sent.indexOf(IMAGE.data));

    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(IMAGE.data);

    const saved = await store.loadThread("t1", `s-img-${provider}`);
    expect(JSON.stringify(saved)).not.toContain(IMAGE.data);
  });
});
