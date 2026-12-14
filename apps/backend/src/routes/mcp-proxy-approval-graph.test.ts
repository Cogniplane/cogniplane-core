// A Policy Center approval for a proxy tool through the real Pi Durable
// runtime, the real MCP client, the real MCP gateway over HTTP and a fake
// upstream MCP server. Only the model and the stores are fakes.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { EventType, type BaseEvent } from "@ag-ui/client";
import type { JsonObject } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";

import type { PolicyRule } from "@cogniplane/shared-types";

import { createScriptedPiModels, makePiAssistantMessage } from "../test-helpers/pi-scripted-models.js";
import { createSilentLogger } from "../test-helpers/silent-logger.js";
import { createProxyMcpUpstream } from "../test-helpers/mcp-route-test-support.js";
import {
  createTestApp,
  createTestToolContext
} from "../test-helpers/routes-test-support.js";
import { createTestConfig } from "../test-helpers/test-config.js";
import { testRuntimePolicy } from "../test-helpers/test-runtime-policy.js";
import { testTurnControls } from "../test-helpers/composition-stubs.js";
import type { DynamicConfigService } from "../services/dynamic-config-service.js";
import { PiDurableRuntimeAdapter } from "../services/pi-durable/pi-durable-runtime-adapter.js";
import { MCP_INVOCATION_META_KEY } from "../services/mcp/invocation-metadata.js";
import type { PolicyApprovalProof } from "../services/policy/policy-approval-proof.js";
import { PolicyService } from "../services/policy/policy-service.js";
import type { PolicyDecisionStore } from "../services/policy/policy-decision-store.js";
import type { PolicyRuleStore } from "../services/policy/policy-rule-store.js";

type ToolCallSpec = { id: string; name: string; args: Record<string, unknown> };

const modelState = {
  toolCalls: [] as ToolCallSpec[],
  emitted: false
};

const SEARCH_TOOL = {
  name: "search_docs",
  description: "Search the documents.",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  annotations: { readOnlyHint: false }
};

const REVIEW_RULE = {
  ruleId: "pol_review_search", tenantId: "test-tenant", name: "Review searches", description: null, priority: 1,
  enabled: true, effect: "require_approval", conditions: { toolNames: ["search_docs"] }, reason: "Review this search.",
  createdBy: null, createdAt: "2026-10-15T00:00:00.000Z", updatedAt: "2026-10-15T00:00:00.000Z"
} as PolicyRule;

type GatewayRequest = { authorization?: string; body: { method?: string; params?: Record<string, unknown> } };

async function startRecordingForwarder(target: string) {
  const requests: GatewayRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => void (async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (request.method === "POST") {
        requests.push({ authorization: request.headers.authorization, body: JSON.parse(raw) as GatewayRequest["body"] });
      }
      const headers = Object.fromEntries(Object.entries(request.headers)
        .filter(([name]) => !["host", "connection", "content-length"].includes(name))
        .map(([name, value]) => [name, String(value)]));
      const forwarded = await fetch(`${target}${request.url}`, {
        method: request.method, headers, ...(request.method === "POST" ? { body: raw } : {})
      });
      const body = await forwarded.text();
      response.writeHead(forwarded.status, { "content-type": forwarded.headers.get("content-type") ?? "application/json" });
      response.end(body);
    })());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  modelState.toolCalls = [];
  modelState.emitted = false;
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function setup() {
  const { upstream, upstreamUrl, upstreamRequests } = await createProxyMcpUpstream({
    respond: (body) => body.method === "tools/list"
      ? { jsonrpc: "2.0", id: body.id ?? null, result: { tools: [SEARCH_TOOL] } }
      : { jsonrpc: "2.0", id: body.id ?? null, result: { content: [{ type: "text", text: "found" }], isError: false } }
  });
  cleanups.push(() => upstream.close());
  const policyService = new PolicyService({
    rules: { async list() { return [REVIEW_RULE]; } } as unknown as PolicyRuleStore,
    decisions: { async record() { return { decisionId: "pdc_1" }; }, async list() { return []; } } as unknown as PolicyDecisionStore,
    ruleCacheTtlMs: 0
  });
  const { app, toolContexts, approvals, sessions, auditEvents } = await createTestApp({
    proxyUpstreamUrl: `${upstreamUrl}/`,
    policyService
  });
  cleanups.push(() => app.close());
  const forwarder = await startRecordingForwarder(await app.listen({ host: "127.0.0.1", port: 0 }));
  cleanups.push(() => forwarder.close());
  const { url, requests: gatewayRequests } = forwarder;

  const sessionId = "proxy-e2e-session";
  sessions.seed({ sessionId, userId: "test-user" });
  const runtimePolicy = {
    ...testRuntimePolicy,
    approvalPolicy: "never" as const,
    policyEnforcementMode: "enforce" as const,
    enabledMcpServers: [...testRuntimePolicy.enabledMcpServers, "test-proxy"]
  };
  const proxyServer = {
    id: "test-proxy",
    description: "Proxy",
    mode: "proxy" as const,
    routePath: "/mcp/test-proxy",
    upstreamUrl: `${upstreamUrl}/`,
    transportKind: "http" as const,
    version: 1,
    hash: "h-proxy"
  };

  const { models } = createScriptedPiModels(() => {
    if (modelState.toolCalls.length > 0 && !modelState.emitted) {
      modelState.emitted = true;
      return makePiAssistantMessage(
        modelState.toolCalls.map((tc) => ({
          type: "toolCall" as const,
          id: tc.id,
          name: tc.name,
          arguments: tc.args as JsonObject
        }))
      );
    }
    return makePiAssistantMessage([{ type: "text", text: "Done." }]);
  });

  const config = createTestConfig({
    RUNTIME_GATEWAY_BASE_URL: url,
    E2B_API_KEY: undefined
  });
  const dynamicConfig = {
    compileRuntimeConfig: async () => ({
      runtimePolicy,
      skills: [],
      mcpServers: [proxyServer],
      hash: "proxy-hash",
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
      policyService,
      tenantMembers: { isUserBetaTester: async () => false }
    },
    { hasKey: async () => true, resolveKey: async () => "sk-test", platformProviders: new Set() },
    undefined,
    { models }
  );
  cleanups.push(() => adapter.close());

  const ref = await adapter.createSession({ tenantId: "test-tenant", sessionId, userId: "test-user" });
  const context = await createTestToolContext(toolContexts, {
    sessionId,
    userId: "test-user",
    runtimeId: ref.runtimeId,
    metadata: { runtimePolicy, turnContext: "interactive" }
  });

  async function runTurn(
    toolCalls: ToolCallSpec[],
    onApproval?: (input: { approvalId: string; proof: PolicyApprovalProof | undefined }) => void
  ) {
    modelState.toolCalls = toolCalls;
    modelState.emitted = false;
    const events: BaseEvent[] = [];
    const proofs: Array<{ args: Record<string, unknown>; proof: PolicyApprovalProof }> = [];
    for await (const ev of adapter.runMessageAGUI(ref, {
      prompt: "Search the documents",
      toolContextId: context.toolContextId,
      turnContext: "interactive",
      model: "deepagents/claude-haiku-5-5"
    })) {
      events.push(ev);
      if (ev.type === EventType.CUSTOM && (ev as unknown as { name: string }).name === "approval_required") {
        const approvalId = (ev as unknown as { value: { approvalId: string } }).value.approvalId;
        const row = approvals.rows.get(approvalId);
        const payload = row?.requestPayload as (Record<string, unknown> & { policyApproval?: PolicyApprovalProof }) | undefined;
        if (payload?.policyApproval) {
          proofs.push({ args: payload, proof: payload.policyApproval });
        }
        onApproval?.({ approvalId, proof: payload?.policyApproval });
        await adapter.resolveApproval({
          tenantId: "test-tenant",
          approvalId,
          userId: "test-user",
          decision: "approve"
        });
      }
    }
    return { events, proofs };
  }

  const gatewayCalls = () => gatewayRequests.filter((request) => request.body.method === "tools/call");
  const upstreamCalls = () => upstreamRequests.filter((request) => request.body.method === "tools/call");
  const initializations = () => gatewayRequests.filter((request) => request.body.method === "initialize");
  return { app, adapter, runTurn, approvals, context, sessionId, gatewayCalls, upstreamCalls, initializations };
}

it("forwards approved parallel calls with their own proofs, and the upstream gets only the arguments", async () => {
  const env = await setup();
  const calls = [
    { id: "call-1", name: "search_docs", args: { query: "roadmap" } },
    { id: "call-2", name: "search_docs", args: { query: "budget" } }
  ];

  const { proofs } = await env.runTurn(calls);

  expect(proofs).toHaveLength(2);
  const proofFor = (query: string) => proofs.find((p) => p.args.query === query)!.proof;
  expect(proofFor("roadmap").approvalId).not.toBe(proofFor("budget").approvalId);

  expect(env.gatewayCalls()).toHaveLength(2);
  for (const call of env.gatewayCalls()) {
    const query = (call.body.params!.arguments as { query: string }).query;
    expect(call.body.params).toEqual({
      name: "search_docs",
      arguments: { query },
      _meta: {
        [MCP_INVOCATION_META_KEY]: {
          toolContextId: env.context.toolContextId,
          policyApprovalId: proofFor(query).approvalId
        }
      }
    });
  }
  expect(env.approvals.consumed).toEqual(new Set([proofFor("roadmap").approvalId, proofFor("budget").approvalId]));

  expect(env.upstreamCalls().map((request) => request.body.params)).toEqual(
    expect.arrayContaining([
      { name: "search_docs", arguments: { query: "roadmap" } },
      { name: "search_docs", arguments: { query: "budget" } }
    ])
  );
  expect(env.upstreamCalls()).toHaveLength(2);
  for (const request of env.upstreamCalls()) {
    expect(request.rawBody).not.toContain(MCP_INVOCATION_META_KEY);
    expect(request.rawBody).not.toContain("polapr_");
    expect(request.rawBody).not.toContain(env.context.toolContextId);
  }
});

it("keeps one MCP connection for the session across turns", async () => {
  const env = await setup();

  await env.runTurn([{ id: "call-1", name: "search_docs", args: { query: "roadmap" } }]);
  await env.runTurn([{ id: "call-2", name: "search_docs", args: { query: "budget" } }]);

  expect(env.upstreamCalls()).toHaveLength(2);
  expect(env.initializations()).toHaveLength(1);
});

it("refuses a replay of the exact request that the runtime sent", async () => {
  const env = await setup();
  await env.runTurn([{ id: "call-1", name: "search_docs", args: { query: "roadmap" } }]);
  const [sent] = env.gatewayCalls();

  const replay = await env.app.inject({
    method: "POST",
    url: "/mcp/test-proxy",
    headers: { authorization: sent!.authorization! },
    payload: sent!.body
  });

  expect(replay.json().error).toMatchObject({ code: -32004, message: expect.stringMatching(/already used/i) });
  expect(env.upstreamCalls()).toHaveLength(1);
});

it("does not forward a call whose approval expired", async () => {
  const env = await setup();
  const { events } = await env.runTurn(
    [{ id: "call-1", name: "search_docs", args: { query: "roadmap" } }],
    ({ approvalId }) => {
      // Simulate the DB approval row expiring right before gateway verification.
      const row = env.approvals.rows.get(approvalId);
      if (row) {
        row.status = "expired";
        row.decision = null;
      }
    }
  );

  // Note: resolveApproval sees expired row or gateway refuses it — either way upstream never runs!
  expect(env.approvals.consumed.size).toBe(0);
  expect(env.upstreamCalls()).toEqual([]);
  expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
});
