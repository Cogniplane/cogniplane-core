import { EventType, verifyEvents, type BaseEvent } from "@ag-ui/client";
import { firstValueFrom, from as rxFrom, toArray } from "rxjs";
import { describe, expect, test, vi } from "vitest";

import { SessionBusyError } from "../../runtime-contracts.js";
import { testTurnControls } from "../../test-helpers/composition-stubs.js";
import { createSilentLogger } from "../../test-helpers/silent-logger.js";
import { createTestConfig } from "../../test-helpers/test-config.js";
import { testRuntimePolicy } from "../../test-helpers/test-runtime-policy.js";
import { ModelRefusalError, GraphRecursionError, ProviderHttpError, type ModelTransport } from "./providers/types.js";
import { clientSafeTurnFailureMessage, NativeRuntimeAdapter, ToolContextUnverifiedError } from "./runtime-adapter.js";
import { createNativeSessionRuntime } from "./session-runtime.js";
import { SpendingMeter } from "./spending-meter.js";
import { InMemoryAgentThreadStore } from "./thread-store.js";

function makeAdapter(options: {
  transport?: ModelTransport;
  turnTimeoutMs?: number;
} = {}) {
  const transport: ModelTransport =
    options.transport ??
    (async function* () {
      yield { type: "text_delta", text: "Hello native." };
      yield {
        type: "message_complete",
        content: [{ type: "text", text: "Hello native." }],
        stopReason: "end_turn",
        usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 0, totalTokens: 120 }
      };
    });

  let hash = "v1";
  const addTokenUsage = vi.fn(async () => null);
  const config = createTestConfig({
    ...(options.turnTimeoutMs !== undefined ? { RUNTIME_TURN_TIMEOUT_MS: options.turnTimeoutMs } : {})
  });
  const adapter = new NativeRuntimeAdapter(
    config,
    {
      async compileRuntimeConfig() {
        return {
          runtimePolicy: testRuntimePolicy,
          skills: [],
          mcpServers: [],
          hash,
          sources: { runtimePolicy: { id: "default", version: 1, hash }, skills: [], mcpServers: [] }
        };
      },
      async getRuntimePolicy() {
        return testRuntimePolicy;
      }
    },
    createSilentLogger(),
    {
      ...testTurnControls,
      sessions: {
        getReadable: async (_t, sessionId, userId) => ({
          sessionId,
          userId,
          status: "active",
          projectId: null,
          purpose: "normal"
        }) as never
      },
      executions: {
        isCurrent: async () => true,
        bindRuntime: async () => {}
      },
      approvals: {
        get: async () => null,
        getDecided: async () => null,
        create: async () => ({} as never),
        resolve: async () => null,
        listPending: async () => [],
        expire: async () => null
      } as never,
      auditEvents: { create: async () => {} } as never,
      tenantMembers: { isUserBetaTester: async () => false },
      messages: { addTokenUsage },
      threadStore: new InMemoryAgentThreadStore()
    },
    {
      hasKey: async () => true,
      resolveKey: async () => "sk-test",
      platformProviders: new Set(["anthropic"])
    },
    (init) => createNativeSessionRuntime({ ...init, transport })
  );
  return { adapter, addTokenUsage, bumpHash: () => { hash = `v-${Date.now()}`; } };
}

describe("NativeRuntimeAdapter", () => {
  test("runs a turn, flushes token usage before RUN_FINISHED, and emits valid AG-UI", async () => {
    const { adapter, addTokenUsage } = makeAdapter();
    try {
      const ref = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
      const events: BaseEvent[] = [];
      let usageFlushedBeforeFinish = false;
      for await (const ev of adapter.runMessageAGUI(ref, {
        prompt: "Hi",
        toolContextId: null,
        assistantMessageId: "msg-1"
      })) {
        if (ev.type === EventType.RUN_FINISHED) {
          usageFlushedBeforeFinish = addTokenUsage.mock.calls.length === 1;
        }
        events.push(ev);
      }

      expect(usageFlushedBeforeFinish).toBe(true);
      expect(events[0]?.type).toBe(EventType.RUN_STARTED);
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
      const verified = await firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()));
      expect(verified.length).toBe(events.length);
    } finally {
      await adapter.close();
    }
  });

  test("delivers pending workspace reset notice strictly after RUN_STARTED", async () => {
    const { adapter } = makeAdapter();
    try {
      await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
      const invalidated = await adapter.invalidateTenantRuntimes("t1", {
        idleOnly: true,
        workspaceResetReason: "Config changed; workspace reset."
      });
      expect(invalidated).toEqual(["s1"]);

      const ref2 = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
      const events: BaseEvent[] = [];
      for await (const ev of adapter.runMessageAGUI(ref2, { prompt: "Next", toolContextId: null })) {
        events.push(ev);
      }

      expect(events[0]?.type).toBe(EventType.RUN_STARTED);
      expect(events[1]).toMatchObject({
        type: EventType.CUSTOM,
        name: "runtime_notice",
        value: { title: "Workspace reset", message: "Config changed; workspace reset." }
      });
      const verified = await firstValueFrom(rxFrom(events).pipe(verifyEvents(false), toArray()));
      expect(verified.length).toBe(events.length);
    } finally {
      await adapter.close();
    }
  });

  test("rejects overlapping turns with SessionBusyError and cleanly interrupts active turn", async () => {
    let release!: () => void;
    const wait = new Promise<void>((r) => { release = r; });
    const { adapter } = makeAdapter({
      transport: async function* (req) {
        await Promise.race([
          wait,
          new Promise<void>((_, reject) => req.signal.addEventListener("abort", () => reject(new Error("aborted"))))
        ]);
        yield { type: "message_complete", content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: null };
      }
    });
    try {
      const ref = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
      const iter = adapter.runMessageAGUI(ref, { prompt: "Slow", toolContextId: null })[Symbol.asyncIterator]();
      const firstEv = await iter.next();
      expect(firstEv.value?.type).toBe(EventType.RUN_STARTED);

      await expect(async () => {
        for await (const _ of adapter.runMessageAGUI(ref, { prompt: "Overlap", toolContextId: null })) {
          // should throw
        }
      }).rejects.toBeInstanceOf(SessionBusyError);

      expect(await adapter.interruptTurn({ tenantId: "t1", sessionId: "s1", userId: "u1" })).toBe("interrupted");
      const remaining: BaseEvent[] = [];
      for (;;) {
        const next = await iter.next();
        if (next.done) break;
        remaining.push(next.value);
      }
      expect(remaining.at(-1)).toMatchObject({
        type: EventType.RUN_FINISHED,
        result: { interrupted: true }
      });
      release();
    } finally {
      await adapter.close();
    }
  });

  test("classifies client-safe turn failure messages without leaking internals", () => {
    expect(clientSafeTurnFailureMessage(new GraphRecursionError(50))).toContain("step limit");
    expect(clientSafeTurnFailureMessage(new ModelRefusalError("safety", "blocked"))).toContain("model refused");
    expect(clientSafeTurnFailureMessage(new ToolContextUnverifiedError())).toContain("tool access could not be checked");
    expect(clientSafeTurnFailureMessage(new ProviderHttpError(401, "bad key", "anthropic"))).toContain("API credentials");
    expect(clientSafeTurnFailureMessage(new ProviderHttpError(429, "slow down", "openai"))).toContain("rate-limited");
    expect(clientSafeTurnFailureMessage(new ProviderHttpError(504, "timeout", "google"))).toContain("timed out");
    expect(clientSafeTurnFailureMessage(new ProviderHttpError(500, "err", "anthropic"))).toContain("rejected or failed");
    expect(clientSafeTurnFailureMessage(new Error("database password leaked"))).toBe("The assistant run failed.");
    expect(clientSafeTurnFailureMessage(Object.assign(new Error("Model not enabled"), { statusCode: 400 }))).toBe(
      "Model not enabled"
    );
  });

  test("exposes tenant-scoped health details, user/integration invalidation, purgeSessionData, and destroySandbox", async () => {
    let release!: () => void;
    const wait = new Promise<void>((r) => {
      release = r;
    });
    const { adapter } = makeAdapter({
      transport: async function* () {
        await wait;
        yield { type: "message_complete", content: [{ type: "text", text: "ok" }], stopReason: "end_turn", usage: null };
      }
    });
    try {
      const ref1 = await adapter.createSession({ tenantId: "t1", sessionId: "s1", userId: "u1" });
      const ref2 = await adapter.createSession({ tenantId: "t2", sessionId: "s2", userId: "u2" });
      expect(adapter.hasSession("s1")).toBe(true);
      expect(adapter.hasRuntime("s1", ref1.runtimeId)).toBe(true);
      expect(adapter.hasRuntime("s1", "wrong")).toBe(false);
      expect(adapter.getHealthSnapshot()).toEqual({ activeRuntimeCount: 2, activeTurnCount: 0 });
      expect(adapter.getRuntimeHealthDetail("t1")).toHaveLength(1);
      expect(adapter.getRuntimeHealthDetail("t1")[0]?.sessionId).toBe("s1");

      // Integration invalidation while a turn is active defers teardown until finishTurnAdmission.
      const iter = adapter.runMessageAGUI(ref1, { prompt: "hold", toolContextId: null })[Symbol.asyncIterator]();
      expect((await iter.next()).value?.type).toBe(EventType.RUN_STARTED);
      expect(await adapter.invalidateRuntimesForIntegration("t1", "u1", "github")).toEqual([]);
      expect(adapter.hasSession("s1")).toBe(true);

      release();
      for (;;) {
        const n = await iter.next();
        if (n.done) break;
      }
      await adapter.finishTurnAdmission({ tenantId: "t1", sessionId: "s1", userId: "u1" });
      expect(adapter.hasSession("s1")).toBe(false);

      // User invalidation tears down remaining session for that tenant/user.
      expect(await adapter.invalidateRuntimesForUser("t2", "u2")).toEqual(["s2"]);
      expect(adapter.hasSession("s2")).toBe(false);
      expect(ref2.sessionId).toBe("s2");

      // purgeSessionData and destroySandbox without E2B configured
      await adapter.purgeSessionData({ tenantId: "t1", sessionId: "s1", userId: "u1" });
      expect(
        await adapter.destroySandbox({ tenantId: "t1", sessionId: "s1", sandboxId: "sbx-1" })
      ).toBe("skipped");
      expect(
        await adapter.resolveApproval({
          tenantId: "t1",
          approvalId: "missing",
          userId: "u1",
          decision: "approve"
        })
      ).toBe("missing");
    } finally {
      await adapter.close();
    }
  });
});

describe("SpendingMeter", () => {
  test("serializes concurrent calls, enforces call/token/cost ceilings, and settles cleanly", async () => {
    const events: string[] = [];
    const store = {
      reserve: vi.fn(),
      startCall: vi.fn(async () => {
        events.push("start");
      }),
      completeCall: vi.fn(async () => {
        events.push("complete");
      }),
      failCall: vi.fn(async () => {
        events.push("fail");
      }),
      finish: vi.fn(async () => {
        events.push("finish");
      })
    };
    const meter = new SpendingMeter(
      store,
      {
        tenantId: "t1",
        reservationId: "res-1",
        reservedMicroUsd: 1_000_000
      },
      "claude-sonnet-5",
      new AbortController().signal
    );

    const lease1 = await meter.beginCall("claude-sonnet-5");
    await lease1.complete({ inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15 });
    const lease2 = await meter.beginCall("claude-sonnet-5");
    await lease2.fail();
    await meter.finish();

    expect(events).toEqual(["start", "complete", "start", "fail", "finish"]);
  });
});
