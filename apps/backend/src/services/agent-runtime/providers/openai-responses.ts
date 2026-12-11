import type {
  AgentMessage,
  AssistantContentBlock,
  NormalizedUsage,
  ProviderCallRequest,
  ProviderStopReason,
  ProviderStreamEvent
} from "./types.js";
import { isValidTokenCount, ModelRefusalError, ProviderHttpError } from "./types.js";
import { cleanJsonSchema, fetchProviderStream, sanitizeProviderStreamError } from "./http.js";
import { applyReasoningEffort } from "./model-registry.js";
import { readSseStream } from "./sse.js";

const DEFAULT_OPENAI_BASE = "https://api.openai.com/v1";

function toResponsesInput(messages: readonly AgentMessage[], vendorModel: string): unknown[] {
  const input: unknown[] = [];

  for (const msg of messages) {
    if (msg.role === "user") {
      const content =
        typeof msg.content === "string"
          ? [{ type: "input_text", text: msg.content }]
          : msg.content.map((part) =>
              part.type === "text"
                ? { type: "input_text", text: part.text }
                : { type: "input_image", image_url: `data:${part.mimeType};base64,${part.data}` }
            );
      input.push({ role: "user", content });
    } else if (msg.role === "assistant") {
      if (msg.providerState?.provider === "openai" && msg.providerState.model === vendorModel && msg.providerState.items.length > 0) {
        input.push(...msg.providerState.items);
        continue;
      }
      const textParts = msg.content.filter((b) => b.type === "text" && b.text);
      if (textParts.length > 0) {
        input.push({
          type: "message",
          role: "assistant",
          content: textParts.map((b) => ({ type: "output_text", text: (b as { text: string }).text }))
        });
      }
      for (const block of msg.content) {
        if (block.type === "tool_use") {
          input.push({
            type: "function_call",
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.args)
          });
        }
      }
    } else if (msg.role === "tool") {
      const output =
        typeof msg.content === "string"
          ? msg.content
          : msg.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
      input.push({
        type: "function_call_output",
        call_id: msg.toolCallId,
        output
      });
    }
  }

  return input;
}

export async function* streamOpenAiResponses(req: ProviderCallRequest): AsyncIterable<ProviderStreamEvent> {
  const base = (req.baseUrl ?? process.env.OPENAI_BASE_URL ?? DEFAULT_OPENAI_BASE).replace(/\/$/, "");
  const effortCfg = applyReasoningEffort("openai", req.effort);
  const hasReasoning = "reasoning" in effortCfg && req.effort !== "none";
  const tools = req.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: cleanJsonSchema(tool.inputSchema)
  }));

  const body: Record<string, unknown> = {
    model: req.vendorModel,
    store: false,
    stream: true,
    input: toResponsesInput(req.messages, req.vendorModel),
    ...(req.systemPrompt ? { instructions: req.systemPrompt } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(req.maxTokens ? { max_output_tokens: req.maxTokens } : {}),
    ...effortCfg,
    ...(hasReasoning ? { include: ["reasoning.encrypted_content"] } : {})
  };

  const response = await fetchProviderStream({
    provider: "openai",
    url: `${base}/responses`,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${req.apiKey}`
    },
    body,
    signal: req.signal,
    maxRetries: req.maxRetries,
    beforeRetry: req.beforeRetry,
    fetchFn: req.fetchFn
  });

  const fnCalls = new Map<string, { index: number; callId: string; name: string; args: string }>();
  let nextToolIndex = 0;
  let completedResponse: Record<string, unknown> | null = null;
  let accumulatedText = "";
  let accumulatedReasoning = "";
  let refusalText = "";

  for await (const sse of readSseStream(response.body!, req.signal)) {
    if (!sse.data || sse.data === "[DONE]") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(sse.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof payload.type === "string" ? payload.type : sse.event;

    if (type === "error" || type === "response.failed") {
      const errObj = (payload.error ?? (payload.response as Record<string, unknown> | undefined)?.error) as
        | { message?: unknown }
        | undefined;
      throw new ProviderHttpError(502, sanitizeProviderStreamError("openai", errObj?.message), "openai");
    }

    if (type === "response.output_text.delta" && typeof payload.delta === "string") {
      accumulatedText += payload.delta;
      if (payload.delta) yield { type: "text_delta", text: payload.delta };
      continue;
    }

    if (
      (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") &&
      typeof payload.delta === "string"
    ) {
      accumulatedReasoning += payload.delta;
      if (payload.delta) yield { type: "thinking_delta", text: payload.delta };
      continue;
    }

    if (type === "response.refusal.delta" && typeof payload.delta === "string") {
      refusalText += payload.delta;
      continue;
    }

    if (type === "response.output_item.added") {
      const item = payload.item as Record<string, unknown> | undefined;
      if (item?.type === "function_call") {
        const itemId = typeof item.id === "string" ? item.id : `fc_${nextToolIndex}`;
        const callId = typeof item.call_id === "string" ? item.call_id : itemId;
        const name = typeof item.name === "string" ? item.name : "";
        const idx = nextToolIndex++;
        fnCalls.set(itemId, { index: idx, callId, name, args: "" });
        yield { type: "tool_call_delta", index: idx, id: callId, name, argsDelta: "" };
      }
      continue;
    }

    if (type === "response.function_call_arguments.delta" && typeof payload.delta === "string") {
      const itemId = typeof payload.item_id === "string" ? payload.item_id : "";
      const call = fnCalls.get(itemId);
      if (call) {
        call.args += payload.delta;
        if (payload.delta) {
          yield { type: "tool_call_delta", index: call.index, id: call.callId, name: call.name, argsDelta: payload.delta };
        }
      }
      continue;
    }

    if (type === "response.completed" || type === "response.incomplete") {
      completedResponse = (payload.response as Record<string, unknown> | undefined) ?? null;
    }
  }

  if (!completedResponse) {
    throw new ProviderHttpError(502, "OpenAI Responses stream ended without a terminal response event.", "openai");
  }

  const rawOutput = Array.isArray(completedResponse.output) ? (completedResponse.output as Array<Record<string, unknown>>) : [];
  const content: AssistantContentBlock[] = [];
  let sawToolCall = false;

  for (const item of rawOutput) {
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content as Array<Record<string, unknown>>) {
        if (part.type === "refusal") {
          refusalText = typeof part.refusal === "string" ? part.refusal : refusalText || "Model refused request.";
        } else if (part.type === "output_text" && typeof part.text === "string" && part.text) {
          content.push({ type: "text", text: part.text });
        }
      }
    } else if (item.type === "reasoning") {
      const summary = Array.isArray(item.summary)
        ? (item.summary as Array<{ text?: unknown }>).map((s) => (typeof s.text === "string" ? s.text : "")).join("\n")
        : "";
      content.push({
        type: "thinking",
        text: summary,
        providerMeta: { provider: "openai", model: req.vendorModel, data: item }
      });
    } else if (item.type === "function_call") {
      sawToolCall = true;
      const callId = typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : `call_${content.length}`;
      const name = typeof item.name === "string" ? item.name : "";
      const rawArgs = typeof item.arguments === "string" ? item.arguments : "{}";
      let parsed: unknown;
      try {
        parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
      } catch {
        throw new ProviderHttpError(502, `OpenAI returned malformed JSON arguments for tool "${name}".`, "openai");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ProviderHttpError(502, `OpenAI returned non-object arguments for tool "${name}".`, "openai");
      }
      content.push({ type: "tool_use", id: callId, name, args: parsed as Record<string, unknown> });
    }
  }

  const status = completedResponse.status;
  const incompleteReason = (completedResponse.incomplete_details as { reason?: unknown } | undefined)?.reason;
  if (status === "incomplete" && incompleteReason === "content_filter") {
    throw new ModelRefusalError("content_filter", "OpenAI stopped the response due to content_filter.");
  }
  if (refusalText) {
    throw new ModelRefusalError("refusal", refusalText);
  }

  if (content.length === 0 && (accumulatedText || accumulatedReasoning)) {
    if (accumulatedReasoning) content.push({ type: "thinking", text: accumulatedReasoning });
    if (accumulatedText) content.push({ type: "text", text: accumulatedText });
  }

  const stopReason: ProviderStopReason =
    status === "incomplete" && incompleteReason === "max_output_tokens"
      ? "max_tokens"
      : status === "incomplete"
        ? "max_tokens"
        : sawToolCall
          ? "tool_use"
          : "end_turn";

  const u = completedResponse.usage as Record<string, unknown> | undefined;
  let usage: NormalizedUsage | null = null;
  if (u && isValidTokenCount(u.input_tokens) && isValidTokenCount(u.output_tokens)) {
    const inputDetails = u.input_tokens_details as Record<string, unknown> | undefined;
    const outputDetails = u.output_tokens_details as Record<string, unknown> | undefined;
    const rawCached = inputDetails?.cached_tokens;
    const rawReasoning = outputDetails?.reasoning_tokens;
    const rawTotal = u.total_tokens;
    const cachedValid = rawCached === undefined || (isValidTokenCount(rawCached) && rawCached <= u.input_tokens);
    const reasoningValid = rawReasoning === undefined || isValidTokenCount(rawReasoning);
    const totalValid = rawTotal === undefined || isValidTokenCount(rawTotal);
    if (cachedValid && reasoningValid && totalValid) {
      const totalTokens = rawTotal ?? u.input_tokens + u.output_tokens;
      if (!(u.output_tokens === 0 && totalTokens > u.input_tokens)) {
        usage = {
          inputTokens: u.input_tokens,
          cachedInputTokens: rawCached ?? 0,
          outputTokens: u.output_tokens,
          reasoningOutputTokens: rawReasoning ?? 0,
          totalTokens
        };
      }
    }
  }

  yield {
    type: "message_complete",
    content,
    providerState: rawOutput.length > 0 ? { provider: "openai", model: req.vendorModel, items: rawOutput } : undefined,
    stopReason,
    usage
  };
}
