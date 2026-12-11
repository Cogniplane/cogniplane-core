import type {
  AgentMessage,
  AssistantContentBlock,
  NormalizedUsage,
  ProviderCallRequest,
  ProviderStopReason,
  ProviderStreamEvent,
  ToolCallBlock
} from "./types.js";
import { isValidTokenCount, ModelRefusalError, ProviderHttpError } from "./types.js";
import { cleanJsonSchema, fetchProviderStream, sanitizeProviderStreamError } from "./http.js";
import { applyReasoningEffort } from "./model-registry.js";
import { readSseStream } from "./sse.js";

const DEFAULT_ANTHROPIC_BASE = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 16_384;

type AnthropicMessage = {
  role: "user" | "assistant";
  content: unknown[];
};

function toAnthropicMessages(messages: readonly AgentMessage[], vendorModel: string): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  const push = (role: "user" | "assistant", blocks: unknown[]) => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      out.push({ role, content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      const blocks: unknown[] =
        typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : msg.content.map((part) =>
              part.type === "text"
                ? { type: "text", text: part.text }
                : { type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } }
            );
      push("user", blocks);
    } else if (msg.role === "assistant") {
      const blocks: unknown[] = [];
      for (const block of msg.content) {
        if (block.type === "thinking") {
          if (block.providerMeta?.provider === "anthropic" && block.providerMeta.model === vendorModel) {
            if (block.redactedData) {
              blocks.push({ type: "redacted_thinking", data: block.redactedData });
            } else if (block.signature) {
              blocks.push({ type: "thinking", thinking: block.text, signature: block.signature });
            }
          }
        } else if (block.type === "text") {
          if (block.text) blocks.push({ type: "text", text: block.text });
        } else if (block.type === "tool_use") {
          blocks.push({ type: "tool_use", id: block.id, name: block.name, input: block.args });
        }
      }
      push("assistant", blocks);
    } else if (msg.role === "tool") {
      const content =
        typeof msg.content === "string"
          ? msg.content
          : msg.content.map((part) =>
              part.type === "text"
                ? { type: "text", text: part.text }
                : { type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } }
            );
      push("user", [
        {
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content,
          ...(msg.isError ? { is_error: true } : {})
        }
      ]);
    }
  }

  // Prompt caching breakpoint on the final non-image user block when multi-turn.
  if (out.length >= 2) {
    for (let i = out.length - 1; i >= 0; i--) {
      const turn = out[i]!;
      if (turn.role !== "user" || turn.content.length === 0) continue;
      const last = turn.content[turn.content.length - 1] as Record<string, unknown>;
      if (last && typeof last === "object" && last.type !== "image") {
        turn.content[turn.content.length - 1] = { ...last, cache_control: { type: "ephemeral" } };
        break;
      }
    }
  }

  return out;
}

function mapStopReason(reason: unknown): ProviderStopReason {
  switch (reason) {
    case "end_turn": return "end_turn";
    case "tool_use": return "tool_use";
    case "max_tokens": return "max_tokens";
    case "refusal": return "refusal";
    case "stop_sequence": return "stop_sequence";
    default: return "unknown";
  }
}

export async function* streamAnthropic(req: ProviderCallRequest): AsyncIterable<ProviderStreamEvent> {
  const base = (req.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_API_URL ?? DEFAULT_ANTHROPIC_BASE).replace(/\/$/, "");
  const effortCfg = applyReasoningEffort("anthropic", req.effort);
  const tools = req.tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: cleanJsonSchema(tool.inputSchema),
    ...(index === req.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {})
  }));

  const body: Record<string, unknown> = {
    model: req.vendorModel,
    max_tokens: req.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true,
    messages: toAnthropicMessages(req.messages, req.vendorModel),
    ...(req.systemPrompt
      ? { system: [{ type: "text", text: req.systemPrompt, cache_control: { type: "ephemeral" } }] }
      : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...effortCfg
  };

  const response = await fetchProviderStream({
    provider: "anthropic",
    url: `${base}/v1/messages`,
    headers: {
      "content-type": "application/json",
      "x-api-key": req.apiKey,
      "anthropic-version": ANTHROPIC_VERSION
    },
    body,
    signal: req.signal,
    maxRetries: req.maxRetries,
    beforeRetry: req.beforeRetry,
    fetchFn: req.fetchFn
  });

  type ActiveBlock =
    | { kind: "text"; text: string }
    | { kind: "thinking"; text: string; signature: string }
    | { kind: "redacted_thinking"; data: string }
    | { kind: "tool_use"; id: string; name: string; json: string; initialInput?: Record<string, unknown> };

  const blocks = new Map<number, ActiveBlock>();
  const orderedIndices: number[] = [];
  let stopReason: ProviderStopReason = "unknown";
  let sawMessageStop = false;
  let uncachedInput: number | null = null;
  let cacheRead = 0;
  let cacheCreation = 0;
  let outputTokensFromStart: number | null = null;
  let outputTokensFromDelta: number | null = null;
  let usageInvalid = false;

  for await (const sse of readSseStream(response.body!, req.signal)) {
    if (!sse.data || sse.data === "[DONE]") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(sse.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof payload.type === "string" ? payload.type : sse.event;

    if (type === "error") {
      const errObj = payload.error as { message?: unknown; type?: unknown } | undefined;
      throw new ProviderHttpError(502, sanitizeProviderStreamError("anthropic", errObj?.message), "anthropic");
    }

    if (type === "message_start") {
      const message = payload.message as { usage?: Record<string, unknown> } | undefined;
      const u = message?.usage;
      if (u) {
        if (u.input_tokens !== undefined) {
          if (isValidTokenCount(u.input_tokens)) uncachedInput = u.input_tokens;
          else usageInvalid = true;
        }
        if (u.cache_read_input_tokens !== undefined) {
          if (isValidTokenCount(u.cache_read_input_tokens)) cacheRead = u.cache_read_input_tokens;
          else usageInvalid = true;
        }
        if (u.cache_creation_input_tokens !== undefined) {
          if (isValidTokenCount(u.cache_creation_input_tokens)) cacheCreation = u.cache_creation_input_tokens;
          else usageInvalid = true;
        }
        if (u.output_tokens !== undefined) {
          if (isValidTokenCount(u.output_tokens)) outputTokensFromStart = u.output_tokens;
          else usageInvalid = true;
        }
      }
      continue;
    }

    if (type === "content_block_start") {
      const index = typeof payload.index === "number" ? payload.index : orderedIndices.length;
      const cb = payload.content_block as Record<string, unknown> | undefined;
      if (!cb) continue;
      orderedIndices.push(index);
      if (cb.type === "text") {
        const text = typeof cb.text === "string" ? cb.text : "";
        blocks.set(index, { kind: "text", text });
        if (text) yield { type: "text_delta", text };
      } else if (cb.type === "thinking") {
        const text = typeof cb.thinking === "string" ? cb.thinking : "";
        const signature = typeof cb.signature === "string" ? cb.signature : "";
        blocks.set(index, { kind: "thinking", text, signature });
        if (text) yield { type: "thinking_delta", text };
      } else if (cb.type === "redacted_thinking") {
        blocks.set(index, { kind: "redacted_thinking", data: typeof cb.data === "string" ? cb.data : "" });
      } else if (cb.type === "tool_use") {
        const id = typeof cb.id === "string" ? cb.id : `toolu_${index}`;
        const name = typeof cb.name === "string" ? cb.name : "";
        const initialInput =
          cb.input && typeof cb.input === "object" && !Array.isArray(cb.input) && Object.keys(cb.input).length > 0
            ? (cb.input as Record<string, unknown>)
            : undefined;
        blocks.set(index, { kind: "tool_use", id, name, json: "", initialInput });
        yield { type: "tool_call_delta", index, id, name, argsDelta: "" };
      }
      continue;
    }

    if (type === "content_block_delta") {
      const index = typeof payload.index === "number" ? payload.index : 0;
      const delta = payload.delta as Record<string, unknown> | undefined;
      const block = blocks.get(index);
      if (!delta || !block) continue;

      if (delta.type === "text_delta" && typeof delta.text === "string" && block.kind === "text") {
        block.text += delta.text;
        if (delta.text) yield { type: "text_delta", text: delta.text };
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && block.kind === "thinking") {
        block.text += delta.thinking;
        if (delta.thinking) yield { type: "thinking_delta", text: delta.thinking };
      } else if (delta.type === "signature_delta" && typeof delta.signature === "string" && block.kind === "thinking") {
        block.signature += delta.signature;
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && block.kind === "tool_use") {
        block.json += delta.partial_json;
        if (delta.partial_json) {
          yield { type: "tool_call_delta", index, id: block.id, name: block.name, argsDelta: delta.partial_json };
        }
      }
      continue;
    }

    if (type === "message_delta") {
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (delta?.stop_reason !== undefined && delta.stop_reason !== null) {
        stopReason = mapStopReason(delta.stop_reason);
      }
      const u = payload.usage as Record<string, unknown> | undefined;
      if (u) {
        if (u.output_tokens !== undefined) {
          if (isValidTokenCount(u.output_tokens)) outputTokensFromDelta = u.output_tokens;
          else usageInvalid = true;
        }
        if (u.input_tokens !== undefined) {
          if (isValidTokenCount(u.input_tokens)) uncachedInput = u.input_tokens;
          else usageInvalid = true;
        }
        if (u.cache_read_input_tokens !== undefined) {
          if (isValidTokenCount(u.cache_read_input_tokens)) cacheRead = u.cache_read_input_tokens;
          else usageInvalid = true;
        }
        if (u.cache_creation_input_tokens !== undefined) {
          if (isValidTokenCount(u.cache_creation_input_tokens)) cacheCreation = u.cache_creation_input_tokens;
          else usageInvalid = true;
        }
      }
      continue;
    }

    if (type === "message_stop") {
      sawMessageStop = true;
    }
  }

  if (!sawMessageStop) {
    throw new ProviderHttpError(502, "Anthropic stream ended before message_stop.", "anthropic");
  }

  if (stopReason === "refusal") {
    throw new ModelRefusalError("refusal", "Anthropic stopped the response with stop_reason=refusal.");
  }

  const content: AssistantContentBlock[] = [];
  for (const idx of orderedIndices) {
    const b = blocks.get(idx);
    if (!b) continue;
    if (b.kind === "text") {
      if (b.text) content.push({ type: "text", text: b.text });
    } else if (b.kind === "thinking") {
      content.push({
        type: "thinking",
        text: b.text,
        ...(b.signature ? { signature: b.signature } : {}),
        providerMeta: { provider: "anthropic", model: req.vendorModel, data: { type: "thinking" } }
      });
    } else if (b.kind === "redacted_thinking") {
      content.push({
        type: "thinking",
        text: "",
        redactedData: b.data,
        providerMeta: { provider: "anthropic", model: req.vendorModel, data: { type: "redacted_thinking" } }
      });
    } else if (b.kind === "tool_use") {
      let args: Record<string, unknown> = b.initialInput ?? {};
      if (b.json.trim()) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(b.json);
        } catch {
          throw new ProviderHttpError(502, `Anthropic returned malformed JSON arguments for tool "${b.name}".`, "anthropic");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new ProviderHttpError(502, `Anthropic returned non-object arguments for tool "${b.name}".`, "anthropic");
        }
        args = parsed as Record<string, unknown>;
      }
      const callBlock: ToolCallBlock = { type: "tool_use", id: b.id, name: b.name, args };
      content.push(callBlock);
    }
  }

  // message_start carries an initial placeholder output_tokens (typically 0); the final
  // count arrives on message_delta. If content was produced without a delta output count
  // (or with an invalid usage field), treat usage as incomplete (null).
  const outputTokens =
    outputTokensFromDelta ??
    (outputTokensFromStart !== null && (outputTokensFromStart > 0 || content.length === 0)
      ? outputTokensFromStart
      : null);

  let usage: NormalizedUsage | null = null;
  if (!usageInvalid && uncachedInput !== null && outputTokens !== null) {
    const totalInput = uncachedInput + cacheRead + cacheCreation;
    if (cacheRead <= totalInput) {
      usage = {
        inputTokens: totalInput,
        cachedInputTokens: cacheRead,
        outputTokens,
        reasoningOutputTokens: 0,
        totalTokens: totalInput + outputTokens
      };
    }
  }

  yield { type: "message_complete", content, stopReason, usage };
}
