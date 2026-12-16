// Reusable deterministic @earendil-works/pi-ai `Models` builder for unit and
// integration tests. Registers anthropic, openai, and google providers backed
// by a caller-supplied script function with zero network calls or module mocks.

import type { Api, AssistantMessage, Context, Model, Models } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

import { AVAILABLE_MODELS } from "../domain/models.js";

export type ScriptedPiTurn =
  | AssistantMessage
  | ((context: Context, callIndex: number, signal?: AbortSignal) => AssistantMessage | Promise<AssistantMessage>);

export function makePiAssistantMessage(
  content: AssistantMessage["content"],
  overrides: Partial<AssistantMessage> = {}
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai",
    model: "gpt-5.4",
    usage: {
      input: 80,
      output: 15,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 95,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
    ...overrides
  };
}

/**
 * Builds a `Models` facade covering every model in `AVAILABLE_MODELS` plus
 * standard vendor IDs, delegating every `stream` / `streamSimple` call to
 * `handler` (or a fixed list of scripted responses).
 */
export function createScriptedPiModels(
  script: ScriptedPiTurn[] | ((context: Context, callIndex: number, signal?: AbortSignal) => AssistantMessage | Promise<AssistantMessage>)
): {
  models: Models;
  capturedContexts: Context[];
  reset: () => void;
} {
  const capturedContexts: Context[] = [];
  let callIndex = 0;

  const resolveResponse = async (
    model: Model<Api>,
    context: Context,
    signal?: AbortSignal
  ): Promise<AssistantMessage> => {
    const idx = callIndex++;
    capturedContexts.push(context);
    let msg: AssistantMessage;
    if (typeof script === "function") {
      msg = await script(context, idx, signal);
    } else {
      const entry = script[idx] ?? makePiAssistantMessage([{ type: "text", text: "Done." }]);
      msg = typeof entry === "function" ? await entry(context, idx, signal) : entry;
    }
    return {
      ...msg,
      api: model.api,
      provider: model.provider,
      model: model.id
    };
  };

  const runStream = (model: Model<Api>, context: Context, opts?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      try {
        const msg = await resolveResponse(model, context, opts?.signal);
        if (opts?.signal?.aborted) {
          const aborted = makePiAssistantMessage([], {
            api: model.api,
            provider: model.provider,
            model: model.id,
            stopReason: "aborted",
            errorMessage: "Aborted"
          });
          stream.push({ type: "error", reason: "aborted", error: aborted });
          stream.end(aborted);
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
        stream.end(msg);
      } catch (err) {
        const failed = makePiAssistantMessage([], {
          api: model.api,
          provider: model.provider,
          model: model.id,
          stopReason: "error",
          errorMessage: err instanceof Error ? err.message : String(err)
        });
        stream.push({ type: "error", reason: "error", error: failed });
        stream.end(failed);
      }
    })();
    return stream;
  };

  const models = createModels();
  const byProvider = new Map<string, Model<Api>[]>();
  const apiFor = (provider: string): Api => {
    if (provider === "anthropic") return "anthropic-messages";
    if (provider === "google") return "google-generative-ai";
    if (provider === "openai") return "openai-responses";
    return "openai-completions";
  };

  for (const entry of AVAILABLE_MODELS) {
    const slash = entry.id.indexOf("/");
    const vendorModel = slash === -1 ? entry.id : entry.id.slice(slash + 1);
    const list = byProvider.get(entry.provider) ?? [];
    list.push({
      id: vendorModel,
      name: vendorModel,
      api: apiFor(entry.provider),
      provider: entry.provider,
      baseUrl: "https://test.invalid",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: entry.contextWindow ?? 200_000,
      maxTokens: 16_384
    });
    byProvider.set(entry.provider, list);
  }

  for (const [providerId, providerModels] of byProvider) {
    models.setProvider(
      createProvider({
        id: providerId,
        name: providerId,
        baseUrl: "https://test.invalid",
        auth: {
          apiKey: {
            name: `${providerId} test key`,
            resolve: async () => ({ auth: { apiKey: "test-key" } })
          }
        },
        models: providerModels,
        api: {
          stream: (m, c, o) => runStream(m, c, o),
          streamSimple: (m, c, o) => runStream(m, c, o)
        }
      })
    );
  }

  return {
    models,
    capturedContexts,
    reset: () => {
      callIndex = 0;
      capturedContexts.length = 0;
    }
  };
}
