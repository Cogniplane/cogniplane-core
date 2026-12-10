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
import { readSseStream } from "./sse.js";

function toChatMessages(systemPrompt: string | null, messages: readonly AgentMessage[], provider: string, vendorModel: string): unknown[] {
  const out: unknown[] = [];
  if (systemPrompt) {
    out.push({ role: "system", content: systemPrompt });
  }

  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content });
      } else {
        out.push({
          role: "user",
          content: msg.content.map((part) =>
            part.type === "text"
              ? { type: "text", text: part.text }
              : { type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } }
          )
        });
      }
    } else if (msg.role === "assistant") {
      const text = msg.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
      const toolCalls = msg.content
        .filter((b) => b.type === "tool_use")
        .map((b) => {
          const call = b as { id: string; name: string; args: Record<string, unknown> };
          return {
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) }
          };
        });
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: text || (toolCalls.length > 0 ? null : "")
      };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      // Preserve same-provider/model reasoning continuation (e.g. OpenRouter reasoning_details / Z.AI reasoning_content).
      if (msg.providerState?.provider === provider && msg.providerState.model === vendorModel && msg.providerState.items[0]) {
        const saved = msg.providerState.items[0] as Record<string, unknown>;
        if (saved.reasoning_details) entry.reasoning_details = saved.reasoning_details;
        if (typeof saved.reasoning_content === "string") entry.reasoning_content = saved.reasoning_content;
      }
      out.push(entry);
    } else if (msg.role === "tool") {
      const content =
        typeof msg.content === "string"
          ? msg.content
          : msg.content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content
      });
    }
  }

  return out;
}

export async function* streamOpenAiChat(req: ProviderCallRequest): AsyncIterable<ProviderStreamEvent> {
  const base = (req.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const tools = req.tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: cleanJsonSchema(tool.inputSchema)
    }
  }));

  const body: Record<string, unknown> = {
    model: req.vendorModel,
    stream: true,
    stream_options: { include_usage: true },
    messages: toChatMessages(req.systemPrompt, req.messages, req.provider, req.vendorModel),
    ...(tools.length > 0 ? { tools } : {}),
    ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
    ...(req.effort && req.effort !== "none" ? { reasoning_effort: req.effort } : {})
  };

  const response = await fetchProviderStream({
    provider: req.provider,
    url: `${base}/chat/completions`,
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

  let text = "";
  let reasoning = "";
  let refusal = "";
  let finishReason: string | null = null;
  let sawDone = false;
  let rawUsage: Record<string, unknown> | null = null;
  const reasoningDetails: unknown[] = [];
  const toolCalls = new Map<number, { id: string; name: string; args: string }>();

  for await (const sse of readSseStream(response.body!, req.signal)) {
    if (!sse.data) continue;
    if (sse.data.trim() === "[DONE]") {
      sawDone = true;
      break;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(sse.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (payload.error && typeof payload.error === "object") {
      const errObj = payload.error as { message?: unknown };
      throw new ProviderHttpError(502, sanitizeProviderStreamError(req.provider, errObj.message), req.provider);
    }

    if (payload.usage && typeof payload.usage === "object") {
      rawUsage = payload.usage as Record<string, unknown>;
    }

    const choices = Array.isArray(payload.choices) ? (payload.choices as Array<Record<string, unknown>>) : [];
    const choice = choices[0];
    if (!choice) continue;

    if (typeof choice.finish_reason === "string") {
      finishReason = choice.finish_reason;
    }

    const delta = choice.delta as Record<string, unknown> | undefined;
    if (!delta) continue;

    if (typeof delta.content === "string" && delta.content) {
      text += delta.content;
      yield { type: "text_delta", text: delta.content };
    }

    const reasoningDelta =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : "";
    if (reasoningDelta) {
      reasoning += reasoningDelta;
      yield { type: "thinking_delta", text: reasoningDelta };
    }

    if (Array.isArray(delta.reasoning_details)) {
      reasoningDetails.push(...delta.reasoning_details);
    }

    if (typeof delta.refusal === "string" && delta.refusal) {
      refusal += delta.refusal;
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawCall of delta.tool_calls as Array<Record<string, unknown>>) {
        const index = typeof rawCall.index === "number" ? rawCall.index : 0;
        let entry = toolCalls.get(index);
        if (!entry) {
          entry = { id: "", name: "", args: "" };
          toolCalls.set(index, entry);
        }
        if (typeof rawCall.id === "string" && rawCall.id) entry.id = rawCall.id;
        const fn = rawCall.function as Record<string, unknown> | undefined;
        if (typeof fn?.name === "string" && fn.name) entry.name += fn.name;
        const argsDelta = typeof fn?.arguments === "string" ? fn.arguments : "";
        entry.args += argsDelta;
        yield {
          type: "tool_call_delta",
          index,
          ...(entry.id ? { id: entry.id } : {}),
          ...(entry.name ? { name: entry.name } : {}),
          argsDelta
        };
      }
    }
  }

  if (!sawDone && finishReason === null) {
    throw new ProviderHttpError(502, `${req.provider} stream ended before finish_reason or [DONE].`, req.provider);
  }

  if (finishReason === "content_filter" || finishReason === "sensitive" || (refusal && toolCalls.size === 0)) {
    throw new ModelRefusalError(finishReason ?? "refusal", refusal || `${req.provider} refused the response.`);
  }

  const content: AssistantContentBlock[] = [];
  if (reasoning) content.push({ type: "thinking", text: reasoning });
  if (text) content.push({ type: "text", text });

  const orderedToolCalls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]);
  for (const [idx, call] of orderedToolCalls) {
    let parsed: unknown;
    try {
      parsed = call.args.trim() ? JSON.parse(call.args) : {};
    } catch {
      throw new ProviderHttpError(502, `${req.provider} returned malformed JSON arguments for tool "${call.name}".`, req.provider);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ProviderHttpError(502, `${req.provider} returned non-object arguments for tool "${call.name}".`, req.provider);
    }
    content.push({
      type: "tool_use",
      id: call.id || `call_${idx}`,
      name: call.name,
      args: parsed as Record<string, unknown>
    });
  }

  let usage: NormalizedUsage | null = null;
  if (rawUsage && isValidTokenCount(rawUsage.prompt_tokens) && isValidTokenCount(rawUsage.completion_tokens)) {
    const promptDetails = rawUsage.prompt_tokens_details as Record<string, unknown> | undefined;
    const compDetails = rawUsage.completion_tokens_details as Record<string, unknown> | undefined;
    const rawCached = promptDetails?.cached_tokens;
    const rawReasoningOut = compDetails?.reasoning_tokens;
    const rawTotal = rawUsage.total_tokens;
    const cachedValid = rawCached === undefined || (isValidTokenCount(rawCached) && rawCached <= rawUsage.prompt_tokens);
    const reasoningValid = rawReasoningOut === undefined || isValidTokenCount(rawReasoningOut);
    const totalValid = rawTotal === undefined || isValidTokenCount(rawTotal);
    if (cachedValid && reasoningValid && totalValid) {
      const totalTokens = rawTotal ?? rawUsage.prompt_tokens + rawUsage.completion_tokens;
      if (!(rawUsage.completion_tokens === 0 && totalTokens > rawUsage.prompt_tokens)) {
        usage = {
          inputTokens: rawUsage.prompt_tokens,
          cachedInputTokens: rawCached ?? 0,
          outputTokens: rawUsage.completion_tokens,
          reasoningOutputTokens: rawReasoningOut ?? 0,
          totalTokens
        };
      }
    }
  }

  if (orderedToolCalls.length > 0 && finishReason === null) {
    throw new ProviderHttpError(502, `${req.provider} stream returned tool calls without a finish_reason.`, req.provider);
  }

  const stopReason: ProviderStopReason =
    finishReason === "length"
      ? "max_tokens"
      : orderedToolCalls.length > 0 || finishReason === "tool_calls"
        ? "tool_use"
        : finishReason === "stop"
          ? "end_turn"
          : "unknown";

  const savedReasoning: Record<string, unknown> = {};
  if (reasoningDetails.length > 0) savedReasoning.reasoning_details = reasoningDetails;
  if (reasoning && req.provider === "zai") savedReasoning.reasoning_content = reasoning;

  yield {
    type: "message_complete",
    content,
    providerState: Object.keys(savedReasoning).length > 0
      ? { provider: req.provider, model: req.vendorModel, items: [savedReasoning] }
      : undefined,
    stopReason,
    usage
  };
}
