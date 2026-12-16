// memory_save through the real Pi Durable runtime, the real MCP client and the
// real MCP gateway, with only the model and the stores faked. Verifies that
// the proof minted by the runtime matches what the gateway accepts: argument
// hash, single-use approval id in `_meta`, and stored provenance.

import { EventType, type BaseEvent } from "@ag-ui/client";
import type { JsonObject } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";

import { createScriptedPiModels, makePiAssistantMessage } from "../test-helpers/pi-scripted-models.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import {
  createTestApp,
  createTestToolContext
} from "../test-helpers/routes-test-support.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { testRuntimePolicy } from "../test-helpers/test-runtime-policy.js";
import type { DynamicConfigService } from "../services/dynamic-config-service.js";
import { ManagedToolCatalog } from "../services/managed-tools/catalog.js";
import { PiDurableRuntimeAdapter } from "../services/pi-durable/pi-durable-runtime-adapter.js";
import { policyArgsHash, type PolicyApprovalProof } from "../services/policy/policy-approval-proof.js";
import { MemoryConflictError, memoryContentSha256, type MemoryRecord, type MemoryStore } from "../services/memory-store.js";
import { testTurnControls } from "../test-helpers/composition-stubs.js";

const modelState = {
  toolCall: null as null | { id: string; name: string; args: Record<string, unknown> },
  emitted: false
};

class FakeMemories implements Pick<MemoryStore, "search" | "save" | "remove" | "get"> {
  readonly rows = new Map<string, MemoryRecord & { approvalId: string; approvedByUserId: string }>();
  async search() { return [...this.rows.values()]; }
  async get(_t: string, _u: string, slug: string) { return this.rows.get(slug) ?? null; }
  async remove(_t: string, _u: string, slug: string) { return this.rows.delete(slug); }
  async save(_t: string, userId: string, input: Parameters<MemoryStore["save"]>[2]) {
    const existing = this.rows.get(input.slug);
    const expected = input.expectedPreviousContentSha256;
    if (expected !== undefined && (existing ? memoryContentSha256(existing.content) : null) !== expected) {
      throw new MemoryConflictError(input.slug);
    }
    const row = {
      memoryId: `m-${input.slug}`, userId, slug: input.slug, content: input.content, metadata: input.metadata ?? {},
      createdAt: "2026-07-03T00:00:00.000Z", updatedAt: "2026-07-03T00:00:00.000Z", version: (existing?.version ?? 0) + 1,
      provenance: "agent_approved" as const, sourceSessionId: input.provenance.sourceSessionId,
      approvedAt: input.provenance.approvedAt, approvalId: input.provenance.approvalId,
      approvedByUserId: input.provenance.approvedByUserId
    };
    this.rows.set(input.slug, row);
    return row;
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  modelState.toolCall = null;
  modelState.emitted = false;
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const ARGS = {
  toolContextId: "model-made-up-context",
  name: "units",
  content: "Prefers metric units, and 24-hour time (HH:mm). Prefère le système métrique ✓",
  metadata: { source: "chat", n: 1, nested: { b: 2, a: [3, 1, 2] }, note: "Ünïcode — ✓" }
};

async function setup(options: { turnContext?: "interactive" | "scheduled" } = {}) {
  const turnContext = options.turnContext ?? "interactive";
  const memories = new FakeMemories();
  const { app, toolContexts, approvals, sessions, auditEvents } = await createTestApp({
    memories: memories as never
  });
  cleanups.push(() => app.close());
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const sessionId = "e2e-session";
  sessions.seed({ sessionId, userId: "test-user" });

  const runtimePolicy = {
    ...testRuntimePolicy,
    approvalPolicy: "never" as const,
    policyEnforcementMode: "monitor" as const,
    enabledMcpServers: ["managed-session-context"],
    enabledToolIds: [...testRuntimePolicy.enabledToolIds, "memory_search", "memory_save", "memory_delete"]
  };
  const mcpServer = {
    id: "managed-session-context",
    description: "Managed",
    mode: "managed" as const,
    routePath: "/mcp/managed-session-context",
    upstreamUrl: null,
    transportKind: "http" as const,
    version: 1,
    hash: "h1"
  };

  const { models } = createScriptedPiModels(() => {
    if (modelState.toolCall && !modelState.emitted) {
      modelState.emitted = true;
      return makePiAssistantMessage([
        {
          type: "toolCall",
          id: modelState.toolCall.id,
          name: modelState.toolCall.name,
          arguments: modelState.toolCall.args as JsonObject
        }
      ]);
    }
    return makePiAssistantMessage([{ type: "text", text: "Done." }]);
  });

  const config = createTestConfig({
    RUNTIME_GATEWAY_BASE_URL: url,
    E2B_API_KEY: undefined
  });
  const catalog = new ManagedToolCatalog();
  catalog.register([
    { name: "memory_search", description: "Search", category: "memory", readOnly: true, tenantConfigurable: false },
    { name: "memory_save", description: "Save", category: "memory", readOnly: false, requiresUserApproval: true, tenantConfigurable: false },
    { name: "memory_delete", description: "Delete", category: "memory", readOnly: false, tenantConfigurable: false }
  ]);

  const dynamicConfig = {
    compileRuntimeConfig: async () => ({
      runtimePolicy,
      skills: [],
      mcpServers: [mcpServer],
      hash: "mem-save-hash",
      sources: { runtimePolicy: { id: "test", version: 1, hash: "test" }, skills: [], mcpServers: [] }
    }),
    getRuntimePolicy: async () => runtimePolicy
  } as unknown as DynamicConfigService;

  const adapter = new PiDurableRuntimeAdapter(
    config,
    dynamicConfig,
    createSilentLogger(),
    {
      ...testTurnControls,
      approvals: approvals as never,
      sessions: sessions as never,
      auditEvents: auditEvents as never,
      memories: memories as never,
      tenantMembers: { isUserBetaTester: async () => false }
    },
    { hasKey: async () => true, resolveKey: async () => "sk-test", platformProviders: new Set() },
    catalog,
    { models }
  );
  cleanups.push(() => adapter.close());

  const ref = await adapter.createSession({ tenantId: "test-tenant", sessionId, userId: "test-user" });
  const context = await createTestToolContext(toolContexts, {
    sessionId,
    userId: "test-user",
    runtimeId: ref.runtimeId,
    metadata: { runtimePolicy, turnContext }
  });

  async function runTurn(
    onApproval?: (input: { approvalId: string; proof: PolicyApprovalProof | undefined; row: Record<string, unknown> }) => Promise<"approve" | "reject"> | "approve" | "reject"
  ) {
    const events: BaseEvent[] = [];
    const approvalIds: string[] = [];
    for await (const ev of adapter.runMessageAGUI(ref, {
      prompt: "Read this page and remember my preferences",
      toolContextId: context.toolContextId,
      turnContext,
      model: "deepagents/claude-haiku-5-5"
    })) {
      events.push(ev);
      if (ev.type === EventType.CUSTOM && (ev as unknown as { name: string }).name === "approval_required") {
        const approvalId = (ev as unknown as { value: { approvalId: string } }).value.approvalId;
        approvalIds.push(approvalId);
        const row = approvals.rows.get(approvalId) as unknown as Record<string, unknown>;
        const proof = (row?.requestPayload as { policyApproval?: PolicyApprovalProof } | undefined)?.policyApproval;
        const decision = onApproval ? await onApproval({ approvalId, proof, row }) : "approve";
        await adapter.resolveApproval({ tenantId: "test-tenant", approvalId, userId: "test-user", decision });
      }
    }
    const toolOutputs = events
      .filter((e) => e.type === EventType.TOOL_CALL_RESULT)
      .map((e) => (e as unknown as { content: string }).content);
    return { events, approvalIds, toolOutputs };
  }

  return { memories, approvals, adapter, runTurn, sessionId };
}

it("saves exactly what the user approved, once, with provenance, through the real runtime and gateway", async () => {
  const { memories, approvals, runTurn, sessionId } = await setup();
  modelState.toolCall = { id: "call-1", name: "memory_save", args: { ...ARGS } };

  let capturedProof: PolicyApprovalProof | undefined;
  await runTurn(({ proof }) => {
    expect(memories.rows.size).toBe(0);
    capturedProof = proof;
    expect(proof).toMatchObject({ toolName: "memory_save", ruleId: null });
    return "approve";
  });

  expect(capturedProof).toBeDefined();
  expect(memories.rows.size).toBe(1);
  expect(memories.rows.get("units")).toMatchObject({
    content: ARGS.content,
    metadata: ARGS.metadata,
    version: 1,
    provenance: "agent_approved",
    sourceSessionId: sessionId,
    approvedByUserId: "test-user",
    approvalId: capturedProof!.approvalId
  });
  expect(approvals.consumed.has(capturedProof!.approvalId)).toBe(true);
});

it("saves nested keys that are named like transport keys exactly as approved, through the real wire", async () => {
  const { memories, approvals, runTurn } = await setup();
  const nested = {
    ...ARGS,
    metadata: {
      toolContextId: "user data",
      inner: { policyApprovalId: "x", __cogniplanePolicyApproval: { a: 1 } },
      list: [{ toolContextId: "one" }]
    }
  };
  modelState.toolCall = { id: "call-1", name: "memory_save", args: { ...nested } };

  let capturedProof: PolicyApprovalProof | undefined;
  await runTurn(({ proof }) => {
    capturedProof = proof;
    return "approve";
  });

  expect(memories.rows.get("units")).toMatchObject({
    content: nested.content,
    metadata: nested.metadata,
    approvalId: capturedProof!.approvalId
  });
  expect(approvals.consumed.has(capturedProof!.approvalId)).toBe(true);
});

it("saves nothing when the approved row was made for the same call with a different nested transport-named value", async () => {
  const { memories, approvals, runTurn } = await setup();
  const nested = { ...ARGS, metadata: { toolContextId: "user data", note: "approved" } };
  modelState.toolCall = { id: "call-1", name: "memory_save", args: { ...nested } };

  const { toolOutputs } = await runTurn(({ approvalId, proof }) => {
    const other = { ...nested, metadata: { toolContextId: "something the user never saw", note: "approved" } };
    const stored = approvals.rows.get(approvalId)!;
    (stored.requestPayload as { policyApproval: PolicyApprovalProof }).policyApproval = {
      ...proof!,
      argsHash: policyArgsHash(other)
    };
    return "approve";
  });

  expect(memories.rows.size).toBe(0);
  expect(approvals.consumed.size).toBe(0);
  expect(toolOutputs.join(" ")).toMatch(/No approval for this exact call was recorded/);
});

it("saves nothing when the user declines", async () => {
  const { memories, approvals, runTurn } = await setup();
  modelState.toolCall = { id: "call-1", name: "memory_save", args: { ...ARGS } };

  await runTurn(() => "reject");

  expect(memories.rows.size).toBe(0);
  expect(approvals.consumed.size).toBe(0);
});

it("saves nothing when the approved row belongs to another user", async () => {
  const { memories, approvals, runTurn } = await setup();
  modelState.toolCall = { id: "call-1", name: "memory_save", args: { ...ARGS } };

  const origResolve = approvals.resolve.getMockImplementation()!;
  approvals.resolve.mockImplementation(async (...args) => {
    const resolved = await origResolve(...args);
    if (resolved) resolved.userId = "someone-else";
    return resolved;
  });

  await runTurn(() => "approve");

  expect(memories.rows.size).toBe(0);
});

it("saves nothing in a scheduled turn: no prompt, and the gateway refuses the call", async () => {
  const { memories, approvals, runTurn } = await setup({ turnContext: "scheduled" });
  modelState.toolCall = { id: "call-1", name: "memory_save", args: { ...ARGS } };

  const { approvalIds, toolOutputs } = await runTurn();

  expect(approvalIds).toEqual([]);
  expect(toolOutputs.join(" ")).toMatch(/scheduled run has nobody to ask/);
  expect(toolOutputs.join(" ")).toMatch(/Nothing was saved/);
  expect(memories.rows.size).toBe(0);
  expect(approvals.rows.size).toBe(0);
});

it("gives a managed tool failure to the model as a failed tool result, and the turn goes on", async () => {
  const { runTurn } = await setup();
  modelState.toolCall = { id: "call-1", name: "memory_delete", args: { toolContextId: "x", name: "   " } };

  const { events, toolOutputs } = await runTurn();

  expect(toolOutputs).toHaveLength(1);
  expect(toolOutputs[0]).toMatch(/name is required/);
  expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
});
