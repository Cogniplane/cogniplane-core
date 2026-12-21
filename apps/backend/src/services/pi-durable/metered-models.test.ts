import type { AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { describe, expect, test, vi } from "vitest";

import { ModelSpendingError, type ModelSpendingStore } from "../model-spending-store.js";
import { SessionExecutionError } from "../session-execution-store.js";
import { calculateCostUsd } from "../token-cost-calculator.js";
import {
  createMeteredModels,
  mapEffortToThinkingLevel,
  normalizePiUsage,
  type ActiveTurnModelContext
} from "./metered-models.js";
import { ModelRefusalError, ProviderHttpError } from "./runtime-types.js";
import { SpendingMeter } from "./spending-meter.js";

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    usage: {
      input: 100,
      output: 25,
      cacheRead: 40,
      cacheWrite: 10,
      totalTokens: 175,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: "stop",
    timestamp: Date.now(),
    ...overrides
  };
}

function makeFakeModels(
  handler: (model: Model<"anthropic-messages">, context: Context, options: Record<string, unknown> | undefined) => {
    chunks?: Array<{ type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }>;
    message: AssistantMessage;
  }
): Models {
  const models = createModels();
  const testModel: Model<"anthropic-messages"> = {
    id: "claude-sonnet-4-6",
    name: "claude-sonnet-4-6",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384
  };
  const provider = createProvider({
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
      stream: (model, context, opts) => {
        const s = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const out = handler(model as Model<"anthropic-messages">, context, opts as Record<string, unknown> | undefined);
          s.push({ type: "start", partial: out.message });
          for (const chunk of out.chunks ?? []) {
            s.push(chunk);
          }
          if (out.message.stopReason === "error" || out.message.stopReason === "aborted") {
            s.push({ type: "error", reason: out.message.stopReason, error: out.message });
          } else {
            s.push({
              type: "done",
              reason: out.message.stopReason as "stop" | "length" | "toolUse",
              message: out.message
            });
          }
          s.end();
        });
        return s;
      },
      streamSimple: (model, context, opts) => {
        const s = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const out = handler(model as Model<"anthropic-messages">, context, opts as Record<string, unknown> | undefined);
          s.push({ type: "start", partial: out.message });
          for (const chunk of out.chunks ?? []) {
            s.push(chunk);
          }
          if (out.message.stopReason === "error" || out.message.stopReason === "aborted") {
            s.push({ type: "error", reason: out.message.stopReason, error: out.message });
          } else {
            s.push({
              type: "done",
              reason: out.message.stopReason as "stop" | "length" | "toolUse",
              message: out.message
            });
          }
          s.end();
        });
        return s;
      }
    }
  });
  models.setProvider(provider);
  return models;
}

describe("metered-models", () => {
  test("mapEffortToThinkingLevel maps every RuntimeReasoningEffort", () => {
    expect(mapEffortToThinkingLevel(undefined)).toBe("off");
    expect(mapEffortToThinkingLevel("none")).toBe("off");
    expect(mapEffortToThinkingLevel("minimal")).toBe("minimal");
    expect(mapEffortToThinkingLevel("low")).toBe("low");
    expect(mapEffortToThinkingLevel("medium")).toBe("medium");
    expect(mapEffortToThinkingLevel("high")).toBe("high");
    expect(mapEffortToThinkingLevel("xhigh")).toBe("xhigh");
    expect(mapEffortToThinkingLevel("max")).toBe("max");
  });

  test("normalizePiUsage sums input + cacheRead + cacheWrite into inputTokens", () => {
    const normalized = normalizePiUsage({
      input: 100,
      output: 25,
      cacheRead: 40,
      cacheWrite: 10,
      totalTokens: 175,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    });
    expect(normalized).toEqual({
      inputTokens: 150,
      cachedInputTokens: 40,
      outputTokens: 25,
      reasoningOutputTokens: 0,
      totalTokens: 175
    });
    expect(normalizePiUsage(undefined)).toBeNull();
  });

  test("enforces requireExecution and SpendingMeter and reports usage", async () => {
    const startCall = vi.fn().mockResolvedValue(undefined);
    const completeCall = vi.fn().mockResolvedValue(undefined);
    const failCall = vi.fn().mockResolvedValue(undefined);
    const finish = vi.fn().mockResolvedValue(undefined);
    const store: Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish"> = {
      reserve: vi.fn(),
      startCall,
      completeCall,
      failCall,
      finish
    };
    const spendingMeter = new SpendingMeter(
      store,
      {
        tenantId: "t1",
        reservationId: "res-1",
        reservedMicroUsd: 1_000_000
      },
      "claude-sonnet-4-6",
      new AbortController().signal
    );

    const onUsage = vi.fn();
    const requireExecution = vi.fn().mockResolvedValue(undefined);
    const requireLiveToolContext = vi.fn().mockResolvedValue(undefined);

    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true,
      spendingMeter,
      onUsage,
      requireExecution,
      requireLiveToolContext
    };

    const baseModels = makeFakeModels(() => ({ message: makeAssistantMessage() }));
    const metered = createMeteredModels({ getTurnContext: () => ctx, baseModels });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;
    const stream = metered.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] });
    const result = await stream.result();

    expect(result.stopReason).toBe("stop");
    expect(requireExecution).toHaveBeenCalledTimes(1);
    expect(requireLiveToolContext).toHaveBeenCalledTimes(1);
    expect(startCall).toHaveBeenCalledTimes(1);
    expect(completeCall).toHaveBeenCalledTimes(1);
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 150, cachedInputTokens: 40, outputTokens: 25 })
    );
  });

  test("prices each call on its result usage and reports the usage of a failed call", async () => {
    const onUsage = vi.fn();
    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true,
      onUsage
    };
    let fail = false;
    const metered = createMeteredModels({
      getTurnContext: () => ctx,
      baseModels: makeFakeModels(() => ({
        message: fail
          ? makeAssistantMessage({ content: [], stopReason: "error", errorMessage: "503 Service Unavailable" })
          : makeAssistantMessage()
      }))
    });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;

    const ok = await metered.streamSimple(model, { messages: [] }).result();
    const expected = calculateCostUsd("claude-sonnet-4-6", normalizePiUsage(ok.usage)!);
    expect(expected).toBeGreaterThan(0);
    expect(ok.usage.cost.total).toBeCloseTo(expected!, 12);
    expect(ok.usage.cost.input).toBe(0);

    fail = true;
    const failed = await metered.streamSimple(model, { messages: [] }).result();
    expect(failed.stopReason).toBe("error");
    expect(failed.usage.cost.total).toBeCloseTo(expected!, 12);
    expect(onUsage).toHaveBeenCalledTimes(2);
    expect(onUsage).toHaveBeenLastCalledWith(expect.objectContaining({ inputTokens: 150, outputTokens: 25 }));
  });

  test("marks a call with no Cogniplane price in the ledger cost", async () => {
    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "custom/no-such-model",
      provider: "anthropic",
      vendorModel: "no-such-model",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true
    };
    const metered = createMeteredModels({
      getTurnContext: () => ctx,
      baseModels: makeFakeModels(() => ({ message: makeAssistantMessage() }))
    });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;
    const result = await metered.streamSimple(model, { messages: [] }).result();
    expect(result.usage.cost).toEqual({ input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
  });

  test("aborts before calling provider when requireExecution throws and records fatalError", async () => {
    const providerSpy = vi.fn(() => ({ message: makeAssistantMessage() }));
    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true,
      requireExecution: async () => {
        throw new SessionExecutionError("execution_stopped", 403);
      }
    };

    const metered = createMeteredModels({
      getTurnContext: () => ctx,
      baseModels: makeFakeModels(providerSpy)
    });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;
    const result = await metered.streamSimple(model, { messages: [] }).result();

    expect(providerSpy).not.toHaveBeenCalled();
    expect(result.stopReason).toBe("error");
    expect(ctx.fatalError).toBeInstanceOf(SessionExecutionError);
  });

  test("records ModelSpendingError on budget exceeded without calling provider", async () => {
    const providerSpy = vi.fn(() => ({ message: makeAssistantMessage() }));
    const store: Pick<ModelSpendingStore, "reserve" | "startCall" | "completeCall" | "failCall" | "finish"> = {
      reserve: vi.fn(),
      startCall: vi.fn().mockRejectedValue(new ModelSpendingError("budget_exceeded", "Budget exceeded")),
      completeCall: vi.fn(),
      failCall: vi.fn(),
      finish: vi.fn()
    };
    const spendingMeter = new SpendingMeter(
      store,
      {
        tenantId: "t1",
        reservationId: "res-1",
        reservedMicroUsd: 1_000_000
      },
      "claude-sonnet-4-6",
      new AbortController().signal
    );
    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true,
      spendingMeter
    };

    const metered = createMeteredModels({
      getTurnContext: () => ctx,
      baseModels: makeFakeModels(providerSpy)
    });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;
    const result = await metered.streamSimple(model, { messages: [] }).result();

    expect(providerSpy).not.toHaveBeenCalled();
    expect(result.stopReason).toBe("error");
    expect(ctx.fatalError).toBeInstanceOf(ModelSpendingError);
  });

  test("taps toolcall_delta chunks only for rootProviderSessionId", async () => {
    const tapped: Array<{ runId: string; name?: string; argsDelta: string }> = [];
    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true,
      rootProviderSessionId: "root-session-1",
      onRootToolCallDelta: (runId, chunk) => {
        tapped.push({ runId, name: chunk.name, argsDelta: chunk.argsDelta });
      }
    };

    const partial = makeAssistantMessage({
      content: [{ type: "toolCall", id: "call-1", name: "render_ui", arguments: { target: "chat" } }],
      stopReason: "toolUse"
    });
    const baseModels = makeFakeModels(() => ({
      chunks: [{ type: "toolcall_delta", contentIndex: 0, delta: '{"target":"chat"}', partial }],
      message: partial
    }));

    const metered = createMeteredModels({ getTurnContext: () => ctx, baseModels });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;

    // Subagent sessionId -> ignored
    await metered.streamSimple(model, { messages: [] }, { sessionId: "subagent-session-2" }).result();
    expect(tapped).toHaveLength(0);

    // Root sessionId -> tapped
    await metered.streamSimple(model, { messages: [] }, { sessionId: "root-session-1" }).result();
    expect(tapped).toHaveLength(1);
    expect(tapped[0]).toMatchObject({ name: "render_ui", argsDelta: '{"target":"chat"}' });
  });

  test("classifies refusal and 4xx provider errors into fatalError", async () => {
    const refusalCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true
    };
    const refusalModels = createMeteredModels({
      getTurnContext: () => refusalCtx,
      baseModels: makeFakeModels(() => ({
        message: makeAssistantMessage({
          stopReason: "error",
          errorMessage: "Model refusal: content safety policy"
        })
      }))
    });
    await refusalModels.streamSimple(refusalModels.getModel("anthropic", "claude-sonnet-4-6")!, { messages: [] }).result();
    expect(refusalCtx.fatalError).toBeInstanceOf(ModelRefusalError);

    const authCtx: ActiveTurnModelContext = { ...refusalCtx, fatalError: undefined };
    const authModels = createMeteredModels({
      getTurnContext: () => authCtx,
      baseModels: makeFakeModels(() => ({
        message: makeAssistantMessage({
          stopReason: "error",
          errorMessage: "HTTP 401 unauthorized invalid api key"
        })
      }))
    });
    await authModels.streamSimple(authModels.getModel("anthropic", "claude-sonnet-4-6")!, { messages: [] }).result();
    expect(authCtx.fatalError).toBeInstanceOf(ProviderHttpError);
    expect((authCtx.fatalError as ProviderHttpError).status).toBe(401);
  });

  test("builds a provider model for each provider from the turn context", () => {
    const cases = [
      ["anthropic", "anthropic-messages", "https://api.anthropic.com", true],
      ["openai", "openai-responses", "https://api.openai.com/v1", true],
      ["google", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta", true],
      ["openrouter", "openai-completions", "https://openrouter.ai/api/v1", false],
      ["zai", "openai-completions", "https://api.z.ai/api/coding/paas/v4", false]
    ] as const;
    for (const [provider, api, baseUrl, reasoning] of cases) {
      const ctx: ActiveTurnModelContext = {
        cogniplaneModelId: `${provider}/m`,
        provider,
        vendorModel: "m",
        apiKey: "k",
        baseUrl: null,
        contextWindow: 16_000,
        supportsImageInput: provider === "anthropic"
      };
      const metered = createMeteredModels({ getTurnContext: () => ctx });

      expect(metered.getModel(provider, "m")).toMatchObject({
        id: "m",
        api,
        provider,
        baseUrl,
        reasoning,
        input: provider === "anthropic" ? ["text", "image"] : ["text"],
        contextWindow: 16_000,
        maxTokens: 4_096
      });
    }

    const custom: ActiveTurnModelContext = {
      cogniplaneModelId: "openrouter/v/m",
      provider: "openrouter",
      vendorModel: "v/m",
      apiKey: "k",
      baseUrl: "https://proxy.example/v1",
      contextWindow: 1_000_000,
      supportsImageInput: false
    };
    const metered = createMeteredModels({ getTurnContext: () => custom });
    expect(metered.getModel("openrouter", "v/m")).toMatchObject({ baseUrl: "https://proxy.example/v1", maxTokens: 32_768 });
    // The same context registers the provider once, and a changed context registers it again.
    expect(metered.getModel("openrouter", "v/m")).toBeDefined();
    custom.vendorModel = "v/other";
    expect(metered.getModel("openrouter", "v/other")).toMatchObject({ id: "v/other" });
  });

  test("preserves pi-ai thinkingLevelMap, compat, and maxTokens while keeping Cogniplane overrides", () => {
    const anthropicCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "deepagents/claude-opus-5-5",
      provider: "anthropic",
      vendorModel: "claude-opus-5-5",
      apiKey: "k",
      baseUrl: "https://anthropic-proxy.example",
      contextWindow: 1_000_000,
      supportsImageInput: false
    };
    const anthropicMetered = createMeteredModels({ getTurnContext: () => anthropicCtx });
    expect(anthropicMetered.getModel("anthropic", "claude-opus-5-5")).toMatchObject({
      baseUrl: "https://anthropic-proxy.example",
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      thinkingLevelMap: expect.objectContaining({ xhigh: "xhigh", max: "max", off: null }),
      compat: expect.objectContaining({ forceAdaptiveThinking: true, supportsTemperature: false })
    });

    // Catalog models absent from pi-ai's built-ins (like gpt-6-astra-pro) and custom models
    // derive thinkingLevelMap from supportedEfforts.
    const astraProCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "openai/gpt-6-astra-pro",
      provider: "openai",
      vendorModel: "gpt-6-astra-pro",
      apiKey: "k",
      baseUrl: null,
      contextWindow: 1_050_000,
      supportsImageInput: true
    };
    const astraProMetered = createMeteredModels({ getTurnContext: () => astraProCtx });
    expect(astraProMetered.getModel("openai", "gpt-6-astra-pro")).toMatchObject({
      thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: "max" },
      maxTokens: 32_768
    });

    const customReasoningCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "openai/custom-reasoner",
      provider: "openai",
      vendorModel: "custom-reasoner",
      apiKey: "k",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: false,
      supportedEfforts: ["low", "medium", "high", "xhigh"]
    };
    const customMetered = createMeteredModels({ getTurnContext: () => customReasoningCtx });
    expect(customMetered.getModel("openai", "custom-reasoner")).toMatchObject({
      thinkingLevelMap: { off: null, minimal: null, xhigh: "xhigh" }
    });
  });

  test("emits provider-native xhigh and max thinking parameters in pi-ai request payloads", async () => {
    const capturePayload = async (
      ctx: ActiveTurnModelContext,
      effort: Parameters<typeof mapEffortToThinkingLevel>[0],
      extraOptions: Record<string, unknown> = {}
    ): Promise<Record<string, unknown>> => {
      const metered = createMeteredModels({ getTurnContext: () => ctx });
      const model = metered.getModel(ctx.provider, ctx.vendorModel)!;
      const thinkingLevel = mapEffortToThinkingLevel(effort);
      let captured: Record<string, unknown> | undefined;
      const sentinel = new Error("stop_after_payload");
      const result = await metered
        .streamSimple(
          model,
          { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
          {
            ...extraOptions,
            ...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }),
            onPayload: (payload) => {
              captured = payload as Record<string, unknown>;
              throw sentinel;
            }
          }
        )
        .result();
      expect(result.stopReason).toBe("error");
      expect(captured).toBeDefined();
      return captured!;
    };

    const anthropicCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "deepagents/claude-opus-5-5",
      provider: "anthropic",
      vendorModel: "claude-opus-5-5",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 1_000_000,
      supportsImageInput: true
    };
    // Claude Opus 5.5 uses mid-conversation effort markers (`supportsMidConvoEffort: true`),
    // so pi-ai puts the turn effort in the trailing system marker message while fixing
    // top-level `output_config.effort` to `"low"` for prompt caching.
    expect(await capturePayload(anthropicCtx, "xhigh", { temperature: 0.4 })).toMatchObject({
      max_tokens: 128_000,
      thinking: { type: "adaptive" },
      messages: expect.arrayContaining([
        expect.objectContaining({ role: "system", output_config: { effort: "xhigh" } })
      ])
    });
    const anthropicMax = await capturePayload(anthropicCtx, "max", { temperature: 0.4 });
    expect(anthropicMax).toMatchObject({
      max_tokens: 128_000,
      thinking: { type: "adaptive" },
      messages: expect.arrayContaining([
        expect.objectContaining({ role: "system", output_config: { effort: "max" } })
      ])
    });
    expect(anthropicMax.temperature).toBeUndefined();

    // Adaptive-thinking Claude models without mid-conversation effort emit `output_config.effort`
    // directly at the top level.
    const anthropicTopLevelCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "deepagents/claude-sonnet-5",
      provider: "anthropic",
      vendorModel: "claude-sonnet-5",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 1_000_000,
      supportsImageInput: true
    };
    expect(await capturePayload(anthropicTopLevelCtx, "xhigh")).toMatchObject({
      max_tokens: 128_000,
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" }
    });

    const openaiBuiltInCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "openai/gpt-6.2-astra",
      provider: "openai",
      vendorModel: "gpt-6.2-astra",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 1_050_000,
      supportsImageInput: true
    };
    expect(await capturePayload(openaiBuiltInCtx, "xhigh")).toMatchObject({
      reasoning: { effort: "xhigh" }
    });
    expect(await capturePayload(openaiBuiltInCtx, "max")).toMatchObject({
      reasoning: { effort: "max" }
    });

    const openaiFallbackCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "openai/gpt-6-astra-pro",
      provider: "openai",
      vendorModel: "gpt-6-astra-pro",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 1_050_000,
      supportsImageInput: true
    };
    expect(await capturePayload(openaiFallbackCtx, "max")).toMatchObject({
      reasoning: { effort: "max" }
    });

    const googleCtx: ActiveTurnModelContext = {
      cogniplaneModelId: "google/gemini-4-neon",
      provider: "google",
      vendorModel: "gemini-4-neon",
      apiKey: "test-key",
      baseUrl: null,
      contextWindow: 1_048_576,
      supportsImageInput: true
    };
    expect(await capturePayload(googleCtx, "xhigh")).toMatchObject({
      config: {
        maxOutputTokens: 65_536,
        thinkingConfig: expect.objectContaining({
          includeThoughts: true,
          thinkingLevel: "XHIGH"
        })
      }
    });
  });

  test("has no provider model when no turn is active", () => {
    const metered = createMeteredModels({ getTurnContext: () => null });
    expect(metered.getModel("anthropic", "m")).toBeUndefined();
  });

  test("ends a stream with an aborted error when no turn is active, and calls no provider", async () => {
    const providerSpy = vi.fn(() => ({ message: makeAssistantMessage() }));
    const baseModels = makeFakeModels(providerSpy);
    const model = baseModels.getModel("anthropic", "claude-sonnet-4-6")!;
    const metered = createMeteredModels({ getTurnContext: () => null, baseModels });

    const result = await metered.stream(model, { messages: [] }).result();

    expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "No active turn context" });
    expect(providerSpy).not.toHaveBeenCalled();
  });

  test("gives duplicate tool call ids a unique suffix in the stream and in the result", async () => {
    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "k",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true
    };
    const toolCall = (id: string) => ({ type: "toolCall" as const, id, name: "ls", arguments: {} });
    const message = makeAssistantMessage({
      content: [toolCall("a"), toolCall("a"), toolCall("a__dup_2"), toolCall("")],
      stopReason: "toolUse"
    });
    const metered = createMeteredModels({
      getTurnContext: () => ctx,
      baseModels: makeFakeModels(() => ({
        chunks: [{ type: "toolcall_delta", contentIndex: 1, delta: "{}", partial: message }],
        message
      }))
    });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;

    const stream = metered.stream(model, { messages: [] });
    const partialIds: string[][] = [];
    for await (const event of stream) {
      if (event.type === "toolcall_delta") {
        partialIds.push(event.partial.content.map((block) => (block.type === "toolCall" ? block.id : "")));
      }
    }
    const result = await stream.result();

    const expected = ["a", "a__dup_1", "a__dup_2", "call__dup_3"];
    expect(partialIds).toEqual([expected]);
    expect(result.content.map((block) => (block.type === "toolCall" ? block.id : ""))).toEqual(expected);
  });

  test("returns the result of complete and completeSimple", async () => {
    const ctx: ActiveTurnModelContext = {
      cogniplaneModelId: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      vendorModel: "claude-sonnet-4-6",
      apiKey: "k",
      baseUrl: null,
      contextWindow: 200_000,
      supportsImageInput: true
    };
    const metered = createMeteredModels({
      getTurnContext: () => ctx,
      baseModels: makeFakeModels(() => ({ message: makeAssistantMessage() }))
    });
    const model = metered.getModel("anthropic", "claude-sonnet-4-6")!;

    expect(await metered.complete(model, { messages: [] })).toMatchObject({ stopReason: "stop" });
    expect(await metered.completeSimple(model, { messages: [] })).toMatchObject({ stopReason: "stop" });
  });

  test("sends every other model call to the base models unchanged", () => {
    const calls: Array<[string, unknown[]]> = [];
    const baseModels = new Proxy({} as Models, {
      get: (_target, name) => (...args: unknown[]) => {
        calls.push([String(name), args]);
        return `${String(name)}-result`;
      }
    });
    const metered = createMeteredModels({ getTurnContext: () => null, baseModels });
    const names = [
      "getProviders",
      "getProvider",
      "getModels",
      "getModel",
      "getModelsOfType",
      "getModelOfType",
      "getAllModels",
      "refresh",
      "checkAuth",
      "getAvailable",
      "getAvailableOfType",
      "getAllAvailable",
      "getAuth",
      "login",
      "logout",
      "streamDeferred",
      "fetchDeferred",
      "cancelDeferred",
      "generateImages",
      "classify"
    ] as const;

    for (const name of names) {
      const method = metered[name] as unknown as (...args: unknown[]) => unknown;
      expect(method("x", "y", "z", "w")).toBe(`${name}-result`);
    }

    expect(calls.map(([name]) => name)).toEqual(names);
    expect(calls.find(([name]) => name === "getAuth")?.[1]).toEqual(["x", "y"]);
  });
});

