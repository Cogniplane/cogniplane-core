// Metered @earendil-works/pi-ai Models wrapper for Cogniplane Core.
//
// Responsibilities:
// 1. Dynamically maps any Cogniplane catalog model or tenant custom model
//    (Anthropic, OpenAI, Google, OpenRouter, Z.AI) onto pi-ai's concrete wire
//    protocol streams without leaking tenant keys into process.env or storage.
// 2. Enforces `requireExecution()`, `requireLiveToolContext()`, and `SpendingMeter`
//    across EVERY model invocation (main generation, retries, subagents, and
//    background/threshold compaction) in one serialized boundary.
// 3. Taps raw `toolcall_delta` chunks on the root conversation for unthrottled
//    `render_ui` A2UI streaming, and classifies provider refusals / 4xx HTTP errors.

import type { ModelProvider } from "@cogniplane/shared-types";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type ModelThinkingLevel,
  type Models,
  type ModelsApiStreamOptions,
  type ModelsSimpleStreamOptions,
  type Provider,
  type ThinkingLevelMap,
  type Usage
} from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple, stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as googleStreamSimple, stream as googleStream } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as openaiCompletionsStreamSimple, stream as openaiCompletionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as openaiResponsesStreamSimple, stream as openaiResponsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { createModels, createProvider, type MutableModels } from "@earendil-works/pi-ai/models";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

import { AVAILABLE_MODELS } from "../../domain/models.js";
import type { RuntimeReasoningEffort } from "../../runtime-contracts.js";
import { ModelSpendingError } from "../model-spending-store.js";
import { calculateCostUsd } from "../token-cost-calculator.js";
import { SessionExecutionError } from "../session-execution-store.js";
import {
  ModelRefusalError,
  ProviderHttpError,
  type NormalizedUsage
} from "./runtime-types.js";
import type { SpendingMeter } from "./spending-meter.js";

export type ActiveTurnModelContext = {
  cogniplaneModelId: string;
  provider: ModelProvider;
  vendorModel: string;
  apiKey: string;
  baseUrl: string | null;
  contextWindow: number;
  supportsImageInput: boolean;
  supportedEfforts?: readonly RuntimeReasoningEffort[];
  rootProviderSessionId?: string;
  requireExecution?: () => Promise<void>;
  requireLiveToolContext?: () => Promise<void>;
  spendingMeter?: SpendingMeter;
  onUsage?: (usage: NormalizedUsage | null) => void;
  onRootToolCallDelta?: (
    modelRunId: string,
    chunk: { index: number; id?: string; name?: string; argsDelta: string }
  ) => void;
  fetchFn?: typeof fetch;
  /** First non-retryable fatal error captured during the active turn (e.g. spending/lease/refusal/4xx). */
  fatalError?: unknown;
};

/** Maps Cogniplane RuntimeReasoningEffort onto pi-ai ModelThinkingLevel. */
export function mapEffortToThinkingLevel(
  effort: RuntimeReasoningEffort | null | undefined
): ModelThinkingLevel {
  if (!effort || effort === "none") return "off";
  switch (effort) {
    case "minimal":
      return "minimal";
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
  }
}

/**
 * The `usage.cost` written on each model result. Pi only adds these fields
 * into its usage ledger (`publication.ts` reads them). `total` is the Cogniplane price (0 when
 * unknown). `input` is 1 for a call with no Cogniplane price, so the ledger
 * keeps that the cost is unknown also after the model gets a price. The other
 * fields are 0: nothing reads them.
 */
export function ledgerCostOf(priceUsd: number | null): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
} {
  return { input: priceUsd === null ? 1 : 0, output: 0, cacheRead: 0, cacheWrite: 0, total: priceUsd ?? 0 };
}

/** Converts pi-ai Usage into Cogniplane's NormalizedUsage contract. */
export function normalizePiUsage(usage: Usage | undefined): NormalizedUsage | null {
  if (!usage) return null;
  const rawInput = usage.input ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  const output = usage.output ?? 0;
  // pi-ai separates `input` (uncached), `cacheRead`, and `cacheWrite`.
  // Cogniplane's `token-cost-calculator.ts` expects `inputTokens` to include cached tokens.
  const inputTokens = rawInput + cacheRead + cacheWrite;
  const totalTokens = usage.totalTokens && usage.totalTokens > 0
    ? usage.totalTokens
    : inputTokens + output;
  if (inputTokens === 0 && output === 0 && totalTokens === 0) return null;
  return {
    inputTokens,
    cachedInputTokens: cacheRead,
    outputTokens: output,
    reasoningOutputTokens: 0,
    totalTokens
  };
}

function apiForProvider(provider: ModelProvider): Api {
  switch (provider) {
    case "anthropic":
      return "anthropic-messages";
    case "openai":
      return "openai-responses";
    case "google":
      return "google-generative-ai";
    case "openrouter":
    case "zai":
      return "openai-completions";
  }
}

function defaultBaseUrlForProvider(provider: ModelProvider): string {
  switch (provider) {
    case "anthropic":
      return "https://api.anthropic.com";
    case "openai":
      return "https://api.openai.com/v1";
    case "google":
      return "https://generativelanguage.googleapis.com/v1beta";
    case "openrouter":
      return "https://openrouter.ai/api/v1";
    case "zai":
      return "https://api.z.ai/api/coding/paas/v4";
  }
}

function streamsForProvider(provider: ModelProvider) {
  switch (provider) {
    case "anthropic":
      return { stream: anthropicStream, streamSimple: anthropicStreamSimple };
    case "openai":
      return { stream: openaiResponsesStream, streamSimple: openaiResponsesStreamSimple };
    case "google":
      return { stream: googleStream, streamSimple: googleStreamSimple };
    case "openrouter":
    case "zai":
      return { stream: openaiCompletionsStream, streamSimple: openaiCompletionsStreamSimple };
  }
}

const BUILTIN_MODELS_BY_PROVIDER: Partial<Record<ModelProvider, Record<string, Model<Api>>>> = {
  anthropic: ANTHROPIC_MODELS as Record<string, Model<Api>>,
  openai: OPENAI_MODELS as Record<string, Model<Api>>,
  google: GOOGLE_MODELS as Record<string, Model<Api>>
};

function thinkingLevelMapFromEfforts(
  supportedEfforts: readonly RuntimeReasoningEffort[] | undefined
): ThinkingLevelMap | undefined {
  if (!supportedEfforts || supportedEfforts.length === 0) return undefined;
  const supported = new Set(supportedEfforts);
  const map: ThinkingLevelMap = {};
  if (!supported.has("none")) map.off = null;
  if (!supported.has("minimal")) map.minimal = null;
  if (!supported.has("low")) map.low = null;
  if (!supported.has("medium")) map.medium = null;
  if (!supported.has("high")) map.high = null;
  if (supported.has("xhigh")) map.xhigh = "xhigh";
  if (supported.has("max")) map.max = "max";
  return map;
}

function buildPiModel(ctx: ActiveTurnModelContext): Model<Api> {
  const api = apiForProvider(ctx.provider);
  const baseUrl = ctx.baseUrl ?? defaultBaseUrlForProvider(ctx.provider);
  const input: Model<Api>["input"] = ctx.supportsImageInput ? ["text", "image"] : ["text"];
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const builtin = BUILTIN_MODELS_BY_PROVIDER[ctx.provider]?.[ctx.vendorModel];
  if (builtin) {
    return {
      ...builtin,
      id: ctx.vendorModel,
      name: ctx.vendorModel,
      api,
      provider: ctx.provider,
      baseUrl,
      input,
      cost,
      contextWindow: ctx.contextWindow,
      maxTokens: Math.min(builtin.maxTokens, ctx.contextWindow)
    };
  }
  const supportedEfforts =
    ctx.supportedEfforts ??
    AVAILABLE_MODELS.find((m) => m.id === ctx.cogniplaneModelId)?.supportedEfforts;
  const thinkingLevelMap = thinkingLevelMapFromEfforts(supportedEfforts);
  const hasEnabledEffort = Boolean(supportedEfforts?.some((effort) => effort !== "none"));
  return {
    id: ctx.vendorModel,
    name: ctx.vendorModel,
    api,
    provider: ctx.provider,
    baseUrl,
    reasoning:
      ctx.provider === "anthropic" ||
      ctx.provider === "openai" ||
      ctx.provider === "google" ||
      hasEnabledEffort,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input,
    cost,
    contextWindow: ctx.contextWindow,
    maxTokens: Math.min(32_768, Math.max(4_096, Math.floor(ctx.contextWindow / 8)))
  };
}

function makeErrorMessage(model: Model<Api>, error: unknown, aborted: boolean): AssistantMessage {
  const message = error instanceof Error ? error.message : String(error);
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: aborted ? "aborted" : "error",
    errorMessage: message,
    timestamp: Date.now()
  };
}

/**
 * Normalizes duplicate provider-issued `toolCall.id` values within a single
 * `AssistantMessage` before Pi Durable persists it or spawns `ToolTask`s.
 * Pi Durable looks up each tool call by `callId`, so duplicate IDs would
 * otherwise execute the first call's arguments twice and collide on cards/proofs.
 */
function deduplicateToolCallIds(msg: AssistantMessage): AssistantMessage {
  const seen = new Set<string>();
  let mutated = false;
  const content = msg.content.map((block, idx) => {
    if (block.type !== "toolCall") return block;
    if (block.id && !seen.has(block.id)) {
      seen.add(block.id);
      return block;
    }
    let suffix = idx;
    const base = block.id || "call";
    let candidate = `${base}__dup_${suffix}`;
    while (seen.has(candidate)) {
      suffix++;
      candidate = `${base}__dup_${suffix}`;
    }
    seen.add(candidate);
    mutated = true;
    return { ...block, id: candidate };
  });
  return mutated ? { ...msg, content } : msg;
}

function normalizeEventToolCallIds(event: AssistantMessageEvent): AssistantMessageEvent {
  if (event.type === "done") {
    const message = deduplicateToolCallIds(event.message);
    return message === event.message ? event : { ...event, message };
  }
  if (event.type === "error") {
    const error = deduplicateToolCallIds(event.error);
    return error === event.error ? event : { ...event, error };
  }
  if ("partial" in event && event.partial) {
    const partial = deduplicateToolCallIds(event.partial);
    return partial === event.partial ? event : ({ ...event, partial } as AssistantMessageEvent);
  }
  return event;
}

function classifyProviderError(provider: ModelProvider, errorMessage: string | undefined): Error | undefined {
  if (!errorMessage) return undefined;
  const lower = errorMessage.toLowerCase();
  if (
    lower.includes("refusal") ||
    lower.includes("content_filter") ||
    lower.includes("prohibited_content") ||
    lower.includes("safety filter") ||
    lower.includes("blocked by safety")
  ) {
    return new ModelRefusalError("refusal", errorMessage);
  }
  const explicitHttpMatch =
    /\b(?:http|status(?:\s+code)?|error(?:\s+code)?)\s*[:=]?\s*(4\d\d)\b/i.exec(errorMessage) ??
    /^\s*(400|401|403|404|422|429)\b/.exec(errorMessage);
  if (explicitHttpMatch) {
    const status = Number(explicitHttpMatch[1]);
    if (status >= 400 && status < 500) {
      return new ProviderHttpError(status, errorMessage, provider);
    }
  }
  return undefined;
}

/**
 * Builds a Cogniplane-governed pi-ai `Models` facade.
 *
 * When `baseModels` is supplied (e.g. a test harness using `fauxProvider`),
 * provider lookup and streaming delegate to `baseModels` while STILL enforcing
 * execution liveness, `SpendingMeter`, usage reporting, and `render_ui` chunk taps.
 */
export function createMeteredModels(options: {
  getTurnContext: () => ActiveTurnModelContext | null;
  baseModels?: Models;
}): Models {
  const dynamicModels: MutableModels = createModels();
  let lastRegisteredKey: string | null = null;
  let modelRunCounter = 0;

  const ensureDynamicProvider = (ctx: ActiveTurnModelContext | null): Models => {
    if (options.baseModels) return options.baseModels;
    if (!ctx) return dynamicModels;
    const key = `${ctx.cogniplaneModelId}:${ctx.provider}:${ctx.vendorModel}:${ctx.baseUrl ?? ""}:${ctx.contextWindow}:${ctx.supportsImageInput}:${ctx.supportedEfforts?.join(",") ?? ""}`;
    if (key !== lastRegisteredKey) {
      const piModel = buildPiModel(ctx);
      const provider: Provider<Api> = createProvider({
        id: ctx.provider,
        name: ctx.provider,
        baseUrl: piModel.baseUrl,
        auth: {
          apiKey: {
            name: `${ctx.provider} API key`,
            resolve: async () => {
              const apiKey = options.getTurnContext()?.apiKey;
              return apiKey ? { auth: { apiKey } } : undefined;
            }
          }
        },
        models: [piModel],
        api: streamsForProvider(ctx.provider)
      });
      dynamicModels.setProvider(provider);
      lastRegisteredKey = key;
    }
    return dynamicModels;
  };

  const wrapStream = (
    model: Model<Api>,
    context: Context,
    streamOptions: ModelsSimpleStreamOptions | ModelsApiStreamOptions<Api> | undefined,
    mode: "simple" | "api"
  ): AssistantMessageEventStream => {
    const out = createAssistantMessageEventStream();
    const ctx = options.getTurnContext();
    // Never invoke any provider stream when no active turn context is bound
    // (for example, while settling an abandoned/cancelled prior run via `root.abort()`).
    if (!ctx) {
      const abortedMsg = makeErrorMessage(model, new Error("No active turn context"), true);
      queueMicrotask(() => {
        out.push({ type: "error", reason: "aborted", error: abortedMsg });
        out.end(abortedMsg);
      });
      return out;
    }
    const target = ensureDynamicProvider(ctx);
    const modelRunId = `pi-run-${++modelRunCounter}`;

    void (async () => {
      let meterLease: Awaited<ReturnType<SpendingMeter["beginCall"]>> | null = null;
      let completedMeter = false;

      const recordFatal = (err: unknown) => {
        if (ctx && ctx.fatalError === undefined) {
          ctx.fatalError = err;
        }
      };

      try {
        await ctx?.requireExecution?.();
        await ctx?.requireLiveToolContext?.();

        if (ctx?.spendingMeter) {
          meterLease = await ctx.spendingMeter.beginCall(ctx.vendorModel);
        }

        const mergedOptions = {
          ...streamOptions,
          ...(ctx && !options.baseModels ? { apiKey: ctx.apiKey } : {}),
          ...(ctx?.fetchFn ? { fetch: ctx.fetchFn } : {}),
          // Disable SDK-level retries when spending meter is active so every attempt is metered explicitly.
          ...(ctx?.spendingMeter ? { maxRetries: 0 } : {})
        };

        const inner =
          mode === "simple"
            ? target.streamSimple(model, context, mergedOptions as ModelsSimpleStreamOptions)
            : target.stream(model, context, mergedOptions as ModelsApiStreamOptions<Api>);

        const isRootStream =
          Boolean(ctx?.onRootToolCallDelta) &&
          (!ctx?.rootProviderSessionId ||
            !streamOptions?.sessionId ||
            streamOptions.sessionId === ctx.rootProviderSessionId);

        let finalMessage: AssistantMessage | null = null;
        let terminalEvent: AssistantMessageEvent | null = null;

        for await (const rawEvent of inner) {
          const event = normalizeEventToolCallIds(rawEvent as AssistantMessageEvent);
          if (isRootStream && ctx?.onRootToolCallDelta) {
            if (event.type === "toolcall_start" || event.type === "toolcall_delta") {
              const block = event.partial.content[event.contentIndex];
              if (block && block.type === "toolCall") {
                ctx.onRootToolCallDelta(modelRunId, {
                  index: event.contentIndex,
                  id: block.id || undefined,
                  name: block.name || undefined,
                  argsDelta: event.type === "toolcall_delta" ? event.delta : ""
                });
              }
            }
          }

          if (event.type === "done") {
            finalMessage = event.message;
            terminalEvent = event;
            continue;
          }
          if (event.type === "error") {
            finalMessage = event.error;
            terminalEvent = event;
            continue;
          }
          out.push(event);
        }

        const settled = finalMessage ?? deduplicateToolCallIds(await inner.result());
        const normalizedUsage = normalizePiUsage(settled.usage);
        // Price each call on its own, so a long-context tier applies per call.
        // Pi adds this cost to its usage ledger (`Harness.usage()`), which a
        // wake and the turn-end publication read (`publication.ts`). A call
        // with no Cogniplane price is marked, so its cost stays unknown.
        if (settled.usage) {
          settled.usage.cost = ledgerCostOf(
            normalizedUsage ? calculateCostUsd(ctx?.vendorModel ?? settled.model, normalizedUsage) : 0
          );
        }

        if (settled.stopReason === "error" || settled.stopReason === "aborted") {
          if (meterLease && !completedMeter) {
            completedMeter = true;
            await meterLease.fail();
          }
          if (settled.stopReason === "error" && ctx) {
            const classified = classifyProviderError(ctx.provider, settled.errorMessage);
            if (classified) recordFatal(classified);
          }
        } else if (meterLease && !completedMeter) {
          completedMeter = true;
          await meterLease.complete(normalizedUsage);
        }
        // A failed or stopped call can still report usage. Record it, as Pi's
        // usage ledger does.
        ctx?.onUsage?.(normalizedUsage);

        if (terminalEvent) {
          out.push(terminalEvent);
        }
        out.end(settled);
      } catch (error) {
        if (meterLease && !completedMeter) {
          await meterLease.fail().catch(() => undefined);
        }
        if (
          error instanceof ModelSpendingError ||
          error instanceof SessionExecutionError ||
          error instanceof ModelRefusalError ||
          error instanceof ProviderHttpError
        ) {
          recordFatal(error);
        }
        const aborted = Boolean(streamOptions?.signal?.aborted);
        const errMsg = makeErrorMessage(model, error, aborted);
        out.push({
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: errMsg
        });
        out.end(errMsg);
      }
    })();

    return out;
  };

  const delegate = (): Models => ensureDynamicProvider(options.getTurnContext());

  return {
    getProviders: () => delegate().getProviders(),
    getProvider: (id) => delegate().getProvider(id),
    getModels: (provider) => delegate().getModels(provider),
    getModel: (provider, id) => delegate().getModel(provider, id),
    getModelsOfType: (type, provider) => delegate().getModelsOfType(type, provider),
    getModelOfType: (type, provider, id) => delegate().getModelOfType(type, provider, id),
    getAllModels: (provider) => delegate().getAllModels(provider),
    refresh: (refreshOpts) => delegate().refresh(refreshOpts),
    checkAuth: (providerId, authOpts) => delegate().checkAuth(providerId, authOpts),
    getAvailable: (providerId, authOpts) => delegate().getAvailable(providerId, authOpts),
    getAvailableOfType: (type, providerId, authOpts) => delegate().getAvailableOfType(type, providerId, authOpts),
    getAllAvailable: (providerId, authOpts) => delegate().getAllAvailable(providerId, authOpts),
    getAuth: ((target: Parameters<Models["getAuth"]>[0], overrides?: Parameters<Models["getAuth"]>[1]) =>
      delegate().getAuth(target as never, overrides)) as Models["getAuth"],
    login: (providerId, type, interaction, loginOpts) =>
      delegate().login(providerId, type, interaction, loginOpts),
    logout: (providerId, logoutOpts) => delegate().logout(providerId, logoutOpts),
    stream: (model, context, streamOpts) => wrapStream(model, context, streamOpts, "api"),
    complete: async (model, context, streamOpts) => wrapStream(model, context, streamOpts, "api").result(),
    streamSimple: (model, context, streamOpts) => wrapStream(model, context, streamOpts, "simple"),
    completeSimple: async (model, context, streamOpts) =>
      wrapStream(model, context, streamOpts, "simple").result(),
    streamDeferred: (model, handle, opts) => delegate().streamDeferred(model, handle, opts),
    fetchDeferred: (model, handle, opts) => delegate().fetchDeferred(model, handle, opts),
    cancelDeferred: (model, handle, opts) => delegate().cancelDeferred(model, handle, opts),
    generateImages: (model, context, opts) => delegate().generateImages(model, context, opts),
    classify: (model, context, opts) => delegate().classify(model, context, opts)
  };
}
